"""Link existing normal expenses to a budget period's allocations (retroactive recovery).

One shared rule for: a new/rollover period, a newly added allocation and the explicit recovery
API. Only the usage row is written; the ledger, accounts and close snapshots are never touched.
A period with a real close record (snapshot, carry-out, confirmed rollover) is not rewritten:
recovery for it goes through the existing D027 correction path (record_usage, no commit), inside
the SAME single transaction as the rest of the request.
"""
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from sqlalchemy.ext.asyncio import AsyncSession
from app.models.budget import (
    BudgetPeriod, BudgetAllocation, BudgetMovement, BudgetMovementKind, BudgetCloseSnapshot,
    BudgetCorrectionOperation,
)
from app.models.transaction import Transaction, TransactionKind, TransactionStatus
from app.services import budget_service as bs
from app.services import budget_correction_service as corr
from app.services import transaction_service as ts
from app.services.financial_lock_service import acquire_financial_lock

PAGE = 1000
LINK_MARKER = "recovery_link"       # per-item receipt row of a non-closed recovery (existing operation table)


async def has_close_evidence(db: AsyncSession, period: BudgetPeriod) -> bool:
    if (await db.execute(select(BudgetCloseSnapshot.id).where(BudgetCloseSnapshot.period_id == period.id).limit(1))).first():
        return True
    if await bs._is_confirmed_source(db, period.id):      # this period itself was closed into a next one
        return True
    return (await db.execute(
        select(BudgetMovement.id).join(BudgetAllocation, BudgetAllocation.id == BudgetMovement.allocation_id).where(
            BudgetAllocation.period_id == period.id, BudgetMovement.kind == BudgetMovementKind.carry_out).limit(1)
    )).first() is not None


async def period_block_reason(db: AsyncSession, period: BudgetPeriod) -> str | None:
    """Whole-period reason why nothing can be linked now (None = ok)."""
    if period.start_date > bs.date.today():
        return "아직 시작 전인 기간이라 연결하지 않습니다. 시작일 이후에 다시 확인하세요."
    others = (await db.execute(select(BudgetPeriod).where(BudgetPeriod.id != period.id))).scalars().all()
    if any(bs._overlaps(period.start_date, period.end_date, o) for o in others):
        return "다른 예산 기간과 겹쳐 있어 어느 기간에 넣을지 정할 수 없습니다. 기간을 먼저 정리하세요."
    return None


def _bundle_problem(orig: Transaction, rows: list[Transaction]) -> str | None:
    """Same checks the refund API makes before it writes: why this original+refund bundle cannot be trusted."""
    if orig.kind != TransactionKind.expense:
        return "지출이 아닌 거래의 환불은 예산 사용액으로 복구하지 않습니다."
    if orig.status == TransactionStatus.cancelled and not rows:
        return "원거래와 연결되지 않은 옛 취소 내역이라 자동으로 처리하거나 정정하지 않습니다."
    if not ts._ledger_matches(orig):
        return "원거래의 계좌 기록이 금액과 일치하지 않아 환불 묶음을 확인할 수 없습니다."
    total = sum(r.amount for r in rows)
    if orig.status == TransactionStatus.normal and rows:
        return "거래 상태와 연결된 환불 내역이 일치하지 않아 환불 묶음을 확인할 수 없습니다."
    if orig.status == TransactionStatus.partial_refund and not (rows and 0 < total < orig.amount):
        return "거래 상태와 연결된 환불 내역이 일치하지 않아 환불 묶음을 확인할 수 없습니다."
    if orig.status == TransactionStatus.cancelled and total != orig.amount:
        return "거래 상태와 연결된 환불 내역이 일치하지 않아 환불 묶음을 확인할 수 없습니다."
    for r in rows:
        if (r.kind != TransactionKind.expense or r.category_id != orig.category_id
                or r.occurred_on < orig.occurred_on or not ts._refund_row_matches(orig, r)):
            return "연결된 환불 내역의 금액·날짜·분류·계좌 기록이 원거래와 일치하지 않습니다."
    return None


async def _load_with_ledger(db: AsyncSession, ids: list[int]) -> list[Transaction]:
    out: list[Transaction] = []
    for i in range(0, len(ids), 500):
        out.extend((await db.execute(select(Transaction).where(Transaction.id.in_(ids[i:i + 500]))
                                     .options(selectinload(Transaction.ledger_entries)))).scalars().all())
    return out


async def _scan(db: AsyncSession, period: BudgetPeriod, only_ids: list[int] | None = None,
                limit: int = 100, offset: int = 0, evidence: bool | None = None):
    """Expense originals AND linked refund rows whose OWN date is in the period.

    An original is counted on its date (positive); a verified refund is a negative usage on the refund
    date's period, never a cut of the original's period. A bundle that cannot be verified is held
    with the reason; nothing is ever written here."""
    allocs = (await db.execute(select(BudgetAllocation).where(BudgetAllocation.period_id == period.id))).scalars().all()
    by_cat: dict[int, list[BudgetAllocation]] = {}
    for a in allocs:
        by_cat.setdefault(a.category_id, []).append(a)
    if not by_cat:
        return [], None
    if evidence is None:
        evidence = await has_close_evidence(db, period)
    q = select(Transaction).where(
        Transaction.kind == TransactionKind.expense,
        Transaction.occurred_on >= period.start_date, Transaction.occurred_on <= period.end_date,
        Transaction.category_id.in_(list(by_cat)),
    ).options(selectinload(Transaction.ledger_entries)).order_by(Transaction.occurred_on, Transaction.id)
    if only_ids is not None:
        q = q.where(Transaction.id.in_(only_ids))
    else:
        q = q.limit(limit + 1).offset(offset)
    txs = list((await db.execute(q)).scalars().all())
    nxt = None
    if only_ids is None and len(txs) > limit:
        txs, nxt = txs[:limit], offset + limit
    originals: dict[int, Transaction] = {t.id: t for t in txs if t.original_id is None}
    missing = sorted({t.original_id for t in txs if t.original_id is not None} - set(originals))
    for o in await _load_with_ledger(db, missing):
        originals[o.id] = o
    refund_rows: dict[int, list[Transaction]] = {}
    if originals:
        ids = sorted(originals)
        for i in range(0, len(ids), 500):
            for r in (await db.execute(select(Transaction).where(Transaction.original_id.in_(ids[i:i + 500]))
                                       .options(selectinload(Transaction.ledger_entries)))).scalars():
                refund_rows.setdefault(r.original_id, []).append(r)
    usage: dict[int, list[BudgetMovement]] = {}
    usage_ids = sorted({t.id for t in txs} | set(originals) | {r.id for rs in refund_rows.values() for r in rs})
    for i in range(0, len(usage_ids), 500):
        for m in (await db.execute(select(BudgetMovement).where(
                BudgetMovement.kind == BudgetMovementKind.usage,
                BudgetMovement.transaction_id.in_(usage_ids[i:i + 500])))).scalars():
            usage.setdefault(m.transaction_id, []).append(m)

    def in_period(d):
        return period.start_date <= d <= period.end_date

    def same_period_refunds(o: Transaction) -> int:
        return sum(r.amount for r in refund_rows.get(o.id, []) if in_period(r.occurred_on))

    items = []
    for t in txs:
        cands = by_cat[t.category_id]
        is_refund = t.original_id is not None
        item = {"transaction_id": t.id, "occurred_on": t.occurred_on, "amount": t.amount,
                "category_id": t.category_id, "merchant": t.merchant, "allocation_id": None,
                "state": "held", "reason": None, "kind": "refund" if is_refund else "expense",
                "original_id": t.original_id, "requires_transaction_id": None}
        items.append(item)
        moves = usage.get(t.id, [])
        if len(cands) > 1:
            item["reason"] = "같은 분류의 배정이 여러 개라 어느 배정인지 정할 수 없습니다."
            continue
        alloc = cands[0]
        if is_refund:
            orig = originals.get(t.original_id)
            problem = "원거래를 찾을 수 없어 환불 묶음을 확인할 수 없습니다." if orig is None else \
                _bundle_problem(orig, refund_rows.get(orig.id, []))
            if problem:
                item["reason"] = problem
                continue
            if len(moves) > 1:
                item["reason"] = "이미 환불 사용 기록이 중복되어 있어 자동으로 바꾸지 않습니다."
            elif len(moves) == 1:
                if moves[0].allocation_id == alloc.id and moves[0].amount == -t.amount:
                    item.update(state="linked", allocation_id=alloc.id)
                else:
                    item["reason"] = "다른 배정이나 다른 금액으로 이미 연결되어 있어 바꾸지 않습니다."
            elif evidence:
                item["reason"] = "마감된 기간에 속한 환불이라 자동으로 반영하지 않습니다."
            elif in_period(orig.occurred_on):
                om = usage.get(orig.id, [])
                sp = same_period_refunds(orig)
                if len(om) > 1:
                    item["reason"] = "원거래의 사용 기록이 중복되어 있어 환불을 반영하지 않습니다."
                elif len(om) == 1:
                    if om[0].allocation_id == alloc.id and om[0].amount == orig.amount:
                        item.update(state="linkable", allocation_id=alloc.id)
                    elif om[0].allocation_id == alloc.id and sp and om[0].amount == orig.amount - sp:
                        item["reason"] = "원거래 사용액이 이미 환불만큼 줄어 있어(옛 방식) 환불을 다시 빼지 않습니다."
                    else:
                        item["reason"] = "원거래의 사용 기록이 다른 배정이나 다른 금액이라 환불을 반영하지 않습니다."
                else:
                    item.update(state="linkable", allocation_id=alloc.id, requires_transaction_id=orig.id)
                    # the whole bundle: the original AND every same-period refund still unlinked
                    item["requires_items"] = [{"transaction_id": orig.id, "amount": orig.amount}] + [
                        {"transaction_id": r.id, "amount": r.amount} for r in refund_rows.get(orig.id, [])
                        if in_period(r.occurred_on) and r.id != t.id and not usage.get(r.id)]
            else:
                item.update(state="linkable", allocation_id=alloc.id)     # 교차 기간: 환불일 쪽 음수 사용만
            continue
        rows = refund_rows.get(t.id, [])
        problem = _bundle_problem(t, rows)
        sp = same_period_refunds(t)
        if problem:
            item["reason"] = problem
        elif len(moves) > 1:
            item["reason"] = "이미 사용 기록이 중복되어 있어 자동으로 바꾸지 않습니다."
        elif len(moves) == 1:
            if moves[0].allocation_id != alloc.id:
                item["reason"] = "다른 배정이나 다른 금액으로 이미 연결되어 있어 바꾸지 않습니다."
            elif moves[0].amount == t.amount or (sp and moves[0].amount == t.amount - sp):
                item.update(state="linked", allocation_id=alloc.id)
            else:
                item["reason"] = "다른 배정이나 다른 금액으로 이미 연결되어 있어 바꾸지 않습니다."
        else:
            # Same-period refund rows decide whether the original may be linked alone: linking only the
            # gross expense would show 12,000 instead of the net 7,000.
            need: list[int] = []
            bad = False
            for r in rows:
                if not in_period(r.occurred_on):
                    continue
                rm = usage.get(r.id, [])
                if not rm:
                    need.append(r.id)
                elif not (len(rm) == 1 and rm[0].allocation_id == alloc.id and rm[0].amount == -r.amount):
                    bad = True
            if bad:
                item["reason"] = "같은 기간 환불의 사용 기록이 맞지 않아 원지출만 따로 반영하지 않습니다."
            elif need and evidence:
                item["reason"] = "마감된 기간의 환불 묶음이라 원지출만 따로 반영하지 않습니다."
            else:
                # evidence + refund already exactly linked = only the original is missing: D027 path.
                item.update(state="linkable", allocation_id=alloc.id)
                item["requires_with_ids"] = need
                if need:
                    item["requires_items"] = [{"transaction_id": r.id, "amount": r.amount}
                                              for r in rows if r.id in need]
    return items, nxt


def _movement_amount(item: dict) -> int:
    return -item["amount"] if item.get("kind") == "refund" else item["amount"]


async def list_recovery(db: AsyncSession, period_id: int, limit: int = 100, offset: int = 0) -> dict:
    """Read-only: nothing is written."""
    period = await bs._load_period(db, period_id, refresh=False)
    evidence = await has_close_evidence(db, period)
    note = await period_block_reason(db, period)
    items, nxt = await _scan(db, period, None, limit, offset)
    if note:
        for i in items:
            if i["state"] == "linkable":
                i.update(state="held", reason=note)
    return {"period_id": period_id, "period_note": note, "has_close_evidence": evidence,
            "limit": limit, "offset": offset, "next_offset": nxt, "items": items}


async def link_new_allocations(db: AsyncSession, period: BudgetPeriod) -> int:
    """Inside the creating transaction (no commit): link eligible existing expenses of a
    just-created period/allocations. Skips a period that has a real close record, started-later
    or overlapping periods. No correction event: nothing closed is being rewritten.

    The WHOLE period is walked page by page (no silent cut-off). The candidate set is not
    changed by the usage rows added here, so offset paging is stable inside this transaction."""
    if await has_close_evidence(db, period) or await period_block_reason(db, period):
        return 0
    n = 0
    offset: int | None = 0
    while offset is not None:
        items, offset = await _scan(db, period, None, PAGE, offset)
        for i in items:
            if i["state"] == "linkable":
                db.add(BudgetMovement(allocation_id=i["allocation_id"], transaction_id=i["transaction_id"],
                                      kind=BudgetMovementKind.usage, amount=_movement_amount(i)))
                n += 1
    if n:
        await db.flush()
    return n


async def _replayed(db: AsyncSession, period_id: int, key: str, picks: list[tuple[int, int]]) -> dict:
    """Same key + same input: the first receipt (nothing is applied again)."""
    # Exact per-item keys only (no prefix LIKE: another request's "key:..." or sub-receipts never mix in).
    by_key = {f"{key}:{t}": t for t, _ in picks}
    ops = (await db.execute(select(BudgetCorrectionOperation).where(
        BudgetCorrectionOperation.request_key.in_(list(by_key))).order_by(BudgetCorrectionOperation.id))).scalars().all()
    linked = [by_key[o.request_key] for o in ops]
    corrections = [await corr.op_dict(db, o, replayed=True) for o in ops if o.operation != LINK_MARKER]
    already = [t for t, _ in picks if t not in set(linked)]
    return {"period_id": period_id, "linked": linked, "already_linked": already,
            "corrections": corrections, "replayed": True}


async def recover(db: AsyncSession, period_id: int, picks: list[tuple[int, int]], request_key: str | None) -> dict:
    """Explicit recovery of user-confirmed transactions; the server re-validates everything.

    ONE transaction for the whole request: the shared lock is taken before the first read, every
    usage row (and, for a really closed period, the D027 correction events) is flushed and
    committed once. Any failure rolls back everything of the request."""
    try:
        return await _recover(db, period_id, picks, request_key)
    except BaseException:
        await db.rollback()
        raise


async def _recover(db: AsyncSession, period_id: int, picks: list[tuple[int, int]], request_key: str | None) -> dict:
    await acquire_financial_lock(db)
    period = await bs._load_period(db, period_id)
    ids = [t for t, _ in picks]
    if len(set(ids)) != len(ids):
        raise bs.BudgetConflict("같은 거래가 두 번 선택되었습니다.")
    fp = corr.fingerprint(op="recovery", period=period_id, picks=sorted(picks)) if request_key else ""
    if await corr.find_replay(db, request_key, "recovery", fp) is not None:
        return await _replayed(db, period_id, request_key, picks)
    items, _ = await _scan(db, period, ids)
    found = {i["transaction_id"]: i for i in items}
    stale = [t for t, amt in picks if t not in found or found[t]["amount"] != amt]
    if stale:
        raise bs.BudgetConflict("선택한 거래가 바뀌었거나 이 기간의 후보가 아닙니다. 목록을 새로 확인하세요.")
    evidence = await has_close_evidence(db, period)
    block = await period_block_reason(db, period)
    if block:
        raise bs.BudgetConflict(block)
    held = [i for i in found.values() if i["state"] == "held"]
    if held:
        raise bs.BudgetConflict(f"거래 #{held[0]['transaction_id']}: {held[0]['reason']}")
    todo = [i for i in found.values() if i["state"] == "linkable"]
    todo_ids = {i["transaction_id"] for i in todo}
    for i in todo:
        need = i.get("requires_transaction_id")
        if need is not None and need not in todo_ids:
            raise bs.BudgetConflict(f"환불 #{i['transaction_id']}은(는) 원지출 #{need}이(가) 아직 예산에 반영되지 않아 함께 선택해야 합니다.")
        for rid in i.get("requires_with_ids") or []:
            if rid not in todo_ids:
                raise bs.BudgetConflict(
                    f"지출 #{i['transaction_id']}의 같은 기간 환불 #{rid}이(가) 아직 예산에 반영되지 않았습니다. "
                    "순사용액이 되도록 환불도 함께 선택해야 합니다. 아무것도 저장하지 않았습니다.")
    todo.sort(key=lambda i: (i["kind"] == "refund", i["occurred_on"], i["transaction_id"]))   # 원지출 먼저
    already = [i["transaction_id"] for i in found.values() if i["state"] == "linked"]
    corrections: list[dict] = []
    for i in todo:
        if not evidence:
            db.add(BudgetMovement(allocation_id=i["allocation_id"], transaction_id=i["transaction_id"],
                                  kind=BudgetMovementKind.usage, amount=_movement_amount(i)))
            if request_key:      # per-item marker so a replay can tell newly linked from already linked
                db.add(BudgetCorrectionOperation(
                    request_key=f"{request_key}:{i['transaction_id']}", operation=LINK_MARKER,
                    transaction_id=i["transaction_id"], fingerprint=fp, created_at=bs._now()))
            continue
        if i["kind"] == "refund":       # never linkable under close evidence (held in the scan)
            raise bs.BudgetConflict("마감된 기간의 환불은 자동으로 반영하지 않습니다.")
        # Really closed period: snapshot / carry-out stay untouched; only the D027 current-period
        # correction is added, inside this same transaction (no commit between transactions).
        mv = await bs.record_usage(db, i["allocation_id"], i["transaction_id"], i["amount"],
                                   period_id=period_id, commit=False, allow_partial_refund=True,
                                   request_key=f"{request_key}:{i['transaction_id']}" if request_key else None)
        if getattr(mv, "budget_correction", None):
            corrections.append(mv.budget_correction)
    if request_key:
        await corr.finish(db, {}, "recovery", None, request_key, fp)
    await db.commit()
    return {"period_id": period_id, "linked": [i["transaction_id"] for i in todo],
            "already_linked": already, "corrections": corrections, "replayed": False}
