"""
Denetim kaydı (audit log).

Giriş denemeleri, plan değişiklikleri, API anahtarı işlemleri ve yönetici eylemleri gibi
güvenlik açısından önemli olaylar burada kayıt altına alınır. Kullanıcı kendi hesabının
kaydını Ayarlar'da, yönetici tüm kayıtları Yönetim panelinde görür.
"""

from contextlib import closing
from datetime import datetime

from core.db_manager import get_db_connection

# eylem -> arayüzde gösterilen açıklama
ACTIONS = {
    "login": "Giriş yapıldı",
    "login_failed": "Hatalı giriş denemesi",
    "register": "Hesap oluşturuldu",
    "email_code_sent": "E-posta doğrulama kodu gönderildi",
    "email_verified": "E-posta doğrulandı",
    "oauth_login": "Sosyal giriş",
    "password_change": "Parola değiştirildi",
    "token_create": "API anahtarı oluşturuldu",
    "token_revoke": "API anahtarı iptal edildi",
    "sessions_revoke": "Diğer oturumlar kapatıldı",
    "plan_checkout": "Plan değiştirildi",
    "plan_cancel": "Abonelik iptal edildi",
    "payment_paid": "Ödeme alındı",
    "bank_order": "Havale siparişi oluşturuldu",
    "payment_failed": "Ödeme başarısız",
    "payment_bad_hash": "Geçersiz ödeme bildirimi",
    "password_reset_request": "Şifre sıfırlama istendi",
    "password_reset": "Şifre e-postayla sıfırlandı",
    "monitor_create": "İzleme görevi eklendi",
    "monitor_delete": "İzleme görevi silindi",
    "share_create": "Rapor paylaşıma açıldı",
    "target_email_claim": "Alan adı kurumsal e-postayla eklendi",
    "twofa_enabled": "İki adımlı doğrulama açıldı",
    "twofa_disabled": "İki adımlı doğrulama kapatıldı",
    "twofa_login": "İki adımlı doğrulamayla giriş",
    "twofa_failed": "Hatalı iki adımlı doğrulama kodu",
    "twofa_recovery_new": "Yeni kurtarma kodları üretildi",
    "org_created": "Şirket çalışma alanı oluşturuldu",
    "org_invite": "Şirkete davet gönderildi",
    "org_join": "Şirkete katılındı",
    "org_role": "Şirket rolü değişti",
    "org_member_removed": "Şirketten çıkarıldı / ayrıldı",
    "org_2fa_policy": "Şirket 2FA politikası değişti",
    "org_dissolved": "Şirket çalışma alanı kapatıldı",
    "target_shared": "Hedef şirketle paylaşıldı",
    "target_unshared": "Hedef şirket paylaşımından çıkarıldı",
    "share_revoke": "Rapor paylaşımı kapatıldı",
    "admin_report_view": "Yönetimden rapor görüntülendi",
    "admin_role": "Yönetici rolü değişti",
    "admin_plan": "Yönetici plan atadı",
    "admin_disable": "Hesap askıya alındı",
    "admin_enable": "Hesap yeniden açıldı",
    "admin_delete": "Hesap yönetici tarafından silindi",
    "admin_payments_clear": "Demo ödeme kayıtları silindi",
}


def _now():
    return datetime.now().replace(microsecond=0).isoformat(" ")


def log(action: str, user_id=None, actor_id=None, detail: str = "", ip: str = ""):
    """Bir olayı kaydeder. Kayıt hatası asıl isteği asla bozmamalı."""
    now = _now()
    actor = actor_id if actor_id is not None else user_id
    detail, ip = (detail or "")[:300], (ip or "")[:64]
    try:
        with closing(get_db_connection()) as conn, conn:
            conn.execute(
                "INSERT INTO audit_log (user_id, actor_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (user_id, actor, action, detail, ip, now),
            )
    except Exception:  # noqa: BLE001
        pass
    # v11.0: SIEM'e gerçek zamanlı gönderim (SYSLOG_HOST tanımlıysa); veritabanı yazılamasa bile olay iletilir
    try:
        from core import siem

        siem.audit_event(action, user_id, actor, detail, ip, now)
    except Exception:  # noqa: BLE001
        pass


def entries(user_id=None, limit: int = 50, action: str = "") -> list:
    """user_id verilirse yalnızca o kullanıcının kayıtları, verilmezse tümü (yönetici)."""
    sql = ("SELECT a.id, a.user_id, a.actor_id, a.action, a.detail, a.ip, a.created_at, "
           "u.email AS user_email, act.email AS actor_email FROM audit_log a "
           "LEFT JOIN users u ON u.id = a.user_id LEFT JOIN users act ON act.id = a.actor_id WHERE 1 = 1")
    params = []
    if user_id is not None:
        sql += " AND a.user_id = ?"
        params.append(user_id)
    if action:
        sql += " AND a.action = ?"
        params.append(action)
    sql += " ORDER BY a.id DESC LIMIT ?"
    params.append(max(1, min(limit, 500)))
    with closing(get_db_connection()) as conn:
        rows = conn.execute(sql, params).fetchall()
    return [{**dict(r), "label": ACTIONS.get(r["action"], r["action"])} for r in rows]
