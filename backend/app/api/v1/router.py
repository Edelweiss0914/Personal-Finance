from fastapi import APIRouter
from app.api.v1 import health
from app.api.v1 import accounts
from app.api.v1 import transactions
from app.api.v1 import budgets
from app.api.v1 import cards
from app.api.v1 import subscriptions
from app.api.v1 import purchase_goals
from app.api.v1 import dashboard
from app.api.v1 import ingestion
from app.api.v1 import export
from app.api.v1 import categories
from app.api.v1 import purpose_funds
from app.api.v1 import obligations
from app.api.v1 import backups
from app.api.v1 import owner_auth

router = APIRouter()
router.include_router(health.router, tags=["health"])
router.include_router(dashboard.router)
router.include_router(accounts.router)
router.include_router(transactions.router)
router.include_router(budgets.router)
router.include_router(cards.router)
router.include_router(subscriptions.router)
router.include_router(purchase_goals.router)
router.include_router(ingestion.router)
router.include_router(export.router)
router.include_router(categories.router)
router.include_router(purpose_funds.router)
router.include_router(obligations.router)
router.include_router(backups.router)
router.include_router(owner_auth.router)
