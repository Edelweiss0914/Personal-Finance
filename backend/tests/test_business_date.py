from datetime import datetime, date, timezone
import pytest
from app.core import business_date
from app.services import budget_service, budget_correction_service, subscription_service

@pytest.mark.parametrize('instant,expected', [
    ('2026-12-29T14:59:59+00:00', '2026-12-29'),
    ('2026-12-29T15:00:00+00:00', '2026-12-30'),
    ('2026-12-29T15:30:00+00:00', '2026-12-30'),
    ('2026-12-29T23:59:59+00:00', '2026-12-30'),
    ('2026-12-30T00:00:00+00:00', '2026-12-30'),
    ('2026-12-31T15:00:00+00:00', '2027-01-01'),
    ('2028-02-28T15:00:00+00:00', '2028-02-29'),
    ('2028-02-29T15:00:00+00:00', '2028-03-01'),
    ('2027-02-28T15:00:00+00:00', '2027-03-01'),
])
def test_shared_korea_clock_and_service_boundaries(monkeypatch, instant, expected):
    frozen = datetime.fromisoformat(instant)
    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            assert tz == business_date.KOREA_TIMEZONE
            return frozen.astimezone(tz)
    monkeypatch.setattr(business_date, 'datetime', FrozenDateTime)
    day = date.fromisoformat(expected)
    assert business_date.korea_today() == day
    assert budget_service._today() == day
    assert budget_correction_service._today() == day
    assert subscription_service._today() == day
    assert budget_service._compute_status(day, day).value == 'open'
    # Audit timestamps retain UTC instead of a business-date-only value.
    assert budget_service._now().tzinfo == timezone.utc
    assert subscription_service._now().tzinfo == timezone.utc
