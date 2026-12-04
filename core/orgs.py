"""
v10.0 Bastion: şirket çalışma alanları.

Bir şirket (org) altında birden çok kullanıcı çalışır. Roller:
  * owner     (şirket sahibi)       : üyeleri davet eder / çıkarır, rol ve 2FA zorunluluğunu belirler, tarar
  * security  (güvenlik sorumlusu)  : şirketle paylaşılan alan adlarını tarar
  * auditor   (denetçi)             : yalnızca okur: şirket taramalarını görür, tarama yapamaz

Paylaşım: bir üyenin DOĞRULANMIŞ hedefi şirketle paylaşılınca, tarama yetkisi olan üyeler (owner, security)
de o alan adını (DNS / e-posta doğrulamasında alt alan adları dahil) tarayabilir. Şirket "2FA zorunlu" ise
iki adımlı doğrulaması kapalı üye şirket alan adlarını tarayamaz.
Bir kullanıcı aynı anda yalnızca bir şirkete üye olabilir.
"""

import hashlib
import json
import secrets
from contextlib import closing
from datetime import datetime, timedelta

from core import verify
from core.db_manager import get_db_connection

ROLES = ("owner", "security", "auditor")
ROLE_LABELS = {"owner": "Şirket sahibi", "security": "Güvenlik sorumlusu", "auditor": "Denetçi"}
SCAN_ROLES = ("owner", "security")
INVITE_DAYS = 7


class OrgError(Exception):
    pass


def _now():
    return datetime.now().replace(microsecond=0)


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def membership(user_id):
    with closing(get_db_connection()) as conn:
        row = conn.execute(
            "SELECT o.id AS org_id, o.name, o.owner_id, o.require_2fa, m.role FROM org_members m "
            "JOIN orgs o ON o.id = m.org_id WHERE m.user_id = ?", (user_id,)).fetchone()
    return dict(row) if row else None


def _require(user, roles=ROLES):
    m = membership(user["id"])
    if m is None:
        raise OrgError("Bir şirket çalışma alanına üye değilsiniz.")
    if m["role"] not in roles:
        raise OrgError("Bu işlem için şirket sahibi olmanız gerekiyor." if roles == ("owner",)
                       else "Bu işlem için yetkiniz yok.")
    return m


def create(user, name: str) -> dict:
    name = " ".join((name or "").split())[:80]
    if len(name) < 2:
        raise OrgError("Şirket adı en az 2 karakter olmalı.")
    if membership(user["id"]):
        raise OrgError("Zaten bir şirket çalışma alanına üyesiniz. Önce ondan ayrılın.")
    now = _now().isoformat(" ")
    with closing(get_db_connection()) as conn, conn:
        org_id = conn.execute("INSERT INTO orgs (name, owner_id, created_at) VALUES (?, ?, ?)",
                              (name, user["id"], now)).lastrowid
        conn.execute("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
                     (org_id, user["id"], now))
    return detail(user)


def detail(user) -> dict | None:
    m = membership(user["id"])
    if m is None:
        return None
    with closing(get_db_connection()) as conn:
        members = conn.execute(
            "SELECT u.id, u.email, u.name, u.totp_enabled, m.role, m.created_at FROM org_members m "
            "JOIN users u ON u.id = m.user_id WHERE m.org_id = ? "
            "ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'security' THEN 1 ELSE 2 END, u.id",
            (m["org_id"],)).fetchall()
        invites = conn.execute(
            "SELECT id, email, role, created_at, expires_at FROM org_invites WHERE org_id = ? AND accepted_at IS NULL "
            "AND expires_at > ? ORDER BY id DESC", (m["org_id"], _now().isoformat(" "))).fetchall() \
            if m["role"] == "owner" else []
        domains = conn.execute(
            "SELECT t.id, t.host, t.method, t.verified_at, u.email AS shared_by FROM targets t "
            "JOIN users u ON u.id = t.user_id WHERE t.org_id = ? AND t.verified_at IS NOT NULL ORDER BY t.host",
            (m["org_id"],)).fetchall()
    return {
        "id": m["org_id"], "name": m["name"], "role": m["role"], "role_label": ROLE_LABELS[m["role"]],
        "require_2fa": bool(m["require_2fa"]), "can_scan": scan_allowed(user, m),
        "members": [{**dict(r), "totp_enabled": bool(r["totp_enabled"]), "role_label": ROLE_LABELS[r["role"]]}
                    for r in members],
        "invites": [dict(r) for r in invites],
        "domains": [dict(r) for r in domains],
    }


def scan_allowed(user, m=None) -> bool:
    m = m or membership(user["id"])
    if m is None or m["role"] not in SCAN_ROLES:
        return False
    return not (m["require_2fa"] and not user["totp_enabled"])


# ---------------------------------------------------------------- davet
def invite(actor, email: str, role: str) -> str:
    m = _require(actor, ("owner",))
    email = (email or "").strip().lower()
    if "@" not in email or len(email) > 254:
        raise OrgError("Geçerli bir e-posta adresi girin.")
    if role not in ("security", "auditor"):
        raise OrgError("Rol güvenlik sorumlusu veya denetçi olabilir.")
    with closing(get_db_connection()) as conn, conn:
        existing = conn.execute("SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id "
                                "WHERE m.org_id = ? AND u.email = ?", (m["org_id"], email)).fetchone()
        if existing:
            raise OrgError("Bu kişi zaten şirket üyesi.")
        token = secrets.token_urlsafe(32)
        now = _now()
        conn.execute("DELETE FROM org_invites WHERE org_id = ? AND email = ? AND accepted_at IS NULL",
                     (m["org_id"], email))
        conn.execute("INSERT INTO org_invites (org_id, email, role, token_hash, invited_by, created_at, expires_at) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?)",
                     (m["org_id"], email, role, _sha256(token), actor["id"], now.isoformat(" "),
                      (now + timedelta(days=INVITE_DAYS)).isoformat(" ")))
    return token


def invite_info(token: str):
    with closing(get_db_connection()) as conn:
        row = conn.execute(
            "SELECT i.*, o.name AS org_name FROM org_invites i JOIN orgs o ON o.id = i.org_id "
            "WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.expires_at > ?",
            (_sha256(token or ""), _now().isoformat(" "))).fetchone()
    return dict(row) if row else None


def accept(user, token: str) -> dict:
    inv = invite_info(token)
    if inv is None:
        raise OrgError("Davet geçersiz veya süresi dolmuş. Şirket sahibinden yeni davet isteyin.")
    if inv["email"].lower() != user["email"].lower():
        raise OrgError(f"Bu davet {inv['email']} adresine gönderildi. O adresle giriş yapın.")
    if not user["email_verified"]:
        raise OrgError("Daveti kabul etmek için e-posta adresinizin doğrulanmış olması gerekir "
                       "(Google / Microsoft ile giriş veya e-posta kodu).")
    if membership(user["id"]):
        raise OrgError("Zaten bir şirket çalışma alanına üyesiniz. Önce ondan ayrılın.")
    with closing(get_db_connection()) as conn, conn:
        conn.execute("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
                     (inv["org_id"], user["id"], inv["role"], _now().isoformat(" ")))
        conn.execute("UPDATE org_invites SET accepted_at = ? WHERE id = ?", (_now().isoformat(" "), inv["id"]))
    return detail(user)


def cancel_invite(actor, invite_id: int):
    m = _require(actor, ("owner",))
    with closing(get_db_connection()) as conn, conn:
        if not conn.execute("DELETE FROM org_invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL",
                            (invite_id, m["org_id"])).rowcount:
            raise OrgError("Davet bulunamadı.")


# ---------------------------------------------------------------- üyeler ve ayarlar
def set_role(actor, member_id: int, role: str):
    m = _require(actor, ("owner",))
    if role not in ("security", "auditor"):
        raise OrgError("Rol güvenlik sorumlusu veya denetçi olabilir.")
    if member_id == actor["id"]:
        raise OrgError("Kendi rolünüzü değiştiremezsiniz.")
    with closing(get_db_connection()) as conn, conn:
        if not conn.execute("UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ? AND role != 'owner'",
                            (role, m["org_id"], member_id)).rowcount:
            raise OrgError("Üye bulunamadı.")


def remove_member(actor, member_id: int):
    """Sahip başka bir üyeyi çıkarır; üye kendisi ayrılabilir. Sahip şirketi ancak dağıtarak bırakır."""
    m = _require(actor)
    if member_id != actor["id"] and m["role"] != "owner":
        raise OrgError("Üyeleri yalnızca şirket sahibi çıkarabilir.")
    if member_id == m["owner_id"]:
        raise OrgError("Şirket sahibi ayrılamaz; şirketi dağıtabilirsiniz.")
    with closing(get_db_connection()) as conn, conn:
        if not conn.execute("DELETE FROM org_members WHERE org_id = ? AND user_id = ?",
                            (m["org_id"], member_id)).rowcount:
            raise OrgError("Üye bulunamadı.")
        # Ayrılan üyenin kanıtladığı hedefler şirketle paylaşımdan çıkar
        conn.execute("UPDATE targets SET org_id = NULL WHERE user_id = ? AND org_id = ?", (member_id, m["org_id"]))


def dissolve(actor):
    m = _require(actor, ("owner",))
    with closing(get_db_connection()) as conn, conn:
        conn.execute("UPDATE targets SET org_id = NULL WHERE org_id = ?", (m["org_id"],))
        conn.execute("DELETE FROM orgs WHERE id = ?", (m["org_id"],))


def set_require_2fa(actor, on: bool):
    m = _require(actor, ("owner",))
    if on and not actor["totp_enabled"]:
        raise OrgError("Zorunluluğu açmadan önce kendi hesabınızda iki adımlı doğrulamayı açın.")
    with closing(get_db_connection()) as conn, conn:
        conn.execute("UPDATE orgs SET require_2fa = ? WHERE id = ?", (int(bool(on)), m["org_id"]))


def share_target(user, target_id: int, share: bool):
    m = _require(user, SCAN_ROLES)
    with closing(get_db_connection()) as conn, conn:
        row = conn.execute("SELECT verified_at FROM targets WHERE id = ? AND user_id = ?",
                           (target_id, user["id"])).fetchone()
        if row is None:
            raise OrgError("Hedef bulunamadı.")
        if share and not row["verified_at"]:
            raise OrgError("Yalnızca doğrulanmış hedefler şirketle paylaşılabilir.")
        conn.execute("UPDATE targets SET org_id = ? WHERE id = ?", (m["org_id"] if share else None, target_id))


# ---------------------------------------------------------------- ortak taramalar
def _org_domains(conn, org_id):
    return conn.execute("SELECT host, method FROM targets WHERE org_id = ? AND verified_at IS NOT NULL",
                        (org_id,)).fetchall()


def _scan_in_org(conn, org_id, scan_row) -> bool:
    member = conn.execute("SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?",
                          (org_id, scan_row["user_id"])).fetchone()
    return member is not None and any(verify.covers(d, scan_row["target"]) for d in _org_domains(conn, org_id))


def scans(user, limit: int = 50) -> list:
    """Şirket üyelerinin, şirket alan adlarına yaptığı son taramalar (tüm roller görebilir)."""
    m = _require(user)
    with closing(get_db_connection()) as conn:
        rows = conn.execute(
            "SELECT s.id, s.target, s.risk_score, s.risk_level, s.open_count, s.scan_time, s.user_id, u.email "
            "FROM scans s JOIN org_members om ON om.user_id = s.user_id AND om.org_id = ? "
            "JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 500", (m["org_id"],)).fetchall()
        domains = _org_domains(conn, m["org_id"])
    out = [dict(r) for r in rows if any(verify.covers(d, r["target"]) for d in domains)]
    return out[:max(1, min(limit, 200))]


def shared_report(user, scan_id: int):
    """Şirket arkadaşının şirket alan adına yaptığı taramanın raporu (salt-okunur); yoksa None."""
    m = membership(user["id"])
    if m is None:
        return None
    with closing(get_db_connection()) as conn:
        row = conn.execute("SELECT id, user_id, target, report FROM scans WHERE id = ?", (scan_id,)).fetchone()
        if row is None or row["report"] is None or not _scan_in_org(conn, m["org_id"], row):
            return None
    report = json.loads(row["report"])
    report["scan_id"] = scan_id
    report["shared_from_org"] = True
    return report
