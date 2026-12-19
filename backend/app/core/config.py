from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict
from typing import List


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    DATABASE_URL: str = "postgresql+asyncpg://finance:finance@db:5432/finance"
    CORS_ORIGINS: List[str] = ["http://localhost:3000", "http://localhost"]
    SECRET_KEY: str = "change-me-in-production"
    API_KEY: str = ""  # empty = auth disabled (dev); set in .env for production

    # 소유자 이메일 인증(백업·복원 브라우저 접근). 기본은 꺼짐이며, 아래 값 중 하나라도 비었거나 잘못되면 닫힌다.
    # 설정 방법과 placeholder 는 docs/OWNER-AUTH.md 를 본다. 실제 값은 저장소에 두지 않는다.
    OWNER_AUTH_ENABLED: bool = False
    OWNER_EMAIL: str = ""          # 번호를 받는 고정 소유자 주소(브라우저에서 바꿀 수 없다)
    OWNER_AUTH_ORIGIN: str = ""    # 정규 HTTPS origin 하나. 예: https://finance.example.test
    SMTP_HOST: str = ""
    SMTP_PORT: int = 0
    SMTP_SECURITY: str = ""        # starttls 또는 ssl (평문 fallback 없음)
    SMTP_USER: str = ""
    SMTP_PASSWORD: str = Field(default="", repr=False)
    SMTP_FROM: str = ""


settings = Settings()
