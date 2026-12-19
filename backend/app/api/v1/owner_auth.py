"""소유자 이메일 인증 API (/api/v1/owner-auth). 백업·복원 화면 전용 브라우저 세션을 만든다.

경로: GET /status, POST /request-code, POST /verify-code, POST /logout. 이 네 경로는 전역 API 키 middleware 가
정확한 (method, path) 로만 라우트에 위임하며, 인증 요청 자체는 앱 전체 1분 30회 DB 공유 제한을 받는다.
세션은 서버 DB 에 있고 쿠키는 host-only HttpOnly/Secure/SameSite=Strict 이다. 오류는 {detail: {code, message}}.
"""
from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.services import owner_auth_service as svc
from app.services.owner_auth_service import OwnerAuthStatus

router = APIRouter(prefix="/owner-auth", tags=["owner-auth"])


@router.get("/status", response_model=OwnerAuthStatus)
async def get_status(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    svc.no_store(response)
    if not svc.is_ready():
        return svc.disabled_status()
    now = svc.utcnow()
    await svc.throttle(db, now)
    svc.check_origin(request, required=False)
    ctx = await svc.ensure_context(db, request, response, now)
    return await svc.build_status(db, ctx, now)


@router.post("/request-code", response_model=OwnerAuthStatus)
async def request_code(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    svc.no_store(response)
    svc.require_ready()
    now = svc.utcnow()
    await svc.throttle(db, now)
    svc.check_origin(request, required=True)
    ctx = await svc.require_context(db, request, now)
    # 요청 본문은 읽지 않는다: 수신자·SMTP 호스트는 브라우저가 지정할 수 없다(고정 설정값만 사용).
    return await svc.request_code(db, ctx, now)


@router.post("/verify-code", response_model=OwnerAuthStatus)
async def verify_code(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    svc.no_store(response)
    svc.require_ready()
    now = svc.utcnow()
    await svc.throttle(db, now)
    svc.check_origin(request, required=True)
    ctx = await svc.require_context(db, request, now, allow_revoked=True)    # 폐기된 context 의 재사용은 '이미 소비'로 구분한다
    body = await svc.read_small_json(request)
    code = body.get("code") if isinstance(body, dict) else None
    raw, new_ctx = await svc.verify_code(db, ctx, code, now)
    svc.set_session_cookie(response, raw, svc.SESSION_TTL_SECONDS)                   # 이전 쿠키/CSRF 는 회전되어 무효
    return await svc.verified_status(db, new_ctx, now)           # 커밋 뒤 상태 조회 실패로 쿠키/성공을 잃지 않는다


@router.post("/logout", response_model=OwnerAuthStatus)
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    svc.no_store(response)
    svc.require_ready()
    now = svc.utcnow()
    await svc.throttle(db, now)
    svc.check_origin(request, required=True)
    token = request.cookies.get(svc.COOKIE_NAME)
    ctx = await svc.find_context(db, token)
    if ctx is not None:
        svc.check_csrf(request, ctx)
        await svc.revoke_context(db, ctx, now)
    svc.clear_cookie(response)
    return await svc.build_status(db, None, now)
