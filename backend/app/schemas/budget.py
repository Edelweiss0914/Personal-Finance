from datetime import date, datetime
from pydantic import BaseModel, Field
from app.models.budget import BudgetPeriodStatus, ProtectionPolicy, BudgetMovementKind


class AllocationInput(BaseModel):
    category_id: int
    allocated: int
    carry_in: int = 0
    protection_policy: ProtectionPolicy = ProtectionPolicy.spendable


class BudgetPeriodCreate(BaseModel):
    start_date: date
    end_date: date
    allocations: list[AllocationInput] = []


class BudgetMovementRead(BaseModel):
    id: int
    kind: BudgetMovementKind
    amount: int
    note: str | None
    transaction_id: int | None
    model_config = {"from_attributes": True}


class BudgetAllocationRead(BaseModel):
    id: int
    category_id: int
    allocated: int
    carry_in: int
    protection_policy: ProtectionPolicy
    total_budget: int
    recognized_expense: int
    remaining: int
    overrun: int
    movements: list[BudgetMovementRead]
    model_config = {"from_attributes": True}


class BudgetPeriodRead(BaseModel):
    id: int
    start_date: date
    end_date: date
    # Date-derived display status (existing behaviour); the stored row status is stored_status.
    status: BudgetPeriodStatus
    created_at: datetime
    allocations: list[BudgetAllocationRead]
    stored_status: BudgetPeriodStatus | None = None
    rollover_source_id: int | None = None          # confirmed link: the period this one was rolled over from
    rollover_next_period_id: int | None = None     # confirmed link: the period created from this one
    rollover_eligible: bool = False                # may be closed and rolled over now
    rollover_reason: str | None = None             # why not (only when no confirmed link exists)
    model_config = {"from_attributes": True}


class AllocationUpdate(BaseModel):
    allocated: int | None = None
    protection_policy: ProtectionPolicy | None = None


class RolloverAllocationInput(BaseModel):
    category_id: int
    allocated: int = Field(ge=0)
    protection_policy: ProtectionPolicy = ProtectionPolicy.spendable
    # Optional: the carry-over the user saw. A mismatch rejects the save instead of carrying a
    # different amount than was confirmed.
    expected_carry_in: int | None = None


class RolloverRequest(BaseModel):
    start_date: date
    end_date: date
    allocations: list[RolloverAllocationInput] = []


class RolloverResult(BaseModel):
    source_period: BudgetPeriodRead
    next_period: BudgetPeriodRead
    replayed: bool = False
