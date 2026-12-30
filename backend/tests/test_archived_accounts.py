"""Archive/reactivate only changes active; synthetic history stays byte-for-byte equivalent."""
import copy
import pytest
from sqlalchemy import select
from app.core.database import Base

async def snapshot(db):
    result={}
    for name,table in sorted(Base.metadata.tables.items()):
        result[name]=[dict(row._mapping) for row in (await db.execute(select(table).order_by(*table.primary_key.columns))).all()]
    return result

@pytest.mark.asyncio
@pytest.mark.parametrize('kind,opening,included',[('checking',10000,True),('card',-5000,False)])
async def test_archive_reactivation_preserves_all_history_and_settings(client,db_session,kind,opening,included):
    r=await client.post('/api/v1/accounts',json={'name':'synthetic history','kind':kind,'opening_balance':opening,'opening_date':'2026-12-01','include_in_spendable':included})
    assert r.status_code==201,r.text
    account_id=r.json()['id']
    r=await client.post('/api/v1/transactions',json={'kind':'expense','amount':1000,'account_id':account_id,'occurred_on':'2026-12-15','request_key':'synthetic-archive'})
    assert r.status_code==201,r.text
    tx_id=r.json()['id']
    before=await snapshot(db_session)
    before_list=(await client.get('/api/v1/accounts')).json()
    original=next(a for a in before_list if a['id']==account_id)
    assert original['balance']==opening-1000
    archived=await client.patch(f'/api/v1/accounts/{account_id}',json={'active':False})
    assert archived.status_code==200
    assert archived.json()['active'] is False
    for params in ({},{'include_inactive':'false'}):
        r=await client.get('/api/v1/accounts',params=params)
        assert r.status_code==200
        assert account_id not in [a['id'] for a in r.json()]
    r=await client.get('/api/v1/accounts',params={'include_inactive':'true'})
    assert r.status_code==200
    listed=next(a for a in r.json() if a['id']==account_id)
    assert listed=={**original,'active':False}
    expected=copy.deepcopy(before)
    next(a for a in expected['accounts'] if a['id']==account_id)['active']=False
    assert await snapshot(db_session)==expected
    assert tx_id in [t['id'] for t in (await client.get('/api/v1/transactions')).json()]
    for _ in range(2):
        r=await client.patch(f'/api/v1/accounts/{account_id}',json={'active':True})
        assert r.status_code==200,r.text
        assert r.json()==original
        assert await snapshot(db_session)==before
    assert (await client.get('/api/v1/accounts')).json()==before_list

@pytest.mark.asyncio
async def test_include_inactive_requires_boolean_and_missing_account_stays_404(client):
    assert (await client.get('/api/v1/accounts',params={'include_inactive':'invalid'})).status_code==422
    assert (await client.patch('/api/v1/accounts/999999',json={'active':True})).status_code==404
