"""Synthetic proof that recurring UI payloads create plans only via the existing API."""
import pytest
from sqlalchemy import select
from app.core.database import Base

async def snapshot(db, exclude=()):
    out={}
    for name,table in sorted(Base.metadata.tables.items()):
        if name not in exclude:
            out[name]=[dict(r._mapping) for r in (await db.execute(select(table).order_by(*table.primary_key.columns))).all()]
    return out

@pytest.mark.asyncio
async def test_repeated_planned_cycles_preserve_all_financial_rows_and_subscription(client,db_session):
    account=await client.post('/api/v1/accounts',json={'name':'synthetic recurring','kind':'checking','opening_balance':10000,'opening_date':'2027-01-01'})
    assert account.status_code==201,account.text
    expense=await client.post('/api/v1/transactions',json={'kind':'expense','amount':500,'occurred_on':'2027-01-02','account_id':account.json()['id']})
    assert expense.status_code==201,expense.text
    sub=await client.post('/api/v1/subscriptions',json={'name':'synthetic monthly','expected_amount':1000,'recurrence':'monthly','next_due':'2027-01-31','payment_day':31})
    assert sub.status_code==201,sub.text
    sub_id=sub.json()['id']
    before=await snapshot(db_session,exclude=('payment_plans',))
    url='/api/v1/subscriptions/payment-plans'
    for day in ['2027-01-31','2027-02-28','2027-03-31']:
        response=await client.post(url,json={'subscription_id':sub_id,'name':'synthetic monthly','expected_amount':1000,'due_date':day})
        assert response.status_code==201,response.text
        assert response.json()['transaction_id'] is None
        assert await snapshot(db_session,exclude=('payment_plans',))==before
    full=await snapshot(db_session)
    duplicate=await client.post(url,json={'subscription_id':sub_id,'name':'do not overwrite','expected_amount':9999,'due_date':'2027-02-28'})
    assert duplicate.status_code==409,duplicate.text
    assert await snapshot(db_session)==full
    saved=(await client.get('/api/v1/subscriptions')).json()
    assert next(s for s in saved if s['id']==sub_id)['next_due']=='2027-01-31'
    plans=(await client.get(url)).json()['items']
    assert len(plans)==3 and all(p['transaction_id'] is None for p in plans)
