"""Mutation entrypoint ordering: no financial SELECT before the shared lock."""
import re
import pytest
import sqlalchemy as sa
from app.api.v1 import budgets
from app.services import account_service, transaction_service

@pytest.mark.asyncio
@pytest.mark.parametrize('method,path,body', [
 ('patch','/api/v1/accounts/999999',{'name':'synthetic'}),
 ('patch','/api/v1/transactions/999999',{'memo':'synthetic'}),
 ('post','/api/v1/budget-periods/999999/close',{}),
 ('post','/api/v1/budget-periods/999999/allocations',{'category_id':1,'allocated':0}),
 ('post','/api/v1/card-statements/999999/payments',{'mode':'link','payment_transaction_id':1}),
])
async def test_lock_precedes_financial_prefetch(client, db_session, monkeypatch, method, path, body):
    locked=False
    reads=[]
    async def lock(db):
        nonlocal locked
        assert db is db_session
        locked=True
    monkeypatch.setattr(account_service,'acquire_financial_lock',lock)
    monkeypatch.setattr(transaction_service,'acquire_financial_lock',lock)
    monkeypatch.setattr(budgets,'acquire_financial_lock',lock)
    engine=(await db_session.connection()).sync_connection.engine
    def observe(conn,cursor,statement,params,context,many):
        if statement.lstrip().upper().startswith('SELECT') and re.search(r'\b(accounts|transactions|budget_periods|card_statements)\b',statement):
            assert locked, statement
            reads.append(statement)
    sa.event.listen(engine,'before_cursor_execute',observe)
    try:
        response=await client.request(method,path,json=body)
        assert response.status_code==404,response.text
        assert locked and reads
    finally:
        sa.event.remove(engine,'before_cursor_execute',observe)
