"""v10.0 Bastion: iki adımlı doğrulama (TOTP) ve şirket çalışma alanları."""
import base64
import sqlite3
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from core import auth, config, oauth, orgs, totp, verify  # noqa: E402


@pytest.fixture
def app(tmp_path, monkeypatch):
    from core import db_manager

    monkeypatch.setattr(db_manager, "DB_PATH", str(tmp_path / "bastion.db"))
    monkeypatch.setattr(config, "REQUIRE_EMAIL_VERIFICATION", False)
    import main

    with TestClient(main.app) as c:
        yield c


def register(client, email, password="parola123"):
    client.cookies.clear()
    res = client.post("/auth/register", json={"email": email, "password": password})
    assert res.status_code == 200, res.text
    return res.json()["user"]


def login(client, email, password="parola123"):
    client.cookies.clear()
    return client.post("/auth/login", json={"email": email, "password": password})


def mark_verified(user_id):
    from core import db_manager

    conn = sqlite3.connect(db_manager.DB_PATH)
    conn.execute("UPDATE users SET email_verified = 1, email_verified_by = 'oauth' WHERE id = ?", (user_id,))
    conn.commit()
    conn.close()


def now_code(secret, offset=0):
    return totp.code_at(secret, int(time.time() // totp.STEP) + offset)


def enable_2fa(client):
    setup = client.post("/api/me/2fa/setup").json()
    res = client.post("/api/me/2fa/enable", json={"code": now_code(setup["secret"])})
    assert res.status_code == 200, res.text
    return setup["secret"], res.json()["recovery_codes"]


# ---------------------------------------------------------------- TOTP algoritması
def test_totp_matches_rfc6238_vectors():
    secret = base64.b32encode(b"12345678901234567890").decode().rstrip("=")
    assert totp.code_at(secret, 59 // 30) == "287082"
    assert totp.code_at(secret, 1111111109 // 30) == "081804"
    assert totp.code_at(secret, 1234567890 // 30) == "005924"
    assert totp.match_step(secret, "287082", at=59) == 1
    assert totp.match_step(secret, "287082", at=59 + 30) == 1   # bir adım geriden tolerans
    assert totp.match_step(secret, "287082", at=59 + 120) is None
    assert totp.match_step(secret, "abcdef", at=59) is None


# ---------------------------------------------------------------- 2FA akışı
def test_enable_2fa_then_login_requires_code_and_blocks_replay(app):
    user = register(app, "iki@example.com")
    setup = app.post("/api/me/2fa/setup").json()
    assert setup["uri"].startswith("otpauth://totp/ReconClaw:") and "<svg" in setup["qr_svg"]
    assert app.post("/api/me/2fa/enable", json={"code": "000000"}).status_code == 400
    res = app.post("/api/me/2fa/enable", json={"code": now_code(setup["secret"])})
    codes = res.json()["recovery_codes"]
    assert len(codes) == 10 and len(set(codes)) == 10
    assert app.get("/api/me").json()["totp_enabled"] is True

    # Parola doğru olsa da oturum açılmaz; bekleyen giriş başlar
    res = login(app, "iki@example.com")
    assert res.json()["two_factor_required"] is True
    assert auth.SESSION_COOKIE not in app.cookies and totp.PENDING_COOKIE in app.cookies
    assert app.get("/api/me").status_code == 401
    assert app.get("/iki-adim").status_code == 200

    assert app.post("/auth/2fa", json={"code": "000000"}).status_code == 400
    # Kurulumda kullanılan kod (aynı adım) tekrar kullanılamaz; bir sonraki adımın kodu kabul edilir
    used = now_code(setup["secret"])
    replay = app.post("/auth/2fa", json={"code": used})
    if replay.status_code == 200:   # adım sınırına denk geldiyse bir sonraki adımda kurulum kodu farklıdır
        assert app.get("/api/me").json()["id"] == user["id"]
    else:
        assert replay.status_code == 400
        res = app.post("/auth/2fa", json={"code": now_code(setup["secret"], 1)})
        assert res.status_code == 200, res.text
        assert app.get("/api/me").json()["id"] == user["id"]
    actions = [e["action"] for e in app.get("/api/me/audit").json()]
    assert "twofa_enabled" in actions and "twofa_login" in actions and "twofa_failed" in actions


def test_recovery_code_is_single_use_and_attempts_are_limited(app):
    register(app, "kurtar@example.com")
    _, codes = enable_2fa(app)
    login(app, "kurtar@example.com")
    assert app.post("/auth/2fa", json={"code": codes[0].lower()}).json()["recovery_used"] is True
    login(app, "kurtar@example.com")
    assert app.post("/auth/2fa", json={"code": codes[0]}).status_code == 400  # tekrar kullanılamaz
    for _ in range(totp.MAX_ATTEMPTS):
        app.post("/auth/2fa", json={"code": "111111"})
    res = app.post("/auth/2fa", json={"code": codes[1]})  # doğru kod bile olsa kilit: yeniden giriş gerekir
    assert res.status_code == 400 and "Yeniden giriş" in res.json()["detail"]
    assert app.get("/api/me").status_code == 401


def test_oauth_login_also_requires_2fa(app, monkeypatch):
    monkeypatch.setenv("GITHUB_CLIENT_ID", "cid")
    monkeypatch.setenv("GITHUB_CLIENT_SECRET", "sec")

    async def fake_complete(provider, code, redirect, verifier, form):
        return {"subject": "77", "email": "sosyal@example.com", "email_verified": True, "name": "S", "avatar_url": None}

    monkeypatch.setattr(oauth, "complete_login", fake_complete)
    state, _ = oauth.new_state("github")
    app.get(f"/auth/github/callback?code=k&state={state}", follow_redirects=False)
    secret, _ = enable_2fa(app)
    app.cookies.clear()
    state, _ = oauth.new_state("github")
    res = app.get(f"/auth/github/callback?code=k&state={state}", follow_redirects=False)
    assert res.headers["location"] == "/iki-adim"
    assert app.get("/api/me").status_code == 401
    assert app.post("/auth/2fa", json={"code": now_code(secret, 1)}).status_code == 200


def test_disable_requires_code_and_api_token_cannot_manage_2fa(app):
    register(app, "kapat@example.com")
    secret, _ = enable_2fa(app)
    assert app.post("/api/me/2fa/disable", json={"code": "123456"}).status_code == 400
    assert app.post("/api/me/2fa/disable", json={"code": now_code(secret, 1)}).status_code == 200
    assert app.get("/api/me").json()["totp_enabled"] is False
    assert login(app, "kapat@example.com").json().get("two_factor_required") is None
    # API anahtarıyla 2FA ayarlarına dokunulamaz
    res = app.post("/api/me/2fa/setup", headers={"Authorization": "Bearer herhangi"})
    assert res.status_code in (401, 403)


# ---------------------------------------------------------------- şirket çalışma alanı
def make_org_with_domain(app, monkeypatch):
    monkeypatch.setattr(config, "REQUIRE_TARGET_VERIFICATION", True)
    owner = register(app, "sahip@firma-ornek.com")
    mark_verified(owner["id"])
    assert app.post("/api/org", json={"name": "Örnek Firma"}).status_code == 200
    assert app.post("/api/targets/email-domain", json={"confirm": True}).status_code == 200
    target = app.get("/api/targets").json()["targets"][0]
    assert app.post(f"/api/targets/{target['id']}/share", json={"share": True}).status_code == 200
    return owner, target


def invite_and_join(app, owner_email, email, role):
    login(app, owner_email)
    link = app.post("/api/org/invites", json={"email": email, "role": role}).json()["link"]
    token = link.split("t=")[1]
    member = register(app, email)
    mark_verified(member["id"])
    res = app.post("/api/org/accept", json={"token": token})
    assert res.status_code == 200, res.text
    return member, token


def test_team_shares_verified_domain_by_role(app, monkeypatch):
    owner, _ = make_org_with_domain(app, monkeypatch)
    sec, _ = invite_and_join(app, "sahip@firma-ornek.com", "guvenlik@disaridan.com", "security")
    aud, _ = invite_and_join(app, "sahip@firma-ornek.com", "denetci@disaridan.com", "auditor")
    outsider = register(app, "yabanci@baska-ornek.com")

    verify.ensure_allowed(sec["id"], "www.firma-ornek.com")       # güvenlik sorumlusu tarar
    with pytest.raises(verify.VerifyError):
        verify.ensure_allowed(aud["id"], "firma-ornek.com")       # denetçi taramaz
    with pytest.raises(verify.VerifyError):
        verify.ensure_allowed(outsider["id"], "firma-ornek.com")  # dışarıdaki kişi taramaz

    detail = app.get("/api/org").json()["org"]   # son giriş: dışarıdaki kişi → şirketi yok
    assert detail is None
    login(app, "sahip@firma-ornek.com")
    detail = app.get("/api/org").json()["org"]
    assert [m["role"] for m in detail["members"]] == ["owner", "security", "auditor"]
    assert [d["host"] for d in detail["domains"]] == ["firma-ornek.com"]


def test_invite_requires_matching_verified_email(app, monkeypatch):
    make_org_with_domain(app, monkeypatch)
    token = app.post("/api/org/invites", json={"email": "davetli@disaridan.com", "role": "security"}).json()["link"].split("t=")[1]
    assert app.get(f"/davet?t={token}").status_code == 200
    register(app, "baskasi@disaridan.com")
    assert app.post("/api/org/accept", json={"token": token}).status_code == 400       # farklı e-posta
    unverified = register(app, "davetli@disaridan.com")
    assert app.post("/api/org/accept", json={"token": token}).status_code == 400       # doğrulanmamış e-posta
    mark_verified(unverified["id"])
    assert app.post("/api/org/accept", json={"token": token}).status_code == 200
    assert app.post("/api/org/accept", json={"token": token}).status_code == 400       # tek kullanımlık


def test_org_2fa_policy_blocks_members_without_2fa(app, monkeypatch):
    owner, _ = make_org_with_domain(app, monkeypatch)
    # Sahip kendi 2FA'sı kapalıyken zorunluluğu açamaz
    assert app.patch("/api/org", json={"require_2fa": True}).status_code == 400
    secret, _ = enable_2fa(app)
    login(app, "sahip@firma-ornek.com")
    app.post("/auth/2fa", json={"code": now_code(secret, 1)})
    assert app.patch("/api/org", json={"require_2fa": True}).json()["org"]["require_2fa"] is True

    # Sahibin oturumu açıkken davet (2FA'lı yeniden giriş aynı adımda kodu tekrar kullanamaz)
    token = app.post("/api/org/invites", json={"email": "guvenlik@disaridan.com", "role": "security"}).json()["link"].split("t=")[1]
    sec = register(app, "guvenlik@disaridan.com")
    mark_verified(sec["id"])
    assert app.post("/api/org/accept", json={"token": token}).status_code == 200
    with pytest.raises(verify.VerifyError):
        verify.ensure_allowed(sec["id"], "firma-ornek.com")       # 2FA yok → şirket alan adı kapalı
    assert app.get("/api/org").json()["org"]["can_scan"] is False
    enable_2fa(app)
    verify.ensure_allowed(sec["id"], "firma-ornek.com")


def test_teammates_see_shared_scans_and_leaving_unshares(app, monkeypatch):
    owner, _ = make_org_with_domain(app, monkeypatch)
    aud, _ = invite_and_join(app, "sahip@firma-ornek.com", "denetci@disaridan.com", "auditor")
    from core.db_manager import save_scan

    report = {"target": "www.firma-ornek.com", "resolved_ip": "93.184.216.34", "total_open": 0, "overall_risk": 0,
              "risk_level": {"label": "Düşük"}, "duration": 1.0, "scan_time": "2026-12-04 10:00:00",
              "analysis": [], "findings": []}
    scan_id = save_scan(report, owner["id"])
    other = save_scan({**report, "target": "kisisel-site.com"}, owner["id"])   # şirket alan adı değil

    # Denetçi, şirket alan adındaki taramayı görür; sahibin kişisel taramasını göremez
    assert [s["id"] for s in app.get("/api/org/scans").json()] == [scan_id]
    assert app.get(f"/api/scans/{scan_id}").json()["shared_from_org"] is True
    assert app.get(f"/api/scans/{other}").status_code == 404
    register(app, "yabanci@baska-ornek.com")
    assert app.get(f"/api/scans/{scan_id}").status_code == 404

    # Denetçi ayrılınca erişimi biter
    login(app, "denetci@disaridan.com")
    assert app.delete(f"/api/org/members/{aud['id']}").json()["org"] is None
    assert app.get(f"/api/scans/{scan_id}").status_code == 404


def test_only_owner_manages_members_and_owner_cannot_leave(app, monkeypatch):
    owner, _ = make_org_with_domain(app, monkeypatch)
    sec, _ = invite_and_join(app, "sahip@firma-ornek.com", "guvenlik@disaridan.com", "security")
    assert app.post("/api/org/invites", json={"email": "x@y.com", "role": "auditor"}).status_code == 400
    assert app.patch(f"/api/org/members/{owner['id']}", json={"role": "auditor"}).status_code == 400
    login(app, "sahip@firma-ornek.com")
    assert app.delete(f"/api/org/members/{owner['id']}").status_code == 400
    assert app.patch(f"/api/org/members/{sec['id']}", json={"role": "auditor"}).status_code == 200
    with pytest.raises(verify.VerifyError):
        verify.ensure_allowed(sec["id"], "firma-ornek.com")       # artık denetçi
    assert app.delete("/api/org").json()["org"] is None
    assert orgs.membership(sec["id"]) is None


def test_two_factor_step_is_csrf_protected(app):
    register(app, "csrf@example.com")
    secret, _ = enable_2fa(app)
    login(app, "csrf@example.com")
    res = app.post("/auth/2fa", json={"code": now_code(secret, 1)}, headers={"Origin": "https://kotu-site.example"})
    assert res.status_code == 403
