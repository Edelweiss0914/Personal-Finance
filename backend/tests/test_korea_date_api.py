"""Synthetic API checks: the shared clock, not the host date, drives business dates."""
from datetime import datetime, timezone
import pytest

@pytest.mark.asyncio
async def test_korea_midnight_reaches_budget_dashboard_and_payment_plan_apis(client, monkeypatch):
    from app.core import business_date
    instant = datetime(2026, 12, 31, 15, 0, 0, tzinfo=timezone.utc)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            assert tz == business_date.KOREA_TIMEZONE
            return instant.astimezone(tz)

    monkeypatch.setattr(business_date, 'datetime', FrozenDateTime)
    base = '/api/v1'
    periods = {}
    for day, status in [('2026-12-31', 'closed'), ('2027-01-01', 'open'), ('2027-01-02', 'pending')]:
        response = await client.post(f'{base}/budget-periods', json={'start_date': day, 'end_date': day, 'allocations': []})
        assert response.status_code == 201, response.text
        period = response.json()
        assert period['start_date'] == period['end_date'] == day
        assert period['status'] == status
        periods[day] = period['id']
    response = await client.get(f'{base}/dashboard')
    assert response.status_code == 200, response.text
    dashboard = response.json()
    assert dashboard['reference_date'] == '2027-01-01'
    assert dashboard['current_period']['period_id'] == periods['2027-01-01']
    plans_url = f'{base}/subscriptions/payment-plans'
    expected = {'previous': ('2026-12-31', 'overdue'), 'current': ('2027-01-01', 'today'), 'next': ('2027-01-02', 'upcoming'), 'undated': (None, 'undated')}
    for name, (due_date, state) in expected.items():
        response = await client.post(plans_url, json={'name': name, 'expected_amount': 1000, 'due_date': due_date})
        assert response.status_code == 201, response.text
        assert response.json()['due_date'] == due_date
        assert response.json()['state'] == state
    response = await client.get(plans_url)
    assert response.status_code == 200, response.text
    plans = response.json()
    assert plans['as_of'] == '2027-01-01'
    assert {item['name']: (item['due_date'], item['state']) for item in plans['items']} == expected
