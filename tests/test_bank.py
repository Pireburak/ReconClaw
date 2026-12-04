"""v10.0: havale / EFT ile ödeme. Plan yalnızca sahip / yönetici ödemeyi onaylayınca açılır."""
import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from core import auth, bank, config, plans  # noqa: E402

IBAN = "TR330006100519786457841326"   # mod-97 geçerli örnek IBAN
ORDER = {"plan": "pro", "period": "monthly", "accept_terms": True}


@pytest.fixture
def app(tmp_path, monkeypatch):
    from core import db_manager

    monkeypatch.setattr(db_manager, "DB_PATH", str(tmp_path / "bank.db"))
    monkeypatch.setattr(config, "REQUIRE_EMAIL_VERIFICATION", False)
    monkeypatch.setattr(config, "BANK_IBAN", IBAN)
    monkeypatch.setattr(config, "BANK_IBAN_EUR", "")
    monkeypatch.setattr(config, "BANK_ACCOUNT_NAME", "Ad Soyad")
    for key in ("PAYTR_MERCHANT_ID", "PAYTR_MERCHANT_KEY", "PAYTR_MERCHANT_SALT"):
        monkeypatch.setattr(config, key, "")
    import main

    with TestClient(main.app) as c:
        c.post("/auth/register", json={"email": "sahip@example.com", "password": "parola123"})
        auth.set_role("sahip@example.com", "owner")
        c.post("/auth/logout")
        c.post("/auth/register", json={"email": "musteri@example.com", "password": "parola123"})
        yield c


def login(c, email):
    c.post("/auth/logout")
    assert c.post("/auth/login", json={"email": email, "password": "parola123"}).status_code == 200


def test_iban_checksum():
    assert bank.valid_iban(IBAN) and bank.valid_iban("TR33 0006 1005 1978 6457 8413 26")
    assert not bank.valid_iban("TR330006100519786457841327")      # tek hane hatası
    assert not bank.valid_iban("TR3300061005197864578413")        # TR IBAN 26 karakter olmalı
    assert bank.pretty_iban(IBAN).startswith("TR33 0006 ")


def test_checkout_shows_instructions_without_activating_plan(app):
    assert app.get("/api/plans").json()["payment_mode"] == "bank"
    assert app.post("/api/billing/checkout", json={**ORDER, "accept_terms": False}).status_code == 400
    r = app.post("/api/billing/checkout", json=ORDER).json()
    assert r["mode"] == "bank" and r["iban"].replace(" ", "") == IBAN and r["account_name"] == "Ad Soyad"
    assert r["reference"].startswith("RC2-") and r["amount"] > 0
    assert plans.effective_plan(auth_user(2)).id == "free"          # para görülmeden plan açılmaz
    # Tekrar tıklamak yeni sipariş açmaz, aynı referans döner
    assert app.post("/api/billing/checkout", json=ORDER).json()["reference"] == r["reference"]
    history = app.get("/api/billing").json()["payments"]
    assert len(history) == 1 and history[0]["provider"] == "bank" and history[0]["status"] == "pending"


def auth_user(user_id):
    from contextlib import closing

    from core.db_manager import get_db_connection
    with closing(get_db_connection()) as conn:
        return conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()


def test_open_orders_are_capped(app):
    for plan, period in (("pro", "monthly"), ("pro", "yearly"), ("ultra", "monthly")):
        assert app.post("/api/billing/checkout", json={**ORDER, "plan": plan, "period": period}).status_code == 200
    assert app.post("/api/billing/checkout", json={**ORDER, "plan": "ultra", "period": "yearly"}).status_code == 429


def test_foreign_visitor_without_eur_iban_is_refused(app, monkeypatch):
    import main
    from core import pricing

    async def abroad(request):
        return pricing.region_of("DE")

    monkeypatch.setattr(main, "visitor_region", abroad)
    assert app.post("/api/billing/checkout", json=ORDER).status_code == 503


def test_owner_confirms_and_plan_opens(app):
    ref = app.post("/api/billing/checkout", json=ORDER).json()["reference"]
    pay_id = app.get("/api/billing").json()["payments"][0]["id"]
    # müşteri kendi siparişini onaylayamaz
    assert app.post(f"/api/admin/payments/{pay_id}/confirm", json={"note": ""}).status_code == 404
    login(app, "sahip@example.com")
    listed = app.get("/api/admin/payments").json()
    assert listed[0]["merchant_oid"] == ref and listed[0]["provider"] == "bank"
    assert app.post(f"/api/admin/payments/{pay_id}/confirm", json={"note": "Ziraat 12:40"}).status_code == 200
    assert plans.effective_plan(auth_user(2)).id == "pro"
    # ikinci kez işlenemez
    assert app.post(f"/api/admin/payments/{pay_id}/confirm", json={"note": ""}).status_code == 400
    assert app.post(f"/api/admin/payments/{pay_id}/reject", json={"note": ""}).status_code == 400


def test_reject_leaves_plan_free_and_moderator_cannot_confirm(app):
    app.post("/api/billing/checkout", json=ORDER)
    pay_id = app.get("/api/billing").json()["payments"][0]["id"]
    app.post("/auth/logout")
    app.post("/auth/register", json={"email": "moderator@example.com", "password": "parola123"})
    auth.set_role("moderator@example.com", "moderator")
    assert app.post(f"/api/admin/payments/{pay_id}/confirm", json={"note": ""}).status_code == 404
    login(app, "sahip@example.com")
    assert app.post(f"/api/admin/payments/{pay_id}/reject", json={"note": "Ödeme gelmedi"}).status_code == 200
    assert plans.effective_plan(auth_user(2)).id == "free"
    assert app.get("/api/admin/payments").json()[0]["status"] == "failed"
