from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.card import Card, CardStatement, CardStatementItem, StatementStatus
from app.schemas.card import CardCreate, CardStatementCreate, StatementPaymentCreate


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_card(db: AsyncSession, data: CardCreate) -> Card:
    card = Card(
        name=data.name,
        liability_account_id=data.liability_account_id,
        settlement_account_id=data.settlement_account_id,
        payment_day=data.payment_day,
        active=True,
        created_at=_now(),
    )
    db.add(card)
    await db.commit()
    await db.refresh(card)
    return card


async def list_cards(db: AsyncSession) -> list[Card]:
    result = await db.execute(select(Card).where(Card.active == True))
    return list(result.scalars().all())


async def create_statement(db: AsyncSession, data: CardStatementCreate) -> CardStatement:
    stmt = CardStatement(
        card_id=data.card_id,
        cycle_start=data.cycle_start,
        cycle_end=data.cycle_end,
        due_date=data.due_date,
        billed_amount=data.billed_amount,
        paid_amount=0,
        status=StatementStatus.billed if data.billed_amount > 0 else StatementStatus.pending,
        created_at=_now(),
    )
    db.add(stmt)
    await db.commit()
    return await _load_statement(db, stmt.id)


async def _load_statement(db: AsyncSession, stmt_id: int) -> CardStatement:
    result = await db.execute(
        select(CardStatement)
        .where(CardStatement.id == stmt_id)
        .options(selectinload(CardStatement.items))
    )
    return result.scalar_one()


async def add_statement_item(
    db: AsyncSession, statement_id: int, transaction_id: int, amount: int
) -> CardStatement:
    """Link a transaction to a statement. UniqueConstraint prevents duplicate links."""
    item = CardStatementItem(
        statement_id=statement_id,
        transaction_id=transaction_id,
        amount=amount,
    )
    db.add(item)
    await db.flush()
    # Reload to get updated items list
    stmt = await _load_statement(db, statement_id)
    stmt.billed_amount = sum(i.amount for i in stmt.items)
    if stmt.status == StatementStatus.pending:
        stmt.status = StatementStatus.billed
    await db.commit()
    return await _load_statement(db, statement_id)


async def record_payment(
    db: AsyncSession, statement_id: int, data: StatementPaymentCreate
) -> CardStatement:
    """Record a payment against a statement. Does NOT create transactions — caller must have already created the card_payment transaction."""
    stmt = await _load_statement(db, statement_id)
    stmt.paid_amount += data.amount
    if stmt.paid_amount >= stmt.billed_amount:
        stmt.status = StatementStatus.paid
    else:
        stmt.status = StatementStatus.partial
    await db.commit()
    return await _load_statement(db, statement_id)


async def list_statements(db: AsyncSession, card_id: int | None = None) -> list[CardStatement]:
    q = select(CardStatement).options(selectinload(CardStatement.items))
    if card_id:
        q = q.where(CardStatement.card_id == card_id)
    result = await db.execute(q.order_by(CardStatement.due_date.desc()))
    return list(result.scalars().all())
