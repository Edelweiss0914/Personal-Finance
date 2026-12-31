from datetime import datetime, timezone
from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_SAFEINT_MIN = -9007199254740991
_SAFEINT_MAX = 9007199254740991

_SafeInt = Annotated[int, Field(strict=True, ge=_SAFEINT_MIN, le=_SAFEINT_MAX)]
_PositiveSafeInt = Annotated[int, Field(strict=True, gt=0, le=2147483647)]


class ReconciliationRead(BaseModel):
    id: int
    account_id: int
    kind: Literal["check", "adjust", "reverse"]
    observed_balance: int | None
    book_balance_before: int
    delta: int
    reason: str
    request_key: str
    reverses_id: int | None
    created_at: datetime

    model_config = {"from_attributes": True}

    @field_validator("created_at")
    @classmethod
    def _recorded_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


class ReconciliationPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["check", "adjust", "reverse"]
    observed_balance: _SafeInt | None = None
    reverses_id: _PositiveSafeInt | None = None

    @model_validator(mode="after")
    def _validate_kind_fields(self) -> "ReconciliationPreviewRequest":
        if self.kind in ("check", "adjust"):
            if self.observed_balance is None:
                raise ValueError("observed_balance is required for check/adjust")
            if self.reverses_id is not None:
                raise ValueError("reverses_id is forbidden for check/adjust")
        else:
            if self.reverses_id is None:
                raise ValueError("reverses_id is required for reverse")
            if self.observed_balance is not None:
                raise ValueError("observed_balance is forbidden for reverse")
        return self


class ReconciliationCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["check", "adjust", "reverse"]
    observed_balance: _SafeInt | None = None
    reverses_id: _PositiveSafeInt | None = None
    expected_balance: _SafeInt
    reason: Annotated[str, Field(strict=True, max_length=500)] = ""
    request_key: Annotated[str, Field(strict=True, min_length=1, max_length=100)]

    @field_validator("reason", mode="before")
    @classmethod
    def _strip_reason(cls, v: object) -> object:
        if isinstance(v, str):
            return v.strip()
        return v

    @field_validator("request_key", mode="before")
    @classmethod
    def _strip_request_key(cls, v: object) -> object:
        if isinstance(v, str):
            return v.strip()
        return v

    @model_validator(mode="after")
    def _validate_fields(self) -> "ReconciliationCreate":
        if self.kind in ("check", "adjust"):
            if self.observed_balance is None:
                raise ValueError("observed_balance is required for check/adjust")
            if self.reverses_id is not None:
                raise ValueError("reverses_id is forbidden for check/adjust")
        else:
            if self.reverses_id is None:
                raise ValueError("reverses_id is required for reverse")
            if self.observed_balance is not None:
                raise ValueError("observed_balance is forbidden for reverse")
        if self.kind in ("adjust", "reverse") and not self.reason:
            raise ValueError("reason is required for adjust/reverse")
        return self


class ReconciliationPreview(BaseModel):
    kind: Literal["check", "adjust", "reverse"]
    current_balance: int
    observed_balance: int | None
    difference: int | None
    delta: int
    balance_after: int
    reverses_id: int | None
