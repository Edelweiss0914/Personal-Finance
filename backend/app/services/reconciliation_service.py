from datetime import datetime, timezone
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.account import Account, AccountKind
from app.models.account_reconciliation import AccountReconciliation
from app.schemas.reconciliation import (
    ReconciliationCreate,
    ReconciliationRead,
    ReconciliationPreview,
    ReconciliationPreviewRequest,
)
from app.services.account_service import get_balance
from app.services.financial_lock_service import acquire_financial_lock

_SAFEINT_MIN = -9007199254740991
_SAFEINT_MAX = 9007199254740991


class NotFoundError(Exception):
    pass


class ConflictError(Exception):
    pass


class InvalidError(Exception):
    pass


def _check_safeint(value: int, name: str) -> None:
    if not (_SAFEINT_MIN <= value <= _SAFEINT_MAX):
        raise InvalidError("금액이 처리 가능한 정수 범위를 벗어났습니다.")


def _check_account_allowed(account: Account) -> None:
    if not account.active:
        raise InvalidError("보관 계좌는 재활성화 후 대조할 수 있습니다.")
    if account.kind not in (AccountKind.checking, AccountKind.savings, AccountKind.other):
        raise InvalidError("일반·저축·기타 계좌만 대조할 수 있습니다.")


async def _resolve_reverse_target(
    db: AsyncSession, reverses_id: int, account_id: int
) -> AccountReconciliation:
    target = await db.get(AccountReconciliation, reverses_id, populate_existing=True)
    if target is None or target.account_id != account_id:
        raise NotFoundError("대상 조정 이력을 찾을 수 없습니다.")
    if target.kind != "adjust":
        raise InvalidError("차액 조정 이력만 취소할 수 있습니다.")
    existing_reverse = await db.scalar(
        select(AccountReconciliation.id).where(
            AccountReconciliation.reverses_id == reverses_id
        )
    )
    if existing_reverse is not None:
        raise ConflictError("이미 취소한 조정입니다.")
    return target


async def preview_reconciliation(
    db: AsyncSession, account_id: int, data: ReconciliationPreviewRequest
) -> ReconciliationPreview:
    try:
        await acquire_financial_lock(db)

        account = await db.get(Account, account_id, populate_existing=True)
        if account is None:
            raise NotFoundError("계좌를 찾을 수 없습니다.")
        _check_account_allowed(account)

        current_balance = await get_balance(db, account_id)

        if data.kind == "check":
            delta = 0
            difference: int | None = data.observed_balance - current_balance
            balance_after = current_balance
        elif data.kind == "adjust":
            delta = data.observed_balance - current_balance
            if delta == 0:
                raise InvalidError("차이가 없습니다. 확인 기록으로 저장해주세요.")
            difference = delta
            balance_after = current_balance + delta
        else:  # reverse
            target = await _resolve_reverse_target(db, data.reverses_id, account_id)
            delta = -target.delta
            difference = None
            balance_after = current_balance + delta

        _check_safeint(current_balance, "current_balance")
        if difference is not None:
            _check_safeint(difference, "difference")
        _check_safeint(delta, "delta")
        _check_safeint(balance_after, "balance_after")

        return ReconciliationPreview(
            kind=data.kind,
            current_balance=current_balance,
            observed_balance=data.observed_balance,
            difference=difference,
            delta=delta,
            balance_after=balance_after,
            reverses_id=data.reverses_id,
        )
    except DBAPIError as exc:
        if getattr(getattr(exc, "orig", None), "sqlstate", None) in ("55P03", "40P01", "57014"):
            raise ConflictError("다른 작업이 진행 중입니다. 잠시 후 다시 비교해주세요.") from exc
        raise
    finally:
        await db.rollback()


async def create_reconciliation(
    db: AsyncSession, account_id: int, data: ReconciliationCreate
) -> ReconciliationRead:
    commit_started = False
    try:
        await acquire_financial_lock(db)

        existing = await db.scalar(
            select(AccountReconciliation).where(
                AccountReconciliation.account_id == account_id,
                AccountReconciliation.request_key == data.request_key,
            ).execution_options(populate_existing=True)
        )
        if existing is not None:
            canonical_match = (
                existing.kind == data.kind
                and existing.observed_balance == data.observed_balance
                and existing.reverses_id == data.reverses_id
                and existing.reason == data.reason
                and existing.book_balance_before == data.expected_balance
            )
            if not canonical_match:
                raise ConflictError("같은 요청키로 다른 내용을 저장할 수 없습니다.")
            response = ReconciliationRead.model_validate(existing)
            await db.rollback()
            return response

        account = await db.get(Account, account_id, populate_existing=True)
        if account is None:
            raise NotFoundError("계좌를 찾을 수 없습니다.")
        _check_account_allowed(account)

        current_balance = await get_balance(db, account_id)

        if data.expected_balance != current_balance:
            raise ConflictError("잔액이 변경됐습니다. 다시 비교한 뒤 확인해주세요.")

        if data.kind == "check":
            delta = 0
        elif data.kind == "adjust":
            delta = data.observed_balance - current_balance
            if delta == 0:
                raise InvalidError("차이가 없습니다. 확인 기록으로 저장해주세요.")
        else:  # reverse
            target = await _resolve_reverse_target(db, data.reverses_id, account_id)
            delta = -target.delta

        difference: int | None = (
            None if data.kind == "reverse" else data.observed_balance - current_balance
        )
        balance_after = current_balance + delta

        _check_safeint(current_balance, "current_balance")
        if difference is not None:
            _check_safeint(difference, "difference")
        _check_safeint(delta, "delta")
        _check_safeint(balance_after, "balance_after")

        rec = AccountReconciliation(
            account_id=account_id,
            kind=data.kind,
            observed_balance=data.observed_balance,
            book_balance_before=current_balance,
            delta=delta,
            reason=data.reason,
            request_key=data.request_key,
            reverses_id=data.reverses_id,
            created_at=datetime.now(timezone.utc),
        )
        db.add(rec)
        await db.flush()
        response = ReconciliationRead.model_validate(rec)
        commit_started = True
        await db.commit()
        return response
    except IntegrityError as exc:
        await db.rollback()
        orig = getattr(exc, "orig", None)
        sqlstate = getattr(orig, "sqlstate", None)
        if not commit_started and sqlstate == "23505":
            raise ConflictError("이미 처리된 요청과 충돌합니다. 저장 결과를 확인해주세요.") from exc
        raise
    except DBAPIError as exc:
        await db.rollback()
        orig = getattr(exc, "orig", None)
        sqlstate = getattr(orig, "sqlstate", None)
        if not commit_started and sqlstate in ("55P03", "40P01", "57014"):
            raise ConflictError("다른 작업이 진행 중입니다. 잠시 후 다시 비교해주세요.") from exc
        raise
    except BaseException:
        await db.rollback()
        raise
