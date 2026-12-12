from __future__ import annotations

import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dotenv import load_dotenv
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, create_engine, select, update
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker
from web3 import Web3

try:
    from .attestation import build_hook_data
except ImportError:  # supports `uvicorn app:app` from the backend directory
    from attestation import build_hook_data


load_dotenv(Path(__file__).resolve().parent / ".env")


class Base(DeclarativeBase):
    pass


class Wallet(Base):
    __tablename__ = "wallets"

    address: Mapped[str] = mapped_column(String(42), primary_key=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="UNVERIFIED")
    kyc_approved: Mapped[bool] = mapped_column(nullable=False, default=False)
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class WalletNonce(Base):
    __tablename__ = "wallet_nonces"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    address: Mapped[str] = mapped_column(ForeignKey("wallets.address"), index=True)
    nonce: Mapped[str] = mapped_column(String(66), unique=True, nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


def _database_url() -> str:
    value = os.getenv("DATABASE_URL", "")
    if value.startswith("postgres://"):
        value = value.replace("postgres://", "postgresql+psycopg://", 1)
    elif value.startswith("postgresql://"):
        value = value.replace("postgresql://", "postgresql+psycopg://", 1)
    if not value:
        raise RuntimeError("DATABASE_URL must be set")
    return value


engine = create_engine(_database_url(), pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


def get_db():
    with SessionLocal() as db:
        yield db


class WalletRequest(BaseModel):
    address: str


class VerifyRequest(BaseModel):
    address: str
    nonce: str
    signature: str


class AttestationRequest(BaseModel):
    address: str


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(engine)
    yield


app = FastAPI(title="Permissioned DeFi API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in os.getenv("FRONTEND_ORIGINS", "http://127.0.0.1:5173,http://localhost:5173").split(",")],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-Admin-API-Key"],
)


def normalized_address(address: str) -> str:
    if not Web3.is_address(address):
        raise HTTPException(status_code=422, detail="Invalid wallet address")
    return Web3.to_checksum_address(address)


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/status/{address}")
def wallet_status(address: str, db: Session = Depends(get_db)) -> dict[str, str]:
    address = normalized_address(address)
    wallet = db.get(Wallet, address)
    if wallet is None:
        return {"address": address, "status": "UNVERIFIED"}
    if wallet.status == "VERIFIED":
        state = "VERIFIED"
    elif wallet.kyc_approved:
        state = "KYC_APPROVED"
    else:
        state = "UNVERIFIED"
    return {"address": address, "status": state}


@app.post("/api/admin/approve/{address}")
def approve_wallet(
    address: str,
    x_admin_api_key: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    expected = os.getenv("ADMIN_API_KEY")
    if not expected:
        raise HTTPException(status_code=503, detail="Mock KYC admin approval is disabled")
    if not x_admin_api_key or not secrets.compare_digest(x_admin_api_key, expected):
        raise HTTPException(status_code=401, detail="Invalid admin API key")

    wallet = normalized_address(address)
    record = db.get(Wallet, wallet)
    now = datetime.now(timezone.utc)
    if record is None:
        record = Wallet(address=wallet, status="UNVERIFIED", updated_at=now)
        db.add(record)
    record.status = "UNVERIFIED"  # approval permits wallet proof; it does not verify ownership
    record.kyc_approved = True
    record.verified_at = None
    record.updated_at = now
    db.commit()
    return {"address": wallet, "kyc": "APPROVED", "wallet": "UNVERIFIED"}


@app.post("/api/nonce")
def issue_nonce(request: WalletRequest, db: Session = Depends(get_db)) -> dict[str, str | int]:
    address = normalized_address(request.address)
    wallet = db.get(Wallet, address)
    if wallet is None or not wallet.kyc_approved or wallet.status != "UNVERIFIED":
        raise HTTPException(status_code=403, detail="Wallet is not approved for mock KYC")

    now = datetime.now(timezone.utc)
    nonce = "0x" + secrets.token_hex(32)
    message = f"Permissioned DeFi wallet verification\nAddress: {address}\nNonce: {nonce}"
    db.add(
        WalletNonce(
            address=address,
            nonce=nonce,
            message=message,
            expires_at=now + timedelta(minutes=5),
            created_at=now,
        )
    )
    db.commit()
    return {"address": address, "nonce": nonce, "message": message, "expires_in": 300}


@app.post("/api/verify")
def verify_wallet(request: VerifyRequest, db: Session = Depends(get_db)) -> dict[str, str]:
    address = normalized_address(request.address)
    wallet = db.get(Wallet, address)
    if wallet is None or not wallet.kyc_approved or wallet.status != "UNVERIFIED":
        raise HTTPException(status_code=403, detail="Wallet is not approved for mock KYC")

    challenge = db.scalar(
        select(WalletNonce).where(
            WalletNonce.address == address,
            WalletNonce.nonce == request.nonce,
            WalletNonce.used_at.is_(None),
        )
    )
    now = datetime.now(timezone.utc)
    if challenge is None or _utc(challenge.expires_at) <= now:
        raise HTTPException(status_code=400, detail="Nonce is invalid, expired, or already used")

    try:
        recovered = Account.recover_message(encode_defunct(text=challenge.message), signature=request.signature)
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Invalid wallet signature") from None
    if recovered.lower() != address.lower():
        raise HTTPException(status_code=401, detail="Signature does not match wallet")

    # A conditional update makes a challenge single-use even under concurrent requests.
    result = db.execute(
        update(WalletNonce)
        .where(
            WalletNonce.id == challenge.id,
            WalletNonce.used_at.is_(None),
            WalletNonce.expires_at > now,
        )
        .values(used_at=now)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=400, detail="Nonce is invalid, expired, or already used")

    wallet.status = "VERIFIED"
    wallet.verified_at = now
    wallet.updated_at = now
    db.commit()
    return {"address": address, "status": "VERIFIED"}


@app.post("/api/attestation")
def issue_attestation(request: AttestationRequest, db: Session = Depends(get_db)) -> dict[str, str | int]:
    address = normalized_address(request.address)
    wallet = db.get(Wallet, address)
    if wallet is None or wallet.status != "VERIFIED":
        raise HTTPException(status_code=403, detail="Wallet is not verified")

    private_key = os.getenv("BACKEND_SIGNER_PRIVATE_KEY")
    hook_address = os.getenv("HOOK_ADDRESS")
    try:
        chain_id = int(os.environ["CHAIN_ID"])
        signer = Account.from_key(private_key) if private_key else None
        ttl = max(1, min(int(os.getenv("ATTESTATION_TTL_SECONDS", "300")), 3600))
    except (KeyError, ValueError):
        raise HTTPException(status_code=503, detail="Attestation signer configuration is invalid") from None
    if signer is None or not hook_address or not Web3.is_address(hook_address):
        raise HTTPException(status_code=503, detail="Attestation signer configuration is incomplete")
    expires_at = int(datetime.now(timezone.utc).timestamp()) + ttl
    hook_data = build_hook_data(private_key, address, expires_at, chain_id, hook_address)
    return {
        "address": address,
        "expires_at": expires_at,
        "hook_data": "0x" + hook_data.hex(),
        "chain_id": chain_id,
        "hook_address": Web3.to_checksum_address(hook_address),
        "signer_address": signer.address,
    }
