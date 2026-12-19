"""소유자 인증번호 메일 전송(표준 smtplib/email/ssl 만 사용).

- 블로킹 smtplib 은 스레드(asyncio.to_thread)에서 실행해 이벤트 루프를 막지 않는다. 연결/소켓 시간 제한 + 전체 시간 제한,
  동시 발송 수 제한(MAX_CONCURRENT_SENDS)을 둔다.
- TLS 는 ssl.create_default_context() (인증서·호스트명 검증). 평문 fallback·검증 해제는 없다.
- 실패는 두 종류로만 알린다: MailNotSent(서버가 받지 않았음이 확실) / MailUnknown(결과 불명 — 호출자는 한도를 유지한다).
  SMTP 에러 전문·비밀번호·인증번호는 예외 메시지나 로그에 넣지 않는다(예외 클래스 이름만 기록).
- 테스트는 get_transport 를 바꾸거나 set_transport_override 로 합성 전송기를 주입한다(네트워크 없음).
"""
from __future__ import annotations

import asyncio
import logging
import smtplib
import socket
import ssl
import threading
import weakref
from email.message import EmailMessage
from email.utils import make_msgid

from app.core.config import settings

logger = logging.getLogger("owner_auth.mail")

MAX_CONCURRENT_SENDS = 2
CONNECT_TIMEOUT = 10.0
TOTAL_TIMEOUT = 25.0


class MailNotSent(Exception):
    """메일이 전달되지 않았음이 확실한 실패(연결·인증·수신자 거절 등)."""


class MailUnknown(Exception):
    """전달 여부를 알 수 없는 실패(시간 초과, 전송 도중 연결 끊김 등)."""


def build_code_message(*, sender: str, to: str, code: str, ttl_minutes: int) -> EmailMessage:
    msg = EmailMessage()
    msg["Subject"] = "[개인 재무] 백업·복원 인증번호"
    msg["From"] = sender
    msg["To"] = to
    domain = sender.rsplit("@", 1)[-1] if "@" in sender else None
    msg["Message-ID"] = make_msgid(domain=domain)
    msg.set_content(
        f"백업·복원 화면에서 요청한 인증번호입니다.\n\n"
        f"    {code}\n\n"
        f"{ttl_minutes}분 안에 입력해 주세요. 본인이 요청하지 않았다면 이 메일을 무시하세요.\n"
    )
    return msg


_semaphores: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = weakref.WeakKeyDictionary()


def _semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _semaphores.get(loop)
    if sem is None:
        sem = _semaphores[loop] = asyncio.Semaphore(MAX_CONCURRENT_SENDS)
    return sem


def _slot_done(sem: asyncio.Semaphore, fut: "asyncio.Future") -> None:
    if not fut.cancelled():
        fut.exception()                                       # 호출자가 이미 떠난 스레드의 예외를 '미회수' 경고로 남기지 않는다
    sem.release()


class _AbortHandle:
    """timeout/취소 뒤 blocking 스레드가 쥔 SMTP 연결을 다른 스레드에서 닫아 막힌 읽기·쓰기를 깨운다(시간 제한 정책은 불변)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._server = None
        self._aborted = False

    def attach(self, server) -> None:
        with self._lock:
            self._server = server
            aborted = self._aborted
        if aborted:                                           # 이미 포기한 호출: 늦게 열린 연결은 바로 닫는다
            self._close(server)

    def abort(self) -> None:
        with self._lock:
            self._aborted = True
            server = self._server
        if server is not None:
            self._close(server)

    @staticmethod
    def _close(server) -> None:
        sock = getattr(server, "sock", None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)               # close() 만으로는 다른 스레드의 blocking recv 가 깨지 않는다
            except Exception:
                pass
        try:
            server.close()
        except Exception:
            pass


class SmtpTransport:
    def __init__(self, *, host: str, port: int, security: str, user: str, password: str, sender: str,
                 connect_timeout: float = CONNECT_TIMEOUT, total_timeout: float = TOTAL_TIMEOUT):
        self.host, self.port, self.security = host, port, security
        self.user, self.sender = user, sender
        self.connect_timeout, self.total_timeout = connect_timeout, total_timeout
        self._password = password

    def __repr__(self) -> str:  # 비밀번호를 담지 않는다
        return f"SmtpTransport(host={self.host!r}, port={self.port!r}, security={self.security!r})"

    async def send(self, message: EmailMessage) -> None:
        # 동시 발송 슬롯은 '호출'이 아니라 blocking 스레드가 실제로 끝날 때 돌려준다(timeout/취소 뒤에도 실작업은 최대 MAX 개).
        sem = _semaphore()
        await sem.acquire()                                   # 슬롯 대기 중 취소되면 아직 아무것도 잡지 않았다
        handle = _AbortHandle()
        try:
            work = asyncio.get_running_loop().run_in_executor(None, self._send_blocking, message, handle)
        except BaseException:
            sem.release()
            raise
        work.add_done_callback(lambda f: _slot_done(sem, f))
        try:
            await asyncio.wait_for(asyncio.shield(work), self.total_timeout)   # shield: 취소돼도 work 자체는 건드리지 않는다
        except asyncio.TimeoutError:
            handle.abort()                                    # 연결을 닫아 막힌 스레드를 깨운다(스레드 무한 잔류 방지)
            logger.warning("owner mail send timed out")
            raise MailUnknown("timeout") from None
        except asyncio.CancelledError:
            handle.abort()
            raise

    def _send_blocking(self, message: EmailMessage, handle: "_AbortHandle | None" = None) -> None:
        context = ssl.create_default_context()
        stage = "pre"          # pre: 서버가 메시지 본문을 받기 전(보내지 않았음이 확실)
        server = None
        try:
            if self.security == "ssl":
                server = smtplib.SMTP_SSL(self.host, self.port, timeout=self.connect_timeout, context=context)
            else:
                server = smtplib.SMTP(self.host, self.port, timeout=self.connect_timeout)
            if handle is not None:
                handle.attach(server)
            server.ehlo()
            if self.security == "starttls":
                if not server.has_extn("starttls"):
                    raise MailNotSent("starttls unsupported")        # 평문 fallback 금지
                server.starttls(context=context)
                server.ehlo()
            server.login(self.user, self._password)
            stage = "data"
            server.send_message(message, from_addr=self.sender, to_addrs=[str(message["To"])])
        except MailNotSent:
            raise
        except (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused, smtplib.SMTPDataError) as e:
            logger.warning("owner mail rejected: %s", type(e).__name__)
            raise MailNotSent(type(e).__name__) from None       # 서버가 명시적으로 거절 — 전달되지 않음
        except Exception as e:
            logger.warning("owner mail failed (%s): %s", stage, type(e).__name__)
            if stage == "pre":
                raise MailNotSent(type(e).__name__) from None
            raise MailUnknown(type(e).__name__) from None
        finally:
            if server is not None:
                try:
                    server.quit()
                except Exception:
                    try:
                        server.close()
                    except Exception:
                        pass


_override = None


def set_transport_override(transport) -> None:
    global _override
    _override = transport


def get_transport():
    if _override is not None:
        return _override
    return SmtpTransport(host=settings.SMTP_HOST, port=settings.SMTP_PORT, security=settings.SMTP_SECURITY,
                         user=settings.SMTP_USER, password=settings.SMTP_PASSWORD, sender=settings.SMTP_FROM)
