"""Date-only PATCH contract on synthetic SQLite data."""
import pytest

@pytest.mark.asyncio
@pytest.mark.parametrize('route,field,body,unchanged', [
    ('subscriptions', 'next_due', {'name':'synthetic subscription','expected_amount':1000,'note':'keep'}, {'expected_amount':1000,'note':'keep','active':True}),
    ('purchase-goals', 'target_date', {'name':'synthetic goal','price':2000,'priority':1,'note':'keep'}, {'name':'synthetic goal','price':2000,'priority':1,'note':'keep','status':'wishlist'}),
    ('obligations', 'due_date', {'description':'synthetic obligation','remaining_amount':3000}, {'description':'synthetic obligation','remaining_amount':3000,'settled':False}),
])
async def test_date_clear_omit_set_and_other_nulls_preserve_fields(client, route, field, body, unchanged):
    if route=='obligations':
        r=await client.post('/api/v1/accounts',json={'name':'synthetic','kind':'checking','opening_balance':10000,'opening_date':'2028-02-01'})
        assert r.status_code==201,r.text
        body={**body,'account_id':r.json()['id']}
    url='/api/v1/'+route
    r=await client.post(url,json={**body,field:'2028-02-29'})
    assert r.status_code==201,r.text
    item_id=r.json()['id']
    item_url=f'{url}/{item_id}'
    for payload,expected in [({},'2028-02-29'),({field:None},None),({},None),({field:'2028-03-01'},'2028-03-01'),({field:None,**{k:None for k in unchanged}},None)]:
        r=await client.patch(item_url,json=payload)
        assert r.status_code==200,r.text
        assert r.json()[field]==expected
        for key,value in unchanged.items():assert r.json()[key]==value
        r=await client.get(url)
        assert r.status_code==200,r.text
        saved=next(x for x in r.json() if x['id']==item_id)
        assert saved[field]==expected
        for key,value in unchanged.items():assert saved[key]==value
    for invalid in ['not-a-date','2027-02-29','']:
        r=await client.patch(item_url,json={field:invalid})
        assert r.status_code==422,r.text
        saved=next(x for x in (await client.get(url)).json() if x['id']==item_id)
        assert saved[field] is None
    assert (await client.patch(f'{url}/999999',json={field:None})).status_code==404
