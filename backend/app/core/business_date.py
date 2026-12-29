"""Current Korean civil date (UTC+09); audit timestamps remain UTC.

Not a converter for historical Korean timezone rules.
"""
from datetime import date, datetime, timedelta, timezone

KOREA_TIMEZONE = timezone(timedelta(hours=9), name='Asia/Seoul')


def korea_today() -> date:
    return datetime.now(KOREA_TIMEZONE).date()
