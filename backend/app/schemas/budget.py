from datetime import date, datetime
from pydantic import BaseModel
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
    status: BudgetPeriodStatus
    created_at: datetime
    allocations: list[BudgetAllocationRead]
    model_config = {"from_attributes": True}


class AllocationUpdate(BaseModel):
    allocated: int | None = None
    protection_policy: ProtectionPolicy | None = None
