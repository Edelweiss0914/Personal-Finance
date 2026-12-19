"""소유자 인증 메일 전송기 시험. 네트워크를 쓰지 않는다: smtplib 클래스를 합성 가짜로 바꿔 연결 방식·시간 제한·
실패 분류(보내지 않음 / 결과 불명)·동시 발송 제한·비밀 비노출만 확인한다. 실제 SMTP 접속은 하지 않는다."""
import asyncio
import smtplib
import ssl
import threading
import time

import pytest

from app.services import mail_service as ms

pytestmark = pytest.mark.asyncio

PASSWORD = "synthetic-smtp-password-placeholder"
OWNER = "owner@example.test"


class FakeSMTP:
    instances: list = []
    behavior: dict = {}
    active = 0
    peak = 0
    lock = threading.Lock()
    entered: list = []

    def __init__(self, host, port, timeout=None, context=None):
        self.host, self.port, self.timeout, self.context = host, port, timeout, context
        self.calls: list = []
        self.closed_by_abort = False
        self.kind = type(self).__name__
        if self.behavior.get("connect") == "refuse":
            raise ConnectionRefusedError("connection refused " + PASSWORD)
        FakeSMTP.instances.append(self)

    def ehlo(self):
        self.calls.append("ehlo")

    def has_extn(self, name):
        return self.behavior.get("starttls", True)

    def starttls(self, context=None):
        self.calls.append("starttls")
        self.starttls_context = context

    def login(self, user, password):
        self.calls.append("login")
        if self.behavior.get("login") == "bad":
            raise smtplib.SMTPAuthenticationError(535, ("bad credentials " + password).encode())

    def send_message(self, msg, from_addr=None, to_addrs=None):
        self.calls.append("send")
        self.sent = (msg, from_addr, to_addrs)
        with FakeSMTP.lock:
            FakeSMTP.active += 1
            FakeSMTP.peak = max(FakeSMTP.peak, FakeSMTP.active)
        try:
            time.sleep(self.behavior.get("sleep", 0))
            gate = self.behavior.get("block")                    # 합성 blocking: 시험이 set() 하기 전까지 스레드가 대기(안전 상한 10초)
            if gate is not None:
                FakeSMTP.entered.append(self)
                gate.wait(10)
                if self.closed_by_abort:
                    raise smtplib.SMTPServerDisconnected("aborted")
        finally:
            with FakeSMTP.lock:
                FakeSMTP.active -= 1
        mode = self.behavior.get("send")
        if mode == "recipients_refused":
            raise smtplib.SMTPRecipientsRefused({to_addrs[0]: (550, b"no")})
        if mode == "disconnect":
            raise smtplib.SMTPServerDisconnected("lost " + PASSWORD)
        if mode == "oserror":
            raise OSError("reset by peer")
        if mode == "data_error":
            raise smtplib.SMTPDataError(554, b"rejected")

    def quit(self):
        self.calls.append("quit")
        if self.behavior.get("quit") == "fail":
            raise smtplib.SMTPServerDisconnected("after send")

    def close(self):
        self.calls.append("close")
        if self.behavior.get("close_releases"):                 # 소켓을 닫으면 막힌 읽기가 깨어나는 것을 흉내
            self.closed_by_abort = True
            self.behavior["block"].set()


class FakeSMTPSSL(FakeSMTP):
    pass


@pytest.fixture(autouse=True)
def fake_smtp(monkeypatch):
    FakeSMTP.instances = []
    FakeSMTP.behavior = {}
    FakeSMTP.active = FakeSMTP.peak = 0
    FakeSMTP.entered = []
    monkeypatch.setattr(ms.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(ms.smtplib, "SMTP_SSL", FakeSMTPSSL)
    return FakeSMTP


def transport(security="ssl", **kw):
    args = dict(host="smtp.example.test", port=465 if security == "ssl" else 587, security=security,
                user=OWNER, password=PASSWORD, sender=OWNER, connect_timeout=3.0, total_timeout=2.0)
    args.update(kw)
    return ms.SmtpTransport(**args)


def message(code="135790"):
    return ms.build_code_message(sender=OWNER, to=OWNER, code=code, ttl_minutes=5)


async def test_message_goes_only_to_fixed_owner_and_contains_code_once():
    m = message("246810")
    assert m["To"] == OWNER and m["From"] == OWNER
    body = m.get_content()
    assert "246810" in body and "5분" in body
    assert "246810" not in m["Subject"]
    assert "Message-ID" in m


async def test_ssl_mode_uses_smtp_ssl_with_verifying_context_and_timeout(fake_smtp):
    await transport("ssl").send(message())
    inst = fake_smtp.instances[0]
    assert inst.kind == "FakeSMTPSSL" and inst.timeout == 3.0
    assert isinstance(inst.context, ssl.SSLContext)
    assert inst.context.verify_mode == ssl.CERT_REQUIRED and inst.context.check_hostname is True
    assert inst.calls[:2] == ["ehlo", "login"] or inst.calls[0] == "login"
    assert inst.sent[1] == OWNER and inst.sent[2] == [OWNER]


async def test_starttls_mode_upgrades_before_login_and_verifies(fake_smtp):
    await transport("starttls").send(message())
    inst = fake_smtp.instances[0]
    assert inst.kind == "FakeSMTP"
    assert inst.calls.index("starttls") < inst.calls.index("login") < inst.calls.index("send")
    assert inst.starttls_context.verify_mode == ssl.CERT_REQUIRED and inst.starttls_context.check_hostname is True


async def test_starttls_unsupported_never_falls_back_to_plaintext_login(fake_smtp):
    fake_smtp.behavior = {"starttls": False}
    with pytest.raises(ms.MailNotSent):
        await transport("starttls").send(message())
    assert "login" not in fake_smtp.instances[0].calls and "send" not in fake_smtp.instances[0].calls


@pytest.mark.parametrize("behavior", [{"connect": "refuse"}, {"login": "bad"}, {"send": "recipients_refused"}, {"send": "data_error"}])
async def test_definite_rejections_are_not_sent(fake_smtp, behavior):
    fake_smtp.behavior = behavior
    with pytest.raises(ms.MailNotSent) as ei:
        await transport().send(message())
    assert PASSWORD not in str(ei.value) and PASSWORD not in repr(ei.value) and PASSWORD not in repr(ei.value.__cause__)


@pytest.mark.parametrize("behavior", [{"send": "disconnect"}, {"send": "oserror"}])
async def test_failure_after_data_started_is_unknown_not_failed(fake_smtp, behavior):
    fake_smtp.behavior = behavior
    with pytest.raises(ms.MailUnknown) as ei:
        await transport().send(message())
    assert PASSWORD not in str(ei.value) and PASSWORD not in repr(ei.value.__cause__)


async def test_quit_failure_after_successful_send_is_still_success(fake_smtp):
    fake_smtp.behavior = {"quit": "fail"}
    await transport().send(message())


async def test_total_timeout_is_unknown_and_does_not_block_event_loop(fake_smtp):
    fake_smtp.behavior = {"sleep": 0.6}
    ticks = 0

    async def ticker():
        nonlocal ticks
        while True:
            await asyncio.sleep(0.01)
            ticks += 1

    t = asyncio.create_task(ticker())
    started = time.monotonic()
    with pytest.raises(ms.MailUnknown):
        await transport(total_timeout=0.1).send(message())
    elapsed = time.monotonic() - started
    t.cancel()
    assert elapsed < 0.5 and ticks >= 5       # 블로킹 smtplib 이 이벤트 루프를 막지 않았다
    await asyncio.sleep(0.6)                  # 남은 스레드 정리


async def test_concurrent_sends_are_bounded(fake_smtp):
    fake_smtp.behavior = {"sleep": 0.1}
    t = transport(total_timeout=5.0)
    await asyncio.gather(*[t.send(message()) for _ in range(6)])
    assert 1 <= fake_smtp.peak <= ms.MAX_CONCURRENT_SENDS


async def test_default_transport_comes_from_settings_and_override_wins(monkeypatch):
    from app.core import config as cfg
    monkeypatch.setattr(cfg.settings, "SMTP_HOST", "smtp.example.test")
    monkeypatch.setattr(cfg.settings, "SMTP_PORT", 465)
    monkeypatch.setattr(cfg.settings, "SMTP_SECURITY", "ssl")
    monkeypatch.setattr(cfg.settings, "SMTP_USER", OWNER)
    monkeypatch.setattr(cfg.settings, "SMTP_PASSWORD", PASSWORD)
    monkeypatch.setattr(cfg.settings, "SMTP_FROM", OWNER)
    t = ms.get_transport()
    assert isinstance(t, ms.SmtpTransport) and t.host == "smtp.example.test" and t.security == "ssl"
    assert PASSWORD not in repr(t)                       # repr 에 비밀이 없다
    sentinel = object()
    ms.set_transport_override(sentinel)
    try:
        assert ms.get_transport() is sentinel
    finally:
        ms.set_transport_override(None)


# ── timeout/취소 뒤에도 blocking 스레드가 살아 있는 동안 동시 발송 슬롯을 돌려주지 않는다 ─────────────────

async def _wait_until(pred, seconds=3.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if pred():
            return True
        await asyncio.sleep(0.01)
    return pred()


def _free_slots() -> int:
    return ms._semaphore()._value


@pytest.mark.parametrize("how", ["timeout", "cancel"])
async def test_slot_is_held_until_blocking_thread_really_ends(fake_smtp, how):
    gate = threading.Event()
    fake_smtp.behavior = {"block": gate}                       # abort(close)로는 깨어나지 않는 스레드
    total = 0.15 if how == "timeout" else 30.0
    stuck = [asyncio.create_task(transport(total_timeout=total).send(message())) for _ in range(ms.MAX_CONCURRENT_SENDS)]
    try:
        assert await _wait_until(lambda: len(fake_smtp.entered) == ms.MAX_CONCURRENT_SENDS)
        if how == "timeout":
            for t in stuck:
                with pytest.raises(ms.MailUnknown):
                    await t
        else:
            for t in stuck:
                t.cancel()
            for t in stuck:
                with pytest.raises(asyncio.CancelledError):
                    await t
        assert fake_smtp.active == ms.MAX_CONCURRENT_SENDS      # 호출은 끝났지만 실제 작업(스레드)은 아직 2개
        assert _free_slots() == 0
        third = asyncio.create_task(transport(total_timeout=5.0).send(message()))
        await asyncio.sleep(0.3)
        assert len(fake_smtp.entered) == ms.MAX_CONCURRENT_SENDS and not third.done()   # 3번째 실작업은 시작하지 못했다
        assert fake_smtp.peak <= ms.MAX_CONCURRENT_SENDS
        waiter_cancelled = asyncio.create_task(transport(total_timeout=5.0).send(message()))
        await asyncio.sleep(0.05)
        waiter_cancelled.cancel()                               # 슬롯 대기 중 취소돼도 슬롯이 새지 않는다
        with pytest.raises(asyncio.CancelledError):
            await waiter_cancelled
    finally:
        gate.set()
    await asyncio.wait_for(third, 5)                           # 스레드가 끝나자 대기하던 발송이 진행
    assert await _wait_until(lambda: fake_smtp.active == 0 and _free_slots() == ms.MAX_CONCURRENT_SENDS)
    assert fake_smtp.peak <= ms.MAX_CONCURRENT_SENDS and len(fake_smtp.entered) == ms.MAX_CONCURRENT_SENDS + 1
    await transport(total_timeout=5.0).send(message())          # 슬롯 누수 없이 후속 발송 정상


@pytest.mark.parametrize("how", ["timeout", "cancel"])
async def test_abort_closes_connection_so_stuck_thread_ends_and_slot_returns(fake_smtp, how):
    gate = threading.Event()
    fake_smtp.behavior = {"block": gate, "close_releases": True}   # 연결을 닫으면 막힌 스레드가 깨어난다
    t = asyncio.create_task(transport(total_timeout=0.15 if how == "timeout" else 30.0).send(message()))
    assert await _wait_until(lambda: len(fake_smtp.entered) == 1)
    if how == "cancel":
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t
    else:
        with pytest.raises(ms.MailUnknown):
            await t
    assert await _wait_until(lambda: fake_smtp.active == 0 and _free_slots() == ms.MAX_CONCURRENT_SENDS)   # 스레드 무한 잔류 없음
    assert "close" in fake_smtp.instances[0].calls or "quit" in fake_smtp.instances[0].calls
    assert not gate.is_set() or fake_smtp.instances[0].closed_by_abort                                    # 시험이 풀어준 것이 아니라 abort 로 풀렸다


async def test_abort_handle_shuts_down_socket_to_wake_blocked_reader():
    import socket
    a, b = socket.socketpair()
    result = []

    class Srv:
        sock = a

        def close(self):
            a.close()

    handle = ms._AbortHandle()
    handle.attach(Srv())
    th = threading.Thread(target=lambda: result.append(a.recv(10)), daemon=True)
    th.start()
    await asyncio.sleep(0.1)
    assert th.is_alive()
    handle.abort()
    th.join(3)
    b.close()
    assert not th.is_alive() and result == [b""]
    handle.abort()                                              # 두 번 불러도 안전
    late = _AbortHandleProbe()
    handle.attach(late)                                         # abort 뒤에 붙은 연결은 즉시 닫힌다
    assert late.closed


class _AbortHandleProbe:
    sock = None
    closed = False

    def close(self):
        self.closed = True
