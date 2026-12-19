"""소유자 이메일 인증 상태(migration 0014). 장부와 완전히 분리된다.

- 별도 DeclarativeBase(OwnerAuthBase)·별도 MetaData 를 쓴다: 장부 Base.metadata 와 CSV 백업 TABLE_ORDER 에 들어가지 않고,
  장부 테이블로의 FK 도, 장부에서 이 테이블로의 FK 도 없다.
- 세션/context 토큰은 원문을 저장하지 않는다(SHA-256 해시). 인증번호는 challenge 별 무작위 salt 와 SECRET_KEY 로 HMAC 한 값만 저장한다.
- 시각은 모두 UTC(timezone-aware).
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

CHALLENGE_STATUSES = ("pending_send", "sent", "unknown", "failed", "consumed", "locked", "revoked")


class OwnerAuthBase(DeclarativeBase):
    pass


class OwnerAuthContext(OwnerAuthBase):
    """브라우저 context. 인증 전(authenticated_at 없음)에도 CSRF 상태를 묶고, 인증 후에는 10분 절대 만료 세션이 된다."""
    __tablename__ = "owner_auth_contexts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    authenticated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class OwnerAuthChallenge(OwnerAuthBase):
    """발송한 인증번호 한 건. 5분 유효, 오입력 5회 후 폐기(locked), 성공 소비는 1회(consumed)."""
    __tablename__ = "owner_auth_challenges"
    __table_args__ = (
        CheckConstraint("status IN ('pending_send','sent','unknown','failed','consumed','locked','revoked')", name="ck_owner_auth_challenge_status"),
        CheckConstraint("attempts >= 0", name="ck_owner_auth_challenge_attempts"),
        Index("ix_owner_auth_challenges_context_id", "context_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    context_id: Mapped[int] = mapped_column(Integer, ForeignKey("owner_auth_contexts.id", ondelete="CASCADE"), nullable=False)
    code_salt: Mapped[str] = mapped_column(String(32), nullable=False)
    code_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class OwnerAuthLimit(OwnerAuthBase):
    """DB 공유 제한 카운터(슬라이딩 윈도). key 마다 최근 시도 시각(epoch 초)의 JSON 배열을 한 행에 두고 행 잠금으로 직렬화한다."""
    __tablename__ = "owner_auth_limits"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    key: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    stamps: Mapped[str] = mapped_column(Text, nullable=False, default="[]", server_default="[]")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
