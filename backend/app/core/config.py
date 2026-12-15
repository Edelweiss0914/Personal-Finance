from pydantic_settings import BaseSettings, SettingsConfigDict
from typing import List


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    DATABASE_URL: str = "postgresql+asyncpg://finance:finance@db:5432/finance"
    CORS_ORIGINS: List[str] = ["http://localhost:3000", "http://localhost"]
    SECRET_KEY: str = "change-me-in-production"
    API_KEY: str = ""  # empty = auth disabled (dev); set in .env for production


settings = Settings()
