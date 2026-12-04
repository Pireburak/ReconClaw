"""
v10.0 Bastion: iki adımlı doğrulama (TOTP, RFC 6238).

Google Authenticator, Microsoft Authenticator, 1Password vb. uygulamalarla çalışır: 30 saniyelik
adımlarla değişen 6 haneli kod, HMAC-SHA1. Saat kaymasına karşı bir önceki ve bir sonraki adım da
kabul edilir; aynı adım iki kez kullanılamaz (tekrar oynatma koruması).

Giriş akışı: parola / sosyal giriş / e-posta kodu doğru olsa bile 2FA açık hesapta oturum hemen açılmaz.
Kısa ömürlü bir "bekleyen giriş" jetonu çerezle verilir; kod doğrulanınca oturum açılır.
Telefon kaybına karşı 10 adet tek kullanımlık kurtarma kodu üretilir (yalnızca özetleri saklanır).
"""

import base64
import hashlib
import hmac
import secrets
import struct
import time
from contextlib import closing
from datetime import datetime, timedelta
from urllib.parse import quote

from core.db_manager import get_db_connection

STEP = 30
DIGITS = 6
WINDOW = 1                  # ±1 adım (±30 sn) saat kayması toleransı
PENDING_COOKIE = "rc_2fa"
PENDING_MINUTES = 5
MAX_ATTEMPTS = 5
RECOVERY_COUNT = 10
ISSUER = "ReconClaw"


class TwoFactorError(Exception):
    pass


def _now():
    return datetime.now().replace(microsecond=0)


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


# ---------------------------------------------------------------- algoritma
def new_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def code_at(secret: str, step: int) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(value % 10 ** DIGITS).zfill(DIGITS)


def match_step(secret: str, code: str, at: float | None = None) -> int | None:
    """Kod geçerliyse eşleşen zaman adımını, değilse None döndürür."""
    code = (code or "").strip().replace(" ", "")
    if not (code.isdigit() and len(code) == DIGITS) or not secret:
        return None
    now_step = int((time.time() if at is None else at) // STEP)
    for step in range(now_step - WINDOW, now_step + WINDOW + 1):
        if hmac.compare_digest(code_at(secret, step), code):
            return step
    return None


def provisioning_uri(secret: str, email: str) -> str:
    label = quote(f"{ISSUER}:{email}", safe=":@")
    return f"otpauth://totp/{label}?secret={secret}&issuer={ISSUER}&algorithm=SHA1&digits={DIGITS}&period={STEP}"


def qr_svg(uri: str) -> str:
    """Kurulum QR kodu (SVG). segno kurulu değilse boş döner; kullanıcı anahtarı elle girer."""
    try:
        import segno
    except ImportError:
        return ""
    return segno.make(uri, error="m").svg_inline(scale=4, dark="#111", light="#fff")


# ---------------------------------------------------------------- hesap ayarları
def status(user) -> dict:
    with closing(get_db_connection()) as conn:
        left = conn.execute("SELECT COUNT(*) FROM totp_recovery WHERE user_id = ? AND used_at IS NULL",
                            (user["id"],)).fetchone()[0]
    return {"enabled": bool(user["totp_enabled"]), "recovery_left": left}


def begin_setup(user) -> dict:
    """Yeni anahtar üretir (henüz etkin değil). Mevcut etkin anahtarın üzerine yazmaz."""
    if user["totp_enabled"]:
        raise TwoFactorError("İki adımlı doğrulama zaten açık. Yeniden kurmak için önce kapatın.")
    secret = new_secret()
    with closing(get_db_connection()) as conn, conn:
        conn.execute("UPDATE users SET totp_secret = ?, totp_last_step = 0 WHERE id = ?", (secret, user["id"]))
    uri = provisioning_uri(secret, user["email"])
    return {"secret": secret, "uri": uri, "qr_svg": qr_svg(uri)}


def _new_recovery_codes(conn, user_id) -> list:
    conn.execute("DELETE FROM totp_recovery WHERE user_id = ?", (user_id,))
    codes = [f"{secrets.token_hex(2)}-{secrets.token_hex(2)}-{secrets.token_hex(2)}".upper()
             for _ in range(RECOVERY_COUNT)]
    conn.executemany("INSERT INTO totp_recovery (user_id, code_hash) VALUES (?, ?)",
                     [(user_id, _sha256(c)) for c in codes])
    return codes


def enable(user_id, code: str) -> list:
    """Kurulumdaki kodu doğrular, 2FA'yı açar ve kurtarma kodlarını (yalnızca bir kez) döndürür."""
    with closing(get_db_connection()) as conn, conn:
        row = conn.execute("SELECT totp_secret, totp_enabled FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None or not row["totp_secret"]:
            raise TwoFactorError("Önce kurulumu başlatın.")
        if row["totp_enabled"]:
            raise TwoFactorError("İki adımlı doğrulama zaten açık.")
        step = match_step(row["totp_secret"], code)
        if step is None:
            raise TwoFactorError("Kod hatalı. Uygulamadaki güncel 6 haneli kodu girin ve telefon saatinin doğru olduğundan emin olun.")
        conn.execute("UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?", (step, user_id))
        return _new_recovery_codes(conn, user_id)


def check(user_id, code: str) -> str:
    """Giriş veya kritik işlem için kodu doğrular: TOTP kodu ya da tek kullanımlık kurtarma kodu.
    Döner: "totp" veya "recovery". Geçersizse TwoFactorError."""
    code = (code or "").strip()
    with closing(get_db_connection()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT totp_secret, totp_enabled, totp_last_step FROM users WHERE id = ?",
                           (user_id,)).fetchone()
        if row is None or not row["totp_enabled"]:
            raise TwoFactorError("İki adımlı doğrulama açık değil.")
        step = match_step(row["totp_secret"], code)
        if step is not None:
            if step <= row["totp_last_step"]:
                raise TwoFactorError("Bu kod az önce kullanıldı. Uygulamada yeni kodun gelmesini bekleyin.")
            conn.execute("UPDATE users SET totp_last_step = ? WHERE id = ?", (step, user_id))
            return "totp"
        normalized = code.upper().replace(" ", "")
        rec = conn.execute("SELECT id FROM totp_recovery WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
                           (user_id, _sha256(normalized))).fetchone()
        if rec is not None:
            conn.execute("UPDATE totp_recovery SET used_at = ? WHERE id = ?", (_now().isoformat(" "), rec["id"]))
            return "recovery"
    raise TwoFactorError("Kod hatalı veya süresi geçmiş.")


def disable(user_id, code: str):
    check(user_id, code)
    with closing(get_db_connection()) as conn, conn:
        conn.execute("UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = 0 WHERE id = ?",
                     (user_id,))
        conn.execute("DELETE FROM totp_recovery WHERE user_id = ?", (user_id,))


def regenerate_recovery(user_id, code: str) -> list:
    check(user_id, code)
    with closing(get_db_connection()) as conn, conn:
        return _new_recovery_codes(conn, user_id)


# ---------------------------------------------------------------- bekleyen giriş
def start_pending(user_id, remember: bool, method: str) -> str:
    token = secrets.token_urlsafe(32)
    now = _now()
    with closing(get_db_connection()) as conn, conn:
        conn.execute("DELETE FROM twofa_pending WHERE user_id = ? OR expires_at < ?", (user_id, now.isoformat(" ")))
        conn.execute("INSERT INTO twofa_pending (token_hash, user_id, remember, method, created_at, expires_at) "
                     "VALUES (?, ?, ?, ?, ?, ?)",
                     (_sha256(token), user_id, int(bool(remember)), method[:20], now.isoformat(" "),
                      (now + timedelta(minutes=PENDING_MINUTES)).isoformat(" ")))
    return token


def pending(token: str | None):
    if not token:
        return None
    with closing(get_db_connection()) as conn:
        return conn.execute(
            "SELECT p.*, u.email FROM twofa_pending p JOIN users u ON u.id = p.user_id "
            "WHERE p.token_hash = ? AND p.expires_at > ? AND u.disabled = 0",
            (_sha256(token), _now().isoformat(" "))).fetchone()


def complete_pending(token: str | None, code: str) -> tuple:
    """Bekleyen girişi kodla tamamlar. Döner: (user_id, remember, method, kullanılan kod türü)."""
    row = pending(token)
    if row is None:
        raise TwoFactorError("Doğrulama süresi doldu. Yeniden giriş yapın.")
    if row["attempts"] >= MAX_ATTEMPTS:
        with closing(get_db_connection()) as conn, conn:
            conn.execute("DELETE FROM twofa_pending WHERE token_hash = ?", (row["token_hash"],))
        raise TwoFactorError("Çok fazla hatalı deneme. Yeniden giriş yapın.")
    try:
        kind = check(row["user_id"], code)
    except TwoFactorError:
        with closing(get_db_connection()) as conn, conn:
            conn.execute("UPDATE twofa_pending SET attempts = attempts + 1 WHERE token_hash = ?", (row["token_hash"],))
        raise
    with closing(get_db_connection()) as conn, conn:
        conn.execute("DELETE FROM twofa_pending WHERE token_hash = ?", (row["token_hash"],))
    return row["user_id"], bool(row["remember"]), row["method"], kind
