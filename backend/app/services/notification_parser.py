"""
Parse raw Android notification text from Korean banks and cards.
Supported sources: samsung_card, toss_bank, toss_check, kb_bank.
"""
import hashlib
import re
from dataclasses import dataclass
from datetime import datetime, timezone


@dataclass
class ParseResult:
    source: str           # "samsung_card", "toss_bank", "toss_check", "kb_bank", "unknown"
    external_key: str     # dedup key (approval number if found, else md5 of content)
    merchant: str | None
    amount: int | None    # positive KRW integer
    is_income: bool       # True if 입금/이체받음
    is_cancel: bool       # True if 취소
    account_hint: str     # keyword to match account name in DB
    approved_at: datetime | None


def _minute_bucket() -> int:
    """UTC 분 단위 구간. 시각 정보가 없는 알림의 중복 키에 섞어, 같은 금액의 다른 시각 알림이 지워지지 않게 한다."""
    return int(datetime.now(timezone.utc).timestamp() // 60)


def _md5_key(title: str, text: str) -> str:
    return hashlib.md5(f"{title}|{text}".encode()).hexdigest()


def _parse_amount(s: str) -> int | None:
    """Extract first integer amount from string like '12,000원' or '₩9,500'."""
    m = re.search(r"₩([\d,]+)", s)
    if not m:
        m = re.search(r"([\d,]+)원", s)
    if not m:
        return None
    try:
        return int(m.group(1).replace(",", ""))
    except ValueError:
        return None


def _parse_date_suffix(text: str) -> datetime | None:
    """Parse trailing date like '24/12/15' into datetime (UTC)."""
    m = re.search(r"(\d{2})/(\d{2})/(\d{2})", text)
    if not m:
        return None
    try:
        year = 2000 + int(m.group(1))
        month = int(m.group(2))
        day = int(m.group(3))
        return datetime(year, month, day, tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_samsung(title: str, text: str) -> ParseResult:
    """
    Formats:
      삼성카드(1234) 12,000원 승인\n스타벅스\n잔액한도 1,234,567원
      [삼성카드] 1234 12,000원 승인 스타벅스 24/12/15
    """
    is_cancel = "취소" in text or "취소" in title
    amount = _parse_amount(title) or _parse_amount(text)
    approved_at = _parse_date_suffix(text)
    # Kakao format: "12/15 19:51"
    if not approved_at:
        m_dt = re.search(r"(\d{2})/(\d{2})\s+(\d{2}):(\d{2})", text)
        if m_dt:
            try:
                now = datetime.now(timezone.utc)
                approved_at = datetime(now.year, int(m_dt.group(1)), int(m_dt.group(2)),
                                       int(m_dt.group(3)), int(m_dt.group(4)), tzinfo=timezone.utc)
            except ValueError:
                pass

    # Approval number from card suffix like (1234) or standalone 4-digit after ]
    appr_m = re.search(r"[(\[]?\s*(\d{4})\s*[)\]]?", title + " " + text)
    appr_num = appr_m.group(1) if appr_m else None

    # Merchant: line 2 in multiline, or word after 승인/취소 in single-line
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    merchant: str | None = None

    # Kakao format: "날짜 시간 가맹점" on one line, e.g. "12/15 19:51 현푸드&화전"
    m_kakao = re.search(r"\d{2}/\d{2}\s+\d{2}:\d{2}\s+(.+)", text)
    if m_kakao:
        merchant = m_kakao.group(1).strip()

    if not merchant and len(lines) >= 2:
        for line in lines[1:]:
            if not line.startswith("잔액") and not line.startswith("알림톡") and not re.match(r"삼성\d+", line):
                merchant = line.rstrip(" /").strip()
                break
    if not merchant and text.strip() and "\n" not in text:
        # Samsung Pay: text IS the merchant
        candidate = text.strip().rstrip(" /").strip()
        if candidate:
            merchant = candidate
    if not merchant:
        m2 = re.search(r"(?:승인|취소)\s+([^\d\s][^\s]*)", text)
        if m2:
            merchant = m2.group(1)

    # Build external key: prefer approval-number+amount, else md5
    if appr_num and amount:
        external_key = f"samsung_{appr_num}_{amount}"
    else:
        external_key = _md5_key(title, text)

    return ParseResult(
        source="samsung_card",
        external_key=external_key,
        merchant=merchant,
        amount=amount,
        is_income=False,
        is_cancel=is_cancel,
        account_hint="삼성카드",
        approved_at=approved_at,
    )


def _parse_toss(title: str, text: str) -> ParseResult:
    """
    Formats:
      12,000원 출금\n스타벅스\n잔액 1,234,567원
      홍길동님께 12,000원 이체\n잔액 1,234,567원
      12,000원 입금\n홍길동\n잔액 1,234,567원
      12,000원 승인\n스타벅스\n잔액 1,234,567원  (체크카드)
    """
    is_cancel = "취소" in text or "취소" in title
    is_income = "입금" in text or "입금" in title or "이체받음" in text
    is_check = "승인" in text or "체크" in title

    # Amount: try text first, then title (e.g. "1원 입금")
    amount = _parse_amount(text) or _parse_amount(title)

    lines = [l.strip() for l in text.split("\n") if l.strip()]
    merchant: str | None = None
    # "****  -> 내 토스뱅크 통장" or "**** → 내 토스뱅크 통장"
    m_arrow = re.search(r"(.+?)\s*(?:->|→)\s*(.+)", text)
    if m_arrow:
        # sender -> receiver; for income, sender is merchant
        merchant = m_arrow.group(1).strip() if is_income else m_arrow.group(2).strip()
    elif len(lines) >= 2:
        for line in lines[1:]:
            if not line.startswith("잔액"):
                merchant = line
                break
    else:
        m2 = re.match(r"(.+?)님께\s+[\d,]+원", text)
        if m2:
            merchant = m2.group(1) + "님"

    source = "toss_check" if is_check else "toss_bank"
    account_hint = "토스뱅크"

    # 토스 알림 본문에는 시각이 없다. 같은 분 안의 재전송만 중복으로 본다.
    external_key = _md5_key(title, f"{text}|{_minute_bucket()}")

    return ParseResult(
        source=source,
        external_key=external_key,
        merchant=merchant,
        amount=amount,
        is_income=is_income,
        is_cancel=is_cancel,
        account_hint=account_hint,
        approved_at=None,
    )


def _parse_kb(title: str, text: str) -> ParseResult:
    """
    Formats:
      홍길동 12,000원 출금 잔액 1,234,567원
      12,000원 입금 홍길동 잔액 1,234,567원
      [title: 출금 1원] [text: 정*현님 12/15 20:33 계좌번호 수취인 오픈뱅킹출금 1 잔액 3,248,153]
    """
    combined = title + " " + text
    is_cancel = "취소" in combined
    is_income = "입금" in combined

    # Amount: try title first (e.g. "출금 1원"), then text, then bare number in combined
    amount = _parse_amount(title) or _parse_amount(text)
    # Also handle bare number at end of text if no 원 (e.g. "오픈뱅킹출금 1 잔액 ...")
    if amount is None:
        m_bare = re.search(r"(?:출금|입금)\s*([\d,]+)\s*잔액", combined)
        if m_bare:
            try:
                amount = int(m_bare.group(1).replace(",", ""))
            except ValueError:
                pass

    merchant: str | None = None
    # KB스타뱅킹 format: "정*현님 날짜 시간 계좌번호 수취인 오픈뱅킹출금 ..."
    # Merchant is the token just before 오픈뱅킹출금/오픈뱅킹입금
    m_obank = re.search(r"(\S+)\s+(?:오픈뱅킹|전자금융|스마트폰)", combined)
    if m_obank:
        merchant = m_obank.group(1)
    else:
        # Classic format: "홍길동 12,000원 출금 ..."
        m1 = re.match(r"^([^\d]+?)\s+[\d,]+원", text)
        if m1:
            name = m1.group(1).strip()
            if name:
                merchant = name
        else:
            m2 = re.search(r"[\d,]+원\s+(?:입금|출금)\s+([^\s]+)", text)
            if m2:
                merchant = m2.group(1)

    # Date from text "12/15 20:33" → MM/DD
    approved_at: datetime | None = None
    m_date = re.search(r"(\d{2})/(\d{2})\s+(\d{2}):(\d{2})", combined)
    if m_date:
        try:
            now = datetime.now(timezone.utc)
            approved_at = datetime(now.year, int(m_date.group(1)), int(m_date.group(2)),
                                   int(m_date.group(3)), int(m_date.group(4)), tzinfo=timezone.utc)
        except ValueError:
            pass

    external_key = _md5_key(title, text)

    return ParseResult(
        source="kb_bank",
        external_key=external_key,
        merchant=merchant,
        amount=amount,
        is_income=is_income,
        is_cancel=is_cancel,
        account_hint="국민",
        approved_at=approved_at,
    )


def parse_notification(title: str, text: str, app_package: str = "") -> ParseResult:
    """
    Detect source from app_package and title, then parse accordingly.
    Falls back to source="unknown" with md5 external_key on no match.
    """
    pkg = app_package.lower()
    t = title.lower()

    # Samsung Card / Samsung Pay / KakaoTalk Samsung Card channel
    if ("samsung" in pkg or "삼성카드" in title or "[삼성카드]" in title
            or ("₩" in title and ("결제" in title or "승인" in title))
            or ("kakao" in pkg and "삼성" in text)):
        return _parse_samsung(title, text)

    # Toss (bank or check)
    if "toss" in pkg or "republica" in pkg or "토스" in title or "->" in text or "→" in text:
        return _parse_toss(title, text)

    # KB Bank
    combined = title + " " + text
    if ("kbstar" in pkg or "kbbank" in pkg or "국민은행" in combined or "kb국민" in combined.lower()
            or "오픈뱅킹" in combined or "전자금융" in combined or "스마트폰출금" in combined or "스마트폰입금" in combined
            or ("잔액" in combined and ("출금" in combined or "입금" in combined))):
        return _parse_kb(title, text)

    # Unknown — return skeleton with md5 key so it at least gets stored
    amount = _parse_amount(text)
    return ParseResult(
        source="unknown",
        external_key=_md5_key(title, text),
        merchant=None,
        amount=amount,
        is_income=False,
        is_cancel="취소" in text,
        account_hint="",
        approved_at=None,
    )
