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


class BudgetCloseSnapshotRead(BaseModel):
    """Facts fixed when the allocation's period was closed (source='close'), or the verified state
    recorded just before the first correction of an older closed period (source='baseline')."""
    source: str
    allocated: int
    carry_in: int
    correction_total: int
    usage: int
    balance: int
    protection_policy: str
    carry_out: int
    created_at: datetime
    model_config = {"from_attributes": True}


class BudgetAllocationRead(BaseModel):
    id: int
    category_id: int
    allocated: int
    carry_in: int                       # original received carry-over (never rewritten)
    protection_policy: ProtectionPolicy
    # total_budget = allocated + carry_in + correction_total (effective budget); with no corrections it
    # equals the old allocated + carry_in. remaining = max(balance, 0); overrun = max(-balance, 0).
    total_budget: int
    recognized_expense: int
    remaining: int
    overrun: int
    movements: list[BudgetMovementRead]
    correction_total: int = 0           # reflected D027 corrections (signed)
    effective_carry_in: int = 0         # carry_in + correction_total
    balance: int = 0                    # signed A + C + J - U
    close_snapshot: BudgetCloseSnapshotRead | None = None   # only for a closed period's allocation
    held_correction_count: int = 0      # unresolved corrections originating from this allocation
    model_config = {"from_attributes": True}


class BudgetCorrectionEventRead(BaseModel):
    id: int
    operation_id: int
    operation: str                      # create | update | delete | usage
    request_key: str | None = None
    transaction_id: int | None = None
    period_id: int                      # closed period whose usage changed
    allocation_id: int
    category_id: int
    usage_before: int
    usage_after: int
    delta_usage: int                    # usage_after - usage_before
    status: str                         # applied | no_carry_effect | held
    hold_reason: str | None = None      # machine code when held
    message: str | None = None          # user-facing reason (held) or summary
    balance_at_close: int | None = None
    carry_out_at_close: int | None = None
    corrected_balance: int | None = None
    corrected_carry_out: int | None = None
    target_period_id: int | None = None
    target_allocation_id: int | None = None
    applied_amount: int = 0             # signed amount added to the open period by this event
    resolved_at: datetime | None = None
    resolved_by_event_id: int | None = None
    created_at: datetime


class BudgetCorrectionOperationRead(BaseModel):
    operation_id: int
    operation: str
    request_key: str | None = None
    transaction_id: int | None = None
    replayed: bool = False
    created_at: datetime
    events: list[BudgetCorrectionEventRead] = []


class RecheckRequest(BaseModel):
    event_ids: list[int] | None = None  # None = every unresolved held event


class RecheckResult(BaseModel):
    checked: int
    applied: int
    still_held: int
    events: list[BudgetCorrectionEventRead] = []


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


# ── 미연결 거래 복구 (usage-recovery) ──────────────────────────────────────────────────────

class UsageRecoveryItem(BaseModel):
    transaction_id: int
    occurred_on: date
    amount: int
    category_id: int
    merchant: str | None = None
    allocation_id: int | None = None
    state: str                          # linkable | linked | held
    reason: str | None = None           # why it is held (user-facing)
    kind: str = "expense"               # expense (original, positive) | refund (linked refund row, negative on its own date)
    original_id: int | None = None      # refund rows: the original expense
    requires_transaction_id: int | None = None   # refund rows: the original must be recovered in the same request
    # The whole bundle that must be sent together with this row (id + the amount the server will check),
    # even when those rows are on another page of the list. Empty = the row stands alone.
    requires_items: list["UsageRecoveryPick"] = []


class UsageRecoveryList(BaseModel):
    period_id: int
    period_note: str | None = None      # whole-period reason (e.g. overlap) when nothing can be linked
    has_close_evidence: bool
    limit: int
    offset: int
    next_offset: int | None = None
    items: list[UsageRecoveryItem]


class UsageRecoveryPick(BaseModel):
    transaction_id: int
    amount: int                         # what the user saw; a different server value is a 409


UsageRecoveryItem.model_rebuild()
UsageRecoveryList.model_rebuild()


class UsageRecoveryRequest(BaseModel):
    items: list[UsageRecoveryPick] = Field(min_length=1, max_length=50)
    request_key: str | None = Field(default=None, max_length=80)


class UsageRecoveryResult(BaseModel):
    period_id: int
    linked: list[int]
    already_linked: list[int]
    corrections: list[dict] = []        # D027 receipts when the period has a real close record
    replayed: bool = False              # same request key + same input: the first receipt, nothing applied again
