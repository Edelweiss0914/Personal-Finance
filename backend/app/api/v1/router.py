from fastapi import APIRouter
from app.api.v1 import health
from app.api.v1 import accounts
from app.api.v1 import transactions
from app.api.v1 import budgets
from app.api.v1 import cards
from app.api.v1 import subscriptions
from app.api.v1 import purchase_goals
from app.api.v1 import dashboard

router = APIRouter()
router.include_router(health.router, tags=["health"])
router.include_router(dashboard.router)
router.include_router(accounts.router)
router.include_router(transactions.router)
router.include_router(budgets.router)
router.include_router(cards.router)
router.include_router(subscriptions.router)
router.include_router(purchase_goals.router)
