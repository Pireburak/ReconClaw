"""v11.0 Atlas: UDP servis taraması, çoklu hedef taraması ve SIEM entegrasyonu."""
import asyncio
import json
import socket
import struct

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from core import audit, config, plans, siem, udp  # noqa: E402


@pytest.fixture
def app(tmp_path, monkeypatch):
    from core import db_manager

    monkeypatch.setattr(db_manager, "DB_PATH", str(tmp_path / "atlas.db"))
    monkeypatch.setattr(config, "REQUIRE_EMAIL_VERIFICATION", False)
    import main

    with TestClient(main.app) as c:
        c.post("/auth/register", json={"email": "atlas@example.com", "password": "parola123"})
        yield c


# ---------------------------------------------------------------- UDP
class FakeServer(asyncio.DatagramProtocol):
    def __init__(self, reply):
        self.reply = reply

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        answer = self.reply(data)
        if answer:
            self.transport.sendto(answer, addr)


def dns_reply(recursive):
    def reply(query):
        txid = struct.unpack(">H", query[:2])[0]
        flags = 0x8180 if recursive else 0x8400   # QR + RD + RA  /  QR + AA (özyineleme yok)
        return struct.pack(">HHHHHH", txid, flags, 1, 1 if recursive else 0, 0, 0) + query[12:]
    return reply


def ntp_reply(query):
    return b"\x1c" + b"\x00" * 47     # mode 4 (sunucu)


def ssdp_reply(query):
    return b"HTTP/1.1 200 OK\r\nST: upnp:rootdevice\r\n\r\n"


def memcached_reply(query):
    return query[:2] + b"\x00\x00\x00\x01\x00\x00" + b"STAT pid 1\r\nEND\r\n"


async def run_udp_scan(servers):
    loop = asyncio.get_running_loop()
    transports, probes = [], []
    defs = {p[1]: p for p in udp.PROBES}
    for service, reply in servers:
        transport, _ = await loop.create_datagram_endpoint(lambda r=reply: FakeServer(r), local_addr=("127.0.0.1", 0))
        transports.append(transport)
        _, name, build, parse = defs[service]
        probes.append((transport.get_extra_info("sockname")[1], name, build, parse))
    # Yanıt vermeyen bir port: bulgu üretmemeli
    silent = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    silent.bind(("127.0.0.1", 0))
    probes.append((silent.getsockname()[1], "NTP", defs["NTP"][2], defs["NTP"][3]))
    try:
        return await udp.scan("127.0.0.1", timeout=0.5, probes=probes)
    finally:
        silent.close()
        for t in transports:
            t.close()


def test_udp_probes_detect_amplification_risks():
    found = asyncio.run(run_udp_scan([("DNS", dns_reply(True)), ("NTP", ntp_reply),
                                      ("SSDP", ssdp_reply), ("Memcached", memcached_reply)]))
    by_service = {f["service"]: f for f in found}
    assert set(by_service) == {"DNS", "NTP", "SSDP", "Memcached"}   # sessiz port bulgu üretmedi
    assert by_service["DNS"]["severity"] == "high" and "Açık DNS" in by_service["DNS"]["title"]
    assert by_service["Memcached"]["severity"] == "high"
    assert by_service["SSDP"]["severity"] == "medium" and by_service["NTP"]["severity"] == "low"
    assert all(f["protocol"] == "udp" and f["plugin"] == "udp" for f in found)


def test_authoritative_dns_is_not_flagged_as_open_resolver():
    found = asyncio.run(run_udp_scan([("DNS", dns_reply(False))]))
    assert [f["severity"] for f in found] == ["info"]


def test_ntp_probe_is_a_harmless_client_request():
    payload, _ = udp._ntp_query()
    assert len(payload) == 48 and payload[0] & 0x07 == 3   # mode 3 istemci; monlist (mode 7) yok


def test_scan_with_udp_adds_findings_and_risk(app, monkeypatch):
    async def fake_udp(ip, timeout=2.0, probes=None):
        return [{"plugin": "udp", "port": 53, "protocol": "udp", "service": "DNS", "severity": "high",
                 "title": "Açık DNS çözümleyici (amplifikasyon riski)", "detail": "test"}]

    monkeypatch.setattr(udp, "scan", fake_udp)
    body = {"target": "127.0.0.1", "max_port": 3, "timeout": 0.2, "udp": True}
    free = app.post("/api/scan", json=body).json()
    assert free["udp_scanned"] is False and free["udp"] == []      # Free planda UDP yok
    plans.grant(1, "pro")
    report = app.post("/api/scan", json=body).json()
    assert report["udp_scanned"] is True and report["udp"][0]["service"] == "DNS"
    assert report["overall_risk"] >= 15 and any(f["plugin"] == "udp" for f in report["findings"])
    saved = app.get(f"/api/scans/{report['scan_id']}").json()
    assert saved["udp"] == report["udp"]


# ---------------------------------------------------------------- çoklu hedef
def test_batch_scan_runs_each_target_through_all_checks(app, monkeypatch):
    plans.grant(1, "pro")
    monkeypatch.setattr(config, "REQUIRE_TARGET_VERIFICATION", True)
    res = app.post("/api/scan/batch", json={"targets": ["scanme.nmap.org", "yetkisiz-ornek.com", "scanme.nmap.org"],
                                            "max_port": 1, "timeout": 0.2}).json()
    by_target = {r["target"]: r for r in res["results"]}
    assert list(by_target) == ["scanme.nmap.org", "yetkisiz-ornek.com"]          # tekrar eden hedef bir kez
    assert by_target["yetkisiz-ornek.com"]["ok"] is False and "doğrulanmış" in by_target["yetkisiz-ornek.com"]["error"]
    assert app.post("/api/scan/batch", json={"targets": [f"h{i}.com" for i in range(11)]}).status_code == 422


# ---------------------------------------------------------------- SIEM
def test_syslog_line_is_rfc5424_with_json_body():
    line = siem.format_line({"type": "audit", "action": "login_failed", "ip": "1.2.3.4"}, "medium")
    head, body = line.split(" - login_failed - " if " - login_failed - " in line else " - audit - ", 1)
    assert head.startswith("<108>1 ")             # facility 13 (log audit) * 8 + 4 (uyarı)
    assert line.split(" ")[3] == "reconclaw" and json.loads(body)["ip"] == "1.2.3.4"


def test_audit_events_reach_syslog_server(monkeypatch):
    receiver = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    receiver.bind(("127.0.0.1", 0))
    receiver.settimeout(5)
    monkeypatch.setattr(config, "SYSLOG_HOST", "127.0.0.1")
    monkeypatch.setattr(config, "SYSLOG_PORT", receiver.getsockname()[1])
    monkeypatch.setattr(config, "SYSLOG_PROTOCOL", "udp")
    try:
        audit.log("login_failed", None, detail="saldirgan@example.com", ip="203.0.113.5")
        data = receiver.recv(9000).decode()
    finally:
        receiver.close()
    assert data.startswith("<108>1 ") and "reconclaw" in data
    event = json.loads(data.split(" - ", 2)[2])
    assert event["action"] == "login_failed" and event["ip"] == "203.0.113.5"


def test_events_export_is_ndjson_of_own_events(app):
    res = app.get("/api/events")
    assert res.headers["content-type"].startswith("application/x-ndjson")
    events = [json.loads(line) for line in res.text.splitlines()]
    assert any(e["type"] == "audit" and e["action"] == "register" for e in events)
    assert app.get("/api/events?since=2999-01-01").text == ""


def test_open_resolver_lowers_grade_and_maps_to_attack():
    from core import intel

    base = {"analysis": [], "cve_alerts": [], "findings": []}
    assert intel.scorecard(base)["grade"] == "A+"
    resolver = {**base, "findings": [{"plugin": "udp", "port": 53, "protocol": "udp", "service": "DNS",
                                      "severity": "high", "title": "Açık DNS çözümleyici (amplifikasyon riski)", "detail": ""}]}
    card = intel.scorecard(resolver)
    assert card["grade"] == "C" and any("UDP" in c for c in card["caps"])
    techniques = {t["id"] for tac in intel.attack_mapping(resolver)["tactics"] for t in tac["techniques"]}
    assert "T1498.002" in techniques
    # Yetkili DNS sunucusu (info) notu düşürmez
    authoritative = {**base, "findings": [{**resolver["findings"][0], "severity": "info"}]}
    assert intel.scorecard(authoritative)["grade"] == "A+"
