"""Environment configuration (mirrors backend/src/config/env.js)."""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Literal, Optional

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=str(ROOT / ".env"), extra="ignore")

    NODE_ENV: Literal["development", "test", "production"] = "development"
    PORT: int = 4300
    DATABASE_URL: str
    APP_URL: str = "http://localhost:5173"
    CORS_ORIGINS: str = "http://localhost:5173"
    SESSION_TTL_DAYS: int = 14
    COOKIE_SECURE: Optional[Literal["true", "false"]] = None
    SMTP_HOST: Optional[str] = None
    SMTP_PORT: int = 587
    SMTP_USER: Optional[str] = None
    SMTP_PASS: Optional[str] = None
    MAIL_FROM: str = "Subscription Manager <no-reply@example.com>"
    SMTP_FROM: Optional[str] = None
    SETTINGS_ENCRYPTION_KEY: Optional[str] = None
    EMAIL_COMPANY_NAME: Optional[str] = None
    EMAIL_ADDRESS: Optional[str] = None
    RAZORPAY_KEY_ID: Optional[str] = None
    RAZORPAY_KEY_SECRET: Optional[str] = None
    RAZORPAY_WEBHOOK_SECRET: Optional[str] = None
    BASE_PATH: str = ""
    STATIC_DIR: str = "./public"
    UPLOAD_DIR: str = "./uploads"
    MAX_UPLOAD_MB: int = 5

    @field_validator("BASE_PATH")
    @classmethod
    def _base(cls, v: str) -> str:
        return v.strip().rstrip("/")

    @field_validator(
        "COOKIE_SECURE", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SETTINGS_ENCRYPTION_KEY",
        "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "SMTP_FROM",
        "EMAIL_COMPANY_NAME", "EMAIL_ADDRESS", mode="before",
    )
    @classmethod
    def _empty_none(cls, v):
        return None if v == "" else v

    @property
    def sqlalchemy_url(self) -> str:
        u = self.DATABASE_URL
        for p in ("postgresql://", "postgres://"):
            if u.startswith(p):
                return "postgresql+psycopg://" + u[len(p):]
        return u

    @property
    def upload_dir(self) -> Path:
        p = Path(self.UPLOAD_DIR)
        return (p if p.is_absolute() else ROOT / p).resolve()

    @property
    def cors_origins(self) -> list[str]:
        return [s.strip() for s in self.CORS_ORIGINS.split(",") if s.strip()]

    @property
    def is_prod(self) -> bool:
        return self.NODE_ENV == "production"


@lru_cache
def get_settings() -> Settings:
    s = Settings()
    # SMTP_FROM is accepted as an alias for MAIL_FROM
    if s.SMTP_FROM and "MAIL_FROM" not in os.environ and "MAIL_FROM" not in s.model_fields_set:
        s.MAIL_FROM = s.SMTP_FROM
    return s


env = get_settings()
