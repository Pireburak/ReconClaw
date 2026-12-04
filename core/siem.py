"""
v11.0 Atlas: SIEM entegrasyonu.

İki yol:
  1. Gönderim (push): sunucu sahibi `.env`'de SYSLOG_HOST tanımlarsa denetim olayları ve izleme alarmları
     RFC 5424 syslog satırı olarak (gövde JSON) gerçek zamanlı gönderilir. Hedefi yalnızca sunucu sahibi
     belirler; kullanıcılar keyfi bir adrese istek attıramaz (SSRF yok).
  2. Çekme (pull): her kullanıcı /api/events ile kendi olaylarını NDJSON olarak alır (API anahtarıyla
     Elastic / Splunk / Wazuh betiklerinden periyodik çekilebilir).

Gönderim hatası asıl isteği asla bozmaz.
"""

import json
import queue
import socket
import threading
from contextlib import closing
from datetime import datetime, timezone

from core import config
from core.db_manager import get_db_connection

APP_NAME = "reconclaw"
# syslog önem dereceleri: 2 kritik, 3 hata, 4 uyarı, 5 dikkat, 6 bilgi
SEVERITY = {"critical": 2, "high": 3, "medium": 4, "low": 5, "info": 6}
WARN_ACTIONS = {"login_failed", "twofa_failed", "payment_bad_hash", "admin_disable", "admin_delete", "admin_role"}


def enabled() -> bool:
    return bool(config.SYSLOG_HOST)


def format_line(event: dict, severity: str = "info") -> str:
    """RFC 5424: <PRI>1 ZAMAN HOST UYGULAMA - MSGID - MESAJ  (facility 13 = log audit)."""
    pri = 13 * 8 + SEVERITY.get(severity, 6)
    ts = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    host = (socket.gethostname() or "-").replace(" ", "_")[:255]
    msgid = (event.get("type") or "event").replace(" ", "_")[:32]
    body = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
    return f"<{pri}>1 {ts} {host} {APP_NAME} - {msgid} - {body}"


_queue: "queue.Queue[bytes]" = queue.Queue(maxsize=10000)
_worker = None
_lock = threading.Lock()


def _send(line: bytes):
    try:
        if config.SYSLOG_PROTOCOL == "tcp":
            with socket.create_connection((config.SYSLOG_HOST, config.SYSLOG_PORT), timeout=2) as sock:
                sock.sendall(line + b"\n")   # RFC 6587 satır sonuyla çerçeveleme
        else:
            with socket.socket(socket.AF_INET6 if ":" in config.SYSLOG_HOST else socket.AF_INET,
                               socket.SOCK_DGRAM) as sock:
                sock.settimeout(1)
                sock.sendto(line[:8192], (config.SYSLOG_HOST, config.SYSLOG_PORT))
    except OSError:
        pass


def _run():
    while True:
        _send(_queue.get())


def emit(event: dict, severity: str = "info"):
    """Olayı sıraya koyar; gönderimi tek bir arka plan iş parçacığı yapar (istek hiç beklemez).
    Syslog sunucusu uzun süre kapalı kalır ve sıra dolarsa yeni olaylar düşürülür."""
    global _worker
    if not enabled():
        return
    with _lock:
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_run, name="siem-syslog", daemon=True)
            _worker.start()
    try:
        _queue.put_nowait(format_line(event, severity).encode("utf-8"))
    except queue.Full:
        pass


def audit_event(action, user_id, actor_id, detail, ip, created_at):
    emit({"type": "audit", "action": action, "user_id": user_id, "actor_id": actor_id,
          "detail": detail, "ip": ip, "time": created_at},
         "medium" if action in WARN_ACTIONS else "info")


def alert_event(user_id, target, level, title, detail, created_at):
    emit({"type": "alert", "user_id": user_id, "target": target, "level": level, "title": title,
          "detail": detail, "time": created_at}, level)


def export_user_events(user_id, since: str = "", limit: int = 500) -> list:
    """Kullanıcının denetim olayları ve izleme alarmları, zamana göre sıralı NDJSON satırları."""
    since = since.replace("T", " ") if since else "0000"
    with closing(get_db_connection()) as conn:
        audits = conn.execute(
            "SELECT action, detail, ip, created_at FROM audit_log WHERE user_id = ? AND created_at > ? "
            "ORDER BY id DESC LIMIT ?", (user_id, since, limit)).fetchall()
        alerts = conn.execute(
            "SELECT target, level, title, detail, created_at FROM alerts WHERE user_id = ? AND created_at > ? "
            "ORDER BY id DESC LIMIT ?", (user_id, since, limit)).fetchall()
    events = [{"type": "audit", "action": r["action"], "detail": r["detail"], "ip": r["ip"], "time": r["created_at"]}
              for r in audits]
    events += [{"type": "alert", "target": r["target"], "level": r["level"], "title": r["title"],
                "detail": r["detail"], "time": r["created_at"]} for r in alerts]
    events.sort(key=lambda e: e["time"])
    return [json.dumps(e, ensure_ascii=False) + "\n" for e in events[-limit:]]
