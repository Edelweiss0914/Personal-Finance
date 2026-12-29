from datetime import date, datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from app.models.subscription import Subscription, PaymentPlan
from app.models.transaction import Transaction, TransactionKind, TransactionStatus
from app.schemas.subscription import (
    SubscriptionCreate, SubscriptionUpdate, PaymentPlanCreate, PaymentPlanUpdate, PaymentPlanLink,
)
from app.services import transaction_service


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_subscription(db: AsyncSession, data: SubscriptionCreate) -> Subscription:
    sub = Subscription(
        name=data.name,
        expected_amount=data.expected_amount,
        recurrence=data.recurrence,
        next_due=data.next_due,
        payment_day=data.payment_day,
        account_id=data.account_id,
        note=data.note,
        active=True,
        created_at=_now(),
    )
    db.add(sub)
    await db.commit()
    await db.refresh(sub)
    return sub


async def list_subscriptions(db: AsyncSession) -> list[Subscription]:
    result = await db.execute(select(Subscription).where(Subscription.active == True))
    return list(result.scalars().all())


async def get_subscription(db: AsyncSession, sub_id: int) -> Subscription | None:
    return await db.get(Subscription, sub_id)


async def update_subscription(db: AsyncSession, sub: Subscription, data: SubscriptionUpdate) -> Subscription:
    await assert_not_plan_linked(db, data.linked_transaction_id)
    update = data.model_dump(exclude_none=True)
    if "next_due" in data.model_fields_set:
        update["next_due"] = data.next_due
    for field, value in update.items():
        setattr(sub, field, value)
    await db.commit()
    await db.refresh(sub)
    return sub


async def link_transaction(db: AsyncSession, sub_id: int, transaction_id: int) -> Subscription:
    """Link an actual transaction to a subscription (clears the pending reservation)."""
    sub = await db.get(Subscription, sub_id)
    await assert_not_plan_linked(db, transaction_id)
    sub.linked_transaction_id = transaction_id
    await db.commit()
    await db.refresh(sub)
    return sub


# ── M4 회차별 납부 예정 (표시 전용: 거래·원장·예산·의무를 만들거나 바꾸지 않는다) ──────────────

class PlanError(Exception):
    """납부 예정 요청 거절. 아무것도 저장하지 않았다. detail은 문자열 또는 dict."""

    def __init__(self, status_code: int, detail):
        super().__init__(str(detail))
        self.status_code = status_code
        self.detail = detail


def _today() -> date:
    from app.core.business_date import korea_today
    return korea_today()


async def assert_not_plan_linked(db: AsyncSession, transaction_id: int | None) -> None:
    """기존 구독 링크 경로에서 납부 예정에 이미 연결된 거래의 재사용을 막는다."""
    if transaction_id is None:
        return
    used = (await db.execute(
        select(PaymentPlan.id).where(PaymentPlan.transaction_id == transaction_id)
    )).first()
    if used is not None:
        raise PlanError(409, "이미 납부 예정에 연결된 거래입니다. 예정의 연결을 먼저 해제하세요.")


def _state(plan: PaymentPlan, as_of: date, refund_check: bool) -> str:
    if plan.transaction_id is not None:
        return "refund_check" if refund_check else "linked"
    if plan.due_date is None:
        return "undated"
    if plan.due_date < as_of:
        return "overdue"
    return "today" if plan.due_date == as_of else "upcoming"


async def _read_items(db: AsyncSession, plans: list[PaymentPlan], as_of: date) -> list[dict]:
    tx_ids = [p.transaction_id for p in plans if p.transaction_id is not None]
    txs: dict[int, Transaction] = {}
    sums: dict[int, tuple[int, int]] = {}
    if tx_ids:
        rows = (await db.execute(select(Transaction).where(Transaction.id.in_(tx_ids)))).scalars().all()
        txs = {t.id: t for t in rows}
        sums = await transaction_service._refund_sums(db, tx_ids)
    out = []
    for p in plans:
        tx = txs.get(p.transaction_id) if p.transaction_id is not None else None
        refunded, count = sums.get(p.transaction_id, (0, 0)) if tx else (0, 0)
        check = tx is not None and (tx.status != TransactionStatus.normal or count > 0)
        out.append({
            "id": p.id, "name": p.name, "expected_amount": p.expected_amount, "due_date": p.due_date,
            "subscription_id": p.subscription_id, "transaction_id": p.transaction_id,
            "state": _state(p, as_of, check), "refund_check_needed": check,
            "transaction_date": tx.occurred_on if tx else None,
            "transaction_amount": tx.amount if tx else None,
            "transaction_merchant": tx.merchant if tx else None,
            "transaction_refunded_amount": refunded if tx else None,
            "created_at": p.created_at,
        })
    return out


async def _one(db: AsyncSession, plan: PaymentPlan) -> dict:
    return (await _read_items(db, [plan], _today()))[0]


async def list_plans(db: AsyncSession) -> dict:
    plans = list((await db.execute(
        select(PaymentPlan).order_by(PaymentPlan.due_date.is_(None), PaymentPlan.due_date, PaymentPlan.id)
    )).scalars().all())
    as_of = _today()
    return {"as_of": as_of, "items": await _read_items(db, plans, as_of)}


async def _get_plan(db: AsyncSession, plan_id: int) -> PaymentPlan:
    plan = await db.get(PaymentPlan, plan_id)
    if plan is None:
        raise PlanError(404, "납부 예정을 찾을 수 없습니다.")
    return plan


async def _assert_no_same_cycle(db: AsyncSession, subscription_id: int | None, due: date | None, exclude_id: int | None) -> None:
    if subscription_id is None or due is None:
        return
    q = select(PaymentPlan.id).where(PaymentPlan.subscription_id == subscription_id, PaymentPlan.due_date == due)
    if exclude_id is not None:
        q = q.where(PaymentPlan.id != exclude_id)
    if (await db.execute(q)).first() is not None:
        raise PlanError(409, "같은 구독의 같은 날짜 예정이 이미 있습니다.")


async def create_plan(db: AsyncSession, data: PaymentPlanCreate) -> dict:
    if data.subscription_id is not None and await db.get(Subscription, data.subscription_id) is None:
        raise PlanError(404, "구독을 찾을 수 없습니다.")
    await _assert_no_same_cycle(db, data.subscription_id, data.due_date, None)
    plan = PaymentPlan(
        name=data.name, expected_amount=data.expected_amount, due_date=data.due_date,
        subscription_id=data.subscription_id, transaction_id=None, created_at=_now(),
    )
    db.add(plan)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise PlanError(409, "같은 구독의 같은 날짜 예정이 이미 있습니다.")
    await db.refresh(plan)
    return await _one(db, plan)


async def update_plan(db: AsyncSession, plan_id: int, data: PaymentPlanUpdate) -> dict:
    plan = await _get_plan(db, plan_id)
    sent = data.model_fields_set
    if "name" in sent and data.name is not None:
        plan.name = data.name
    if "expected_amount" in sent and data.expected_amount is not None:
        plan.expected_amount = data.expected_amount
    if "due_date" in sent:
        await _assert_no_same_cycle(db, plan.subscription_id, data.due_date, plan.id)
        plan.due_date = data.due_date
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise PlanError(409, "같은 구독의 같은 날짜 예정이 이미 있습니다.")
    await db.refresh(plan)
    return await _one(db, plan)


async def delete_plan(db: AsyncSession, plan_id: int) -> None:
    plan = await _get_plan(db, plan_id)
    if plan.transaction_id is not None:
        raise PlanError(409, "거래가 연결된 예정은 삭제할 수 없습니다. 연결을 먼저 해제하세요.")
    await db.delete(plan)
    await db.commit()


async def link_plan(db: AsyncSession, plan_id: int, data: PaymentPlanLink) -> dict:
    plan = await _get_plan(db, plan_id)
    tx = await db.get(Transaction, data.transaction_id)
    if tx is None:
        raise PlanError(404, "거래를 찾을 수 없습니다.")
    if plan.transaction_id == tx.id:
        return await _one(db, plan)  # 같은 연결의 재요청은 그대로 성공
    if plan.transaction_id is not None:
        raise PlanError(409, "이미 다른 거래가 연결되어 있습니다. 연결을 먼저 해제하세요.")
    if tx.kind != TransactionKind.expense or tx.original_id is not None:
        raise PlanError(409, "지출(카드 승인 포함) 원거래만 연결할 수 있습니다. 카드대금 납부·이체·수입·환불 행은 제외됩니다.")
    if tx.status == TransactionStatus.cancelled:
        raise PlanError(409, "전액 취소·환불된 거래는 연결할 수 없습니다.")
    if (await db.execute(select(PaymentPlan.id).where(PaymentPlan.transaction_id == tx.id))).first() is not None:
        raise PlanError(409, "이미 다른 납부 예정에 연결된 거래입니다.")
    if (await db.execute(select(Subscription.id).where(Subscription.linked_transaction_id == tx.id))).first() is not None:
        raise PlanError(409, "기존 구독 링크로 이미 사용 중인 거래입니다.")
    mismatch = tx.amount != plan.expected_amount or (plan.due_date is not None and tx.occurred_on != plan.due_date)
    if mismatch and not data.confirm_mismatch:
        raise PlanError(409, {
            "code": "mismatch", "message": "예정과 실제 거래의 금액 또는 날짜가 다릅니다. 확인 후 다시 연결하세요.",
            "expected_amount": plan.expected_amount, "transaction_amount": tx.amount,
            "due_date": plan.due_date.isoformat() if plan.due_date else None,
            "occurred_on": tx.occurred_on.isoformat(),
        })
    plan.transaction_id = tx.id
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise PlanError(409, "이미 다른 납부 예정에 연결된 거래입니다.")
    await db.refresh(plan)
    return await _one(db, plan)


async def unlink_plan(db: AsyncSession, plan_id: int) -> dict:
    """연결만 해제한다. 거래 자체는 그대로 둔다."""
    plan = await _get_plan(db, plan_id)
    plan.transaction_id = None
    await db.commit()
    await db.refresh(plan)
    return await _one(db, plan)
