"""
v11.0 Atlas: UDP servis taraması.

UDP'de bağlantı yoktur; "kapalı" ile "yanıt vermedi" ayırt edilemez. Bu yüzden her port için servisin
anladığı ZARARSIZ, standart bir istek gönderilir ve yalnızca yanıt gelen servis "açık" sayılır:

  53    DNS        : example.com için standart A sorgusu (özyineleme istenir)
  123   NTP        : istemci saat isteği (mode 3; amplifikasyon aracı olan monlist KULLANILMAZ)
  1900  SSDP/UPnP  : M-SEARCH keşif isteği
  11211 Memcached  : salt-okunur "stats" komutu

Bu servisler internete açık olduğunda DDoS amplifikasyonu için kötüye kullanılabilir; bulgular bu
riske göre derecelendirilir. Kimlik tahmini gerektiren servisler (ör. SNMP community) taranmaz.
"""

import asyncio
import random
import struct

PROBE_TIMEOUT = 2.0


def _dns_query() -> tuple[bytes, int]:
    txid = random.randint(0, 0xFFFF)
    header = struct.pack(">HHHHHH", txid, 0x0100, 1, 0, 0, 0)  # RD=1, 1 soru
    qname = b"".join(bytes([len(p)]) + p.encode() for p in "example.com".split(".")) + b"\x00"
    return header + qname + struct.pack(">HH", 1, 1), txid


def _dns_parse(data: bytes, txid: int) -> dict | None:
    if len(data) < 12:
        return None
    rid, flags, _, ancount, _, _ = struct.unpack(">HHHHHH", data[:12])
    if rid != txid or not flags & 0x8000:      # yanıt değil veya başka sorguya ait
        return None
    recursive = bool(flags & 0x0080) and ancount > 0 and (flags & 0x000F) == 0
    if recursive:
        return {"severity": "high", "title": "Açık DNS çözümleyici (amplifikasyon riski)",
                "detail": "Sunucu herkes için özyinelemeli sorgu yanıtlıyor; DDoS amplifikasyonunda kullanılabilir. "
                          "Özyinelemeyi yalnızca iç ağa açın."}
    return {"severity": "info", "title": "DNS sunucusu UDP'de yanıt veriyor",
            "detail": "Yetkili (authoritative) DNS sunucusu olarak beklenen bir durumdur; özyineleme kapalı görünüyor."}


def _ntp_query() -> tuple[bytes, None]:
    return b"\x1b" + b"\x00" * 47, None     # LI=0, VN=3, Mode=3 (istemci)


def _ntp_parse(data: bytes, _) -> dict | None:
    if len(data) < 48 or (data[0] & 0x07) != 4:   # mode 4 = sunucu yanıtı
        return None
    return {"severity": "low", "title": "NTP sunucusu internete açık",
            "detail": "Saat servisi dışarıdan erişilebilir. Gerekmiyorsa erişimi kısıtlayın ve monlist / mode 6-7 "
                      "sorgularının kapalı olduğundan emin olun."}


def _ssdp_query() -> tuple[bytes, None]:
    msg = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\n"
           "MX: 1\r\nST: ssdp:all\r\n\r\n")
    return msg.encode(), None


def _ssdp_parse(data: bytes, _) -> dict | None:
    if not data.upper().startswith(b"HTTP/1.1 200"):
        return None
    return {"severity": "medium", "title": "SSDP / UPnP internete açık",
            "detail": "UPnP keşif servisi dışarıdan yanıt veriyor: cihaz bilgisi sızdırır ve amplifikasyonda kullanılabilir. "
                      "Modem / cihazda UPnP'yi WAN tarafına kapatın."}


def _memcached_query() -> tuple[bytes, None]:
    return struct.pack(">HHHH", 0x1234, 0, 1, 0) + b"stats\r\n", None   # UDP çerçeve başlığı + komut


def _memcached_parse(data: bytes, _) -> dict | None:
    if len(data) < 8 or b"STAT " not in data[8:200]:
        return None
    return {"severity": "high", "title": "Memcached UDP internete açık (yüksek amplifikasyon)",
            "detail": "Memcached UDP portu dışarıdan yanıt veriyor; bilinen en güçlü DDoS amplifikasyon vektörlerinden "
                      "biridir. UDP'yi kapatın (-U 0) ve servisi yalnızca iç ağa açın."}


PROBES = [
    (53, "DNS", _dns_query, _dns_parse),
    (123, "NTP", _ntp_query, _ntp_parse),
    (1900, "SSDP", _ssdp_query, _ssdp_parse),
    (11211, "Memcached", _memcached_query, _memcached_parse),
]


class _Collector(asyncio.DatagramProtocol):
    def __init__(self):
        self.future = asyncio.get_running_loop().create_future()

    def datagram_received(self, data, addr):
        if not self.future.done():
            self.future.set_result(data)

    def error_received(self, exc):   # ICMP port unreachable vb.
        if not self.future.done():
            self.future.set_result(None)


async def _probe(ip: str, port: int, service: str, build, parse, timeout: float) -> dict | None:
    loop = asyncio.get_running_loop()
    payload, state = build()
    try:
        transport, proto = await loop.create_datagram_endpoint(_Collector, remote_addr=(ip, port))
    except OSError:
        return None
    try:
        transport.sendto(payload)
        data = await asyncio.wait_for(proto.future, timeout)
    except (asyncio.TimeoutError, OSError):
        return None
    finally:
        transport.close()
    if not data:
        return None
    result = parse(data, state)
    if result is None:
        return None
    return {"plugin": "udp", "port": port, "protocol": "udp", "service": service, **result}


async def scan(ip: str, timeout: float = PROBE_TIMEOUT, probes=None) -> list:
    """Sondaları eşzamanlı çalıştırır; yalnızca yanıt veren servisler için bulgu döndürür."""
    jobs = [_probe(ip, port, service, build, parse, timeout) for port, service, build, parse in (probes or PROBES)]
    results = await asyncio.gather(*jobs, return_exceptions=True)
    return [r for r in results if isinstance(r, dict)]
