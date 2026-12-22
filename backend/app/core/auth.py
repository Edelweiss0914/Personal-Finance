import hmac

from fastapi import Request
from fastapi.responses import JSONResponse
from app.core.config import settings

EXEMPT_PATHS = {"/api/v1/health"}

# 전역 API 키 검사를 담당 route 의 권한 검사에 위임하는 정확한 (method, path) 목록. prefix 나 일반 API 전체를 열지 않는다.
# 목록에 없는 method/경로(끝 슬래시·하위 경로·미지원 method 포함)는 기존대로 X-API-Key 를 요구한다.
OWNER_AUTH_ROUTES = frozenset({
    ("GET", "/api/v1/owner-auth/status"),
    ("POST", "/api/v1/owner-auth/request-code"),
    ("POST", "/api/v1/owner-auth/verify-code"),
    ("POST", "/api/v1/owner-auth/logout"),
})
BACKUP_ROUTES = frozenset({
    ("GET", "/api/v1/backups/download"),
    ("POST", "/api/v1/backups/preview"),
    ("POST", "/api/v1/backups/restore"),
})
DELEGATED_ROUTES = OWNER_AUTH_ROUTES | BACKUP_ROUTES
# 전체 장부 삭제(미리보기·삭제) 두 경로. 위 7개 계약은 그대로 두고 별도의 정확한 (method, path) 쌍으로만 위임한다.
RESET_ROUTES = frozenset({
    ("POST", "/api/v1/backups/reset-preview"),
    ("POST", "/api/v1/backups/reset"),
})


def _unauthorized() -> JSONResponse:
    return JSONResponse(
        status_code=401,
        content={"detail": "Invalid or missing API key"},
        headers={"WWW-Authenticate": "ApiKey"},
    )


async def verify_api_key(request: Request, call_next):
    """Middleware: require X-API-Key on all non-exempt paths (except the exact delegated routes above)."""
    if request.url.path in EXEMPT_PATHS:
        return await call_next(request)

    api_key = request.headers.get("X-API-Key")
    if not settings.API_KEY:
        # API_KEY not configured — allow (dev mode)
        return await call_next(request)
    route = (request.method, request.url.path)
    if route in DELEGATED_ROUTES or route in RESET_ROUTES:
        # 백업 세 경로는 route 의 권한 검사(키/소유자 세션)에 맡긴다. 소유자 인증 경로는 키가 필요 없지만
        # 명시된 키가 틀리면 여기서도 거절한다.
        if route in OWNER_AUTH_ROUTES and api_key is not None and not hmac.compare_digest(api_key.encode(), settings.API_KEY.encode()):
            return _unauthorized()
        return await call_next(request)
    if api_key != settings.API_KEY:
        return _unauthorized()
    return await call_next(request)
