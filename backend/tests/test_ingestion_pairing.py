"""출금·입금 알림 짝 감지(검토 후 확정)와 토스 중복 키 시험. 합성 데이터만 사용."""
from datetime import timedelta

import pytest
from httpx import AsyncClient

from app.services import ingestion_service, notification_parser

pytestmark = pytest.mark.asyncio
BASE = "/api/v1"


async def _acc(client, name, opening):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": "checking", "opening_balance": opening, "opening_date": "2026-12-01"})
    assert r.status_code == 201
    return r.json()["id"]


async def _send(client, key, acc, **kw):
    p = {"source": "kb_bank", "external_key": key, "merchant": "본인", "amount": 2_000, "account_id": acc}
    p.update(kw)
    r = await client.post(f"{BASE}/ingestion/notifications", json=p)
    assert r.status_code == 200
    return r.json()


async def _txs(client):
    return (await client.get(f"{BASE}/transactions")).json()


async def _bal(client):
    return {x["id"]: x["balance"] for x in (await client.get(f"{BASE}/accounts")).json()}


async def _state(client, event_id):
    evs = (await client.get(f"{BASE}/ingestion/notifications")).json()
    return next(e for e in evs if e["id"] == event_id)


def _confirm_body(a, b, amount=2_000):
    return {"from_account_id": a, "to_account_id": b, "amount": amount,
            "occurred_on": "2026-12-23", "mode": "create"}


async def _pair(client):
    a = await _acc(client, "합성KB", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    out = await _send(client, "P-out", a)
    assert out["status"] == "processed"  # 첫 알림은 우선 기록된다
    inc = await _send(client, "P-in", b, source="toss_bank", is_income=True)
    return a, b, out, inc


async def test_pair_turns_both_into_candidates_and_removes_auto_booking(client: AsyncClient):
    a, b, out, inc = await _pair(client)
    assert inc["status"] == "review" and inc["created_transaction_id"] is None
    out_now = await _state(client, out["id"])
    assert out_now["status"] == "review" and out_now["created_transaction_id"] is None
    for ev, other in ((out_now, inc), (inc, out_now)):
        parts = [p.strip() for p in ev["review_note"].split(";")]
        assert "internal_transfer_candidate" in parts
        assert f"paired_event={other['id']}" in parts
    assert await _txs(client) == []
    assert await _bal(client) == {a: 100_000, b: 20_000}


async def test_confirm_one_closes_both_with_single_transfer(client: AsyncClient):
    a, b, out, inc = await _pair(client)
    r = await client.post(f"{BASE}/ingestion/notifications/{out['id']}/confirm-transfer", json=_confirm_body(a, b))
    assert r.status_code == 200
    tx_id = r.json()["created_transaction_id"]
    assert (await _state(client, inc["id"]))["status"] == "processed"
    assert (await _state(client, inc["id"]))["created_transaction_id"] == tx_id
    txs = await _txs(client)
    assert len(txs) == 1 and len(txs[0]["ledger_entries"]) == 2
    assert await _bal(client) == {a: 98_000, b: 22_000}
    # 짝이 이미 닫혔으므로 두 번째를 다시 확정해도 추가 기록 없음
    r2 = await client.post(f"{BASE}/ingestion/notifications/{inc['id']}/confirm-transfer", json=_confirm_body(a, b))
    assert r2.status_code == 409 and len(await _txs(client)) == 1


async def test_pair_works_in_either_arrival_order(client: AsyncClient):
    a = await _acc(client, "합성KB", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    inc = await _send(client, "R-in", b, source="toss_bank", is_income=True)
    assert inc["status"] == "processed"
    out = await _send(client, "R-out", a)
    assert out["status"] == "review"
    assert (await _state(client, inc["id"]))["status"] == "review"
    assert await _txs(client) == []


@pytest.mark.parametrize("case", ["amount", "same_account", "same_direction", "card_source"])
async def test_no_pair_when_conditions_differ(client: AsyncClient, case):
    a = await _acc(client, "합성KB", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    first = await _send(client, "N-1", a)
    kw = {"source": "toss_bank", "is_income": True}
    acc = b
    if case == "amount":
        kw["amount"] = 3_000
    elif case == "same_account":
        acc = a
    elif case == "same_direction":
        kw["is_income"] = False
    elif case == "card_source":
        kw["source"] = "samsung_card"
    second = await _send(client, "N-2", acc, **kw)
    assert second["status"] == "processed"
    assert (await _state(client, first["id"]))["status"] == "processed"
    assert len(await _txs(client)) == 2


async def test_no_pair_outside_window(client: AsyncClient, monkeypatch):
    a = await _acc(client, "합성KB", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    first = await _send(client, "W-1", a)
    real = ingestion_service._now
    monkeypatch.setattr(ingestion_service, "_now", lambda: real() + timedelta(minutes=6))
    second = await _send(client, "W-2", b, source="toss_bank", is_income=True)
    assert second["status"] == "processed"
    assert (await _state(client, first["id"]))["status"] == "processed"


async def test_ambiguous_partner_is_not_paired(client: AsyncClient):
    a = await _acc(client, "합성KB", 100_000)
    c = await _acc(client, "합성KB2", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    await _send(client, "A-1", a)
    await _send(client, "A-2", c)
    inc = await _send(client, "A-3", b, source="toss_bank", is_income=True)
    assert inc["status"] == "processed"
    assert len(await _txs(client)) == 3


async def test_refund_linked_partner_is_left_alone(client: AsyncClient, monkeypatch):
    a = await _acc(client, "합성KB", 100_000)
    b = await _acc(client, "합성토스", 20_000)
    first = await _send(client, "L-1", a)

    async def blocked(db, tx_id, request_key=None):
        raise ingestion_service.transaction_service.RefundError(409, "linked")

    monkeypatch.setattr(ingestion_service.transaction_service, "delete_transaction", blocked)
    second = await _send(client, "L-2", b, source="toss_bank", is_income=True)
    assert second["status"] == "processed"
    assert (await _state(client, first["id"]))["status"] == "processed"
    assert len(await _txs(client)) == 2


# ── 토스 중복 키 ───────────────────────────────────────────

def test_toss_key_differs_across_minutes_but_not_within_a_minute(monkeypatch):
    args = ("2원 입금", "정성현 → 내 토스뱅크 통장", "viva.republica.toss")
    monkeypatch.setattr(notification_parser, "_minute_bucket", lambda: 100)
    k1 = notification_parser.parse_notification(*args).external_key
    k2 = notification_parser.parse_notification(*args).external_key
    monkeypatch.setattr(notification_parser, "_minute_bucket", lambda: 101)
    k3 = notification_parser.parse_notification(*args).external_key
    assert k1 == k2 and k1 != k3


def test_kb_key_unchanged_by_time(monkeypatch):
    args = ("출금 2원", "정*현님 12/23 16:25 941602-**-***554 정성현 스마트폰출금 2 잔액2,798,152", "")
    monkeypatch.setattr(notification_parser, "_minute_bucket", lambda: 100)
    k1 = notification_parser.parse_notification(*args).external_key
    monkeypatch.setattr(notification_parser, "_minute_bucket", lambda: 101)
    assert k1 == notification_parser.parse_notification(*args).external_key
