"""
v10.0: Havale / EFT ile ödeme.

Akış: müşteri plan seçer → "pending" durumlu, kendine özel referans kodlu bir sipariş oluşur ve IBAN gösterilir →
müşteri havale açıklamasına referans kodunu yazar → sahip / yönetici parayı hesapta görünce Yönetim → Ödemeler'den
ONAYLA der ve plan o an açılır (ya da REDDET). Plan, para görülmeden asla açılmaz.
"""

import secrets
from contextlib import closing

from core import config
from core.db_manager import get_db_connection

# Karışmayan harf ve rakamlar (0/O, 1/I yok): referans kodu telefonda okunurken / yazılırken hata olmasın
_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
MAX_OPEN_ORDERS = 3


class BankError(Exception):
    pass


def valid_iban(iban: str) -> bool:
    """ISO 13616 mod-97 kontrolü (TR: 26 karakter)."""
    iban = (iban or "").replace(" ", "").upper()
    if not (15 <= len(iban) <= 34 and iban[:2].isalpha() and iban[2:4].isdigit() and iban.isalnum()):
        return False
    if iban.startswith("TR") and len(iban) != 26:
        return False
    digits = "".join(str(int(c, 36)) for c in iban[4:] + iban[:4])
    return int(digits) % 97 == 1


def pretty_iban(iban: str) -> str:
    return " ".join(iban[i:i + 4] for i in range(0, len(iban), 4))


def iban_for(currency: str) -> str:
    """Para birimine uygun, geçerli IBAN; yoksa boş."""
    iban = config.BANK_IBAN_EUR if currency == "EUR" else config.BANK_IBAN
    return iban if valid_iban(iban) else ""


def enabled() -> bool:
    return bool(iban_for("TRY") or iban_for("EUR"))


def new_reference(user_id: int) -> str:
    return f"RC{user_id}-" + "".join(secrets.choice(_ALPHABET) for _ in range(5))


def open_order(user_id: int, plan_id: str, period: str):
    """Kullanıcının aynı plan ve dönem için hâlâ bekleyen havale siparişi (tekrar tıklayınca yenisi açılmasın)."""
    with closing(get_db_connection()) as conn:
        row = conn.execute(
            "SELECT * FROM payments WHERE user_id = ? AND plan = ? AND period = ? AND status = 'pending' "
            "AND provider = 'bank' ORDER BY id DESC LIMIT 1", (user_id, plan_id, period)).fetchone()
        count = conn.execute("SELECT COUNT(*) FROM payments WHERE user_id = ? AND status = 'pending' "
                             "AND provider = 'bank'", (user_id,)).fetchone()[0]
    return (dict(row) if row else None), count


def instructions(order: dict) -> dict:
    iban = iban_for(order["currency"])
    return {
        "mode": "bank", "reference": order["merchant_oid"], "amount": order["amount"], "currency": order["currency"],
        "iban": pretty_iban(iban), "account_name": config.BANK_ACCOUNT_NAME or config.COMPANY_TITLE,
        "bank_name": config.BANK_NAME, "plan": order["plan"], "period": order["period"],
    }
