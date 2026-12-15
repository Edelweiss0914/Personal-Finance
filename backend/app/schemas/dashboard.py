from datetime import date
from pydantic import BaseModel


class AccountSummary(BaseModel):
    id: int
    name: str
    balance: int
    kind: str


class PeriodSummary(BaseModel):
    period_id: int
    start_date: date
    end_date: date
    total_income: int
    total_expense: int
    allocation_count: int
    overrun_categories: list[str]


class DashboardResponse(BaseModel):
    reference_date: date
    accounts: list[AccountSummary]
    total_balance: int
    current_period: PeriodSummary | None
    active_subscriptions_count: int
    active_purchase_goals_count: int
