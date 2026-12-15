from fastapi import Request
from fastapi.responses import JSONResponse
from app.core.config import settings

EXEMPT_PATHS = {"/api/v1/health"}


async def verify_api_key(request: Request, call_next):
    """Middleware: require X-API-Key on all non-exempt paths."""
    if request.url.path in EXEMPT_PATHS:
        return await call_next(request)

    api_key = request.headers.get("X-API-Key")
    if not settings.API_KEY:
        # API_KEY not configured — allow (dev mode)
        return await call_next(request)
    if api_key != settings.API_KEY:
        return JSONResponse(
            status_code=401,
            content={"detail": "Invalid or missing API key"},
            headers={"WWW-Authenticate": "ApiKey"},
        )
    return await call_next(request)
