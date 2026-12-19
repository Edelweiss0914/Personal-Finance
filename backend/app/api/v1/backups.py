"""CSV 백업·복원 API. 세 경로는 유효한 X-API-Key(서버 호출) 또는 소유자 이메일 인증 세션(브라우저)이 있어야 하며,
둘 다 꺼져 있으면 닫힌다(fail closed, 403 backup_disabled). 인증 완료는 복원 확인 토큰·헤더를 대신하지 않는다.

본문은 ZIP 바이트(멀티파트 아님). 복원은 미리보기 토큰(X-Backup-Confirm-Token)과 명시 확인
(X-Backup-Confirm: RESTORE) 헤더가 필요하다. 응답은 캐시하지 않으며 본문·키·토큰을 로그에 남기지 않는다.
"""
import hmac
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import get_db
from app.services import backup_service, owner_auth_service
from app.services.backup_format import BackupError, MAX_ZIP_BYTES

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
CONFIRM_VALUE = "RESTORE"


def _backup_disabled() -> HTTPException:
    return HTTPException(
        status_code=403,
        detail={"code": "backup_disabled", "message": "API_KEY 가 설정되지 않아 백업 기능을 사용할 수 없습니다."},
        headers=NO_STORE,
    )


def _invalid_key() -> HTTPException:
    return HTTPException(
        status_code=401,
        detail={"code": "invalid_api_key", "message": "Invalid or missing API key"},
        headers={**NO_STORE, "WWW-Authenticate": "ApiKey"},
    )


async def require_backup_access(request: Request, db: AsyncSession = Depends(get_db)) -> None:
    """백업 세 경로의 권한. 순서(고정):
    1) X-API-Key 헤더가 명시됨: 키 미설정+소유자 인증 꺼짐 → 403 backup_disabled / 유효 → 통과(기존 서버 호출 경로, DB 미접근) /
       그 외 → 세션 유무와 무관하게 401 invalid_api_key.
    2) 헤더 없음: 두 인증수단 모두 꺼짐 → 403 backup_disabled(DB 미접근). 소유자 세션 쿠키가 있으면 서버에서 검증
       (만료 401 owner_auth_expired, 쿠키 POST 는 Origin·CSRF 필수). 세션이 없으면 401 owner_auth_required.
    """
    api_ready = bool(settings.API_KEY)
    owner_ready = owner_auth_service.is_ready()
    given = request.headers.get("X-API-Key")
    if given is not None:
        if not api_ready:
            raise _invalid_key() if owner_ready else _backup_disabled()
        if hmac.compare_digest(given.encode(), settings.API_KEY.encode()):
            return
        raise _invalid_key()
    if not api_ready and not owner_ready:
        raise _backup_disabled()
    if owner_ready and request.cookies.get(owner_auth_service.COOKIE_NAME):
        await owner_auth_service.require_backup_session(request, db)
        return
    headers = {**NO_STORE, **({"WWW-Authenticate": "ApiKey"} if api_ready else {})}
    raise HTTPException(
        status_code=401,
        detail={"code": "owner_auth_required", "message": "인증이 필요합니다. 소유자 이메일 인증 또는 API 키가 필요합니다."},
        headers=headers,
    )


router = APIRouter(prefix="/backups", tags=["backups"], dependencies=[Depends(require_backup_access)])


def _error(e: BackupError) -> JSONResponse:
    return JSONResponse(status_code=e.status, content={"detail": {"code": e.code, "message": e.message}}, headers=NO_STORE)


async def _read_body(request: Request) -> bytes:
    """실제 받은 바이트를 세어 16 MiB 를 넘으면 즉시 중단한다(Content-Length 는 믿지 않는다)."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_ZIP_BYTES:
        raise BackupError("too_large", "파일이 16 MiB 한도를 넘습니다.", 413)
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_ZIP_BYTES:
            raise BackupError("too_large", "파일이 16 MiB 한도를 넘습니다.", 413)
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("/download")
async def download_backup(db: AsyncSession = Depends(get_db)):
    try:
        data, _ = await backup_service.export_backup(db)
    except BackupError as e:
        return _error(e)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return Response(
        content=data,
        media_type="application/zip",
        headers={**NO_STORE, "Content-Disposition": f'attachment; filename="finance-backup-{stamp}.zip"'},
    )


@router.post("/preview")
async def preview_backup(request: Request, db: AsyncSession = Depends(get_db)):
    try:
        data = await _read_body(request)
        result = await backup_service.preview_backup(db, data)
    except BackupError as e:
        return _error(e)
    return JSONResponse(content=result, headers=NO_STORE)


@router.post("/restore")
async def restore_backup(request: Request, db: AsyncSession = Depends(get_db)):
    try:
        if request.headers.get("X-Backup-Confirm") != CONFIRM_VALUE:
            raise BackupError("confirm_required", "최종 확인(X-Backup-Confirm: RESTORE)이 없어 복원하지 않았습니다. 변경된 내용은 없습니다.", 400)
        token = request.headers.get("X-Backup-Confirm-Token", "")
        if not token:
            raise BackupError("bad_token", "미리보기 확인 토큰이 없어 복원하지 않았습니다. 변경된 내용은 없습니다.", 400)
        data = await _read_body(request)
        result = await backup_service.restore_backup(db, data, token)
    except BackupError as e:
        return _error(e)
    return JSONResponse(content=result, headers=NO_STORE)
