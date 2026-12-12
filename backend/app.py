from __future__ import annotations

import os
import secrets
import hashlib
import hmac
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dotenv import load_dotenv
from eth_account import Account
from eth_account.messages import encode_defunct
import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, create_engine, inspect, select, text, update
from sqlalchemy.exc import IntegrityError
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


class DiditSession(Base):
    __tablename__ = "didit_sessions"

    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    address: Mapped[str] = mapped_column(ForeignKey("wallets.address"), index=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class DiditWebhookEvent(Base):
    __tablename__ = "didit_webhook_events"

    event_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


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


def _migrate_legacy_didit_schema() -> None:
    # Older iterations stored the hosted verification URL. It contains a session
    # token and is not needed after returning it once to the browser.
    if "didit_sessions" not in inspect(engine).get_table_names():
        return
    columns = {column["name"] for column in inspect(engine).get_columns("didit_sessions")}
    if "verification_url" in columns:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE didit_sessions DROP COLUMN verification_url"))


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


class DiditSessionRequest(BaseModel):
    address: str


class ResetRequest(BaseModel):
    address: str
    nonce: str
    signature: str


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(engine)
    _migrate_legacy_didit_schema()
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


def _didit_mode() -> bool:
    return bool(os.getenv("DIDIT_API_KEY") or os.getenv("DIDIT_WORKFLOW_ID"))


def _latest_didit_session(db: Session, address: str) -> DiditSession | None:
    return db.scalar(
        select(DiditSession)
        .where(DiditSession.address == address)
        .order_by(DiditSession.created_at.desc())
        .limit(1)
    )


def _is_kyc_approved(db: Session, wallet: Wallet) -> bool:
    if _didit_mode():
        latest = _latest_didit_session(db, wallet.address)
        return latest is not None and latest.status == "Approved"
    return wallet.kyc_approved


def _reset_verification_state(db: Session, wallet: Wallet) -> None:
    now = datetime.now(timezone.utc)
    wallet.status = "UNVERIFIED"
    wallet.kyc_approved = False
    wallet.verified_at = None
    wallet.updated_at = now
    db.execute(
        update(WalletNonce)
        .where(WalletNonce.address == wallet.address, WalletNonce.used_at.is_(None))
        .values(used_at=now)
    )
    # Unlink old sessions so delayed callbacks cannot restore local approval.
    # Webhook audit rows remain available for debugging.
    db.query(DiditSession).filter(DiditSession.address == wallet.address).delete(synchronize_session=False)


def _canonicalize_didit_json(value):
    """Match Didit's V2 canonical JSON, including whole-valued float handling."""
    if isinstance(value, dict):
        return {key: _canonicalize_didit_json(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_canonicalize_didit_json(item) for item in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def _valid_didit_signature(body: bytes, payload: dict, timestamp: str | None, headers) -> bool:
    secret = os.getenv("DIDIT_WEBHOOK_SECRET")
    if not secret or not timestamp:
        return False
    try:
        sent_at = int(timestamp)
    except ValueError:
        return False
    if abs(int(time.time()) - sent_at) > 300:
        return False

    signatures = []
    for name in ("x-signature-v2", "x-signature-v2-previous"):
        value = headers.get(name)
        if value:
            signatures.append((value, "v2"))
    # Raw-body signature remains a full-payload fallback during V2 rollout.
    for name in ("x-signature", "x-signature-previous"):
        value = headers.get(name)
        if value:
            signatures.append((value, "raw"))

    for supplied, variant in signatures:
        if variant == "v2":
            canonical = json.dumps(
                _canonicalize_didit_json(payload),
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=False,
            ).encode("utf-8")
        else:
            canonical = body
        expected = hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()
        if hmac.compare_digest(expected.lower(), supplied.strip().lower()):
            return True
    return False


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/status/{address}")
def wallet_status(address: str, db: Session = Depends(get_db)) -> dict[str, str]:
    address = normalized_address(address)
    wallet = db.get(Wallet, address)
    if wallet is None:
        return {"address": address, "status": "UNVERIFIED", "provider": "didit" if _didit_mode() else "mock"}
    latest = _latest_didit_session(db, address) if _didit_mode() else None
    if latest and latest.status != "Approved":
        state = "WALLET_VERIFIED" if wallet.status == "VERIFIED" else "KYC_" + latest.status.upper().replace(" ", "_")
        return {"address": address, "status": state, "didit_status": latest.status, "provider": "didit"}
    if wallet.status == "VERIFIED" and _is_kyc_approved(db, wallet):
        state = "VERIFIED"
    elif _didit_mode() and wallet.status == "VERIFIED":
        state = "WALLET_VERIFIED"
    elif _is_kyc_approved(db, wallet):
        state = "KYC_APPROVED"
    else:
        state = "UNVERIFIED"
    response = {"address": address, "status": state, "provider": "didit" if _didit_mode() else "mock"}
    if latest:
        response["didit_status"] = latest.status
    return response


@app.post("/api/admin/approve/{address}")
def approve_wallet(
    address: str,
    x_admin_api_key: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    if _didit_mode():
        raise HTTPException(status_code=410, detail="Manual KYC approval is disabled while Didit is configured")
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


@app.post("/api/admin/reset/{address}")
def reset_wallet_verification(
    address: str,
    x_admin_api_key: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    """Clear this prototype's local KYC and wallet-verification state for a demo retry."""
    expected = os.getenv("ADMIN_API_KEY")
    if not expected:
        raise HTTPException(status_code=503, detail="Admin reset is disabled")
    if not x_admin_api_key or not secrets.compare_digest(x_admin_api_key, expected):
        raise HTTPException(status_code=401, detail="Invalid admin API key")

    address = normalized_address(address)
    wallet = db.get(Wallet, address)
    if wallet is None:
        raise HTTPException(status_code=404, detail="Wallet has no local verification state")

    _reset_verification_state(db, wallet)
    db.commit()
    return {"address": address, "status": "UNVERIFIED", "reset": "true"}


@app.post("/api/demo/reset/nonce")
def issue_reset_nonce(request: WalletRequest, db: Session = Depends(get_db)) -> dict[str, str | int]:
    address = normalized_address(request.address)
    if db.get(Wallet, address) is None:
        raise HTTPException(status_code=404, detail="Wallet has no local verification state")
    now = datetime.now(timezone.utc)
    nonce = "0x" + secrets.token_hex(32)
    message = f"Permissioned DeFi demo verification reset\nAddress: {address}\nNonce: {nonce}"
    db.add(WalletNonce(
        address=address,
        nonce=nonce,
        message=message,
        expires_at=now + timedelta(minutes=5),
        created_at=now,
    ))
    db.commit()
    return {"address": address, "nonce": nonce, "message": message, "expires_in": 300}


@app.post("/api/demo/reset")
def reset_verification(request: ResetRequest, db: Session = Depends(get_db)) -> dict[str, str]:
    address = normalized_address(request.address)
    wallet = db.get(Wallet, address)
    if wallet is None:
        raise HTTPException(status_code=404, detail="Wallet has no local verification state")
    challenge = db.scalar(select(WalletNonce).where(
        WalletNonce.address == address,
        WalletNonce.nonce == request.nonce,
        WalletNonce.used_at.is_(None),
    ))
    now = datetime.now(timezone.utc)
    if challenge is None or _utc(challenge.expires_at) <= now:
        raise HTTPException(status_code=400, detail="Reset challenge is invalid, expired, or already used")
    try:
        recovered = Account.recover_message(encode_defunct(text=challenge.message), signature=request.signature)
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Invalid wallet signature") from None
    if recovered.lower() != address.lower():
        raise HTTPException(status_code=401, detail="Signature does not match wallet")

    result = db.execute(
        update(WalletNonce)
        .where(WalletNonce.id == challenge.id, WalletNonce.used_at.is_(None), WalletNonce.expires_at > now)
        .values(used_at=now)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=400, detail="Reset challenge is invalid, expired, or already used")
    _reset_verification_state(db, wallet)
    db.commit()
    return {"address": address, "status": "UNVERIFIED", "reset": "true"}


@app.post("/api/kyc/session")
def create_didit_session(request: DiditSessionRequest, db: Session = Depends(get_db)) -> dict[str, str]:
    api_key = os.getenv("DIDIT_API_KEY")
    workflow_id = os.getenv("DIDIT_WORKFLOW_ID")
    if not api_key or not workflow_id:
        raise HTTPException(status_code=503, detail="Didit API key and workflow ID must be configured")

    address = normalized_address(request.address)
    now = datetime.now(timezone.utc)
    provider_time = now.replace(microsecond=0)
    wallet = db.get(Wallet, address)
    if wallet is None or wallet.status != "VERIFIED":
        raise HTTPException(status_code=403, detail="Prove wallet ownership before starting Didit verification")

    payload = {"workflow_id": workflow_id, "vendor_data": address}
    callback = os.getenv("DIDIT_CALLBACK_URL")
    if callback:
        payload["callback"] = callback

    try:
        response = httpx.post(
            "https://verification.didit.me/v3/session/",
            headers={"x-api-key": api_key, "Content-Type": "application/json"},
            json=payload,
            timeout=20.0,
        )
        response.raise_for_status()
        data = response.json()
    except (httpx.HTTPError, ValueError):
        db.rollback()
        raise HTTPException(status_code=502, detail="Could not create a Didit verification session") from None

    session_id = data.get("session_id")
    verification_url = data.get("url")
    if not isinstance(session_id, str) or not isinstance(verification_url, str):
        db.rollback()
        raise HTTPException(status_code=502, detail="Didit returned an incomplete verification session")

    session = db.get(DiditSession, session_id)
    if session is not None:
        if session.address.lower() != address.lower():
            db.rollback()
            raise HTTPException(status_code=409, detail="Didit returned a session linked to another wallet")
        # Didit may return the same active session for repeated vendor_data.
        # Keep webhook status as the source of truth and return the hosted URL again.
        status = session.status
    else:
        status = str(data.get("status") or "Not Started")
        wallet.kyc_approved = False
        wallet.updated_at = now
        db.add(
            DiditSession(
                session_id=session_id,
                address=address,
                status=status,
                created_at=provider_time,
                updated_at=provider_time,
            )
        )
    try:
        db.commit()
    except IntegrityError:
        # Concurrent starts can race on the same provider-issued session ID.
        db.rollback()
        session = db.get(DiditSession, session_id)
        if session is None or session.address.lower() != address.lower():
            raise HTTPException(status_code=409, detail="Didit session could not be linked to this wallet") from None
        status = session.status
    return {"session_id": session_id, "url": verification_url, "status": status}


@app.post("/api/webhooks/didit")
async def didit_webhook(request: Request, db: Session = Depends(get_db)) -> dict[str, bool]:
    body = await request.body()
    try:
        payload = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise HTTPException(status_code=400, detail="Invalid webhook JSON") from None
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Invalid webhook payload")
    if not _valid_didit_signature(body, payload, request.headers.get("x-timestamp"), request.headers):
        raise HTTPException(status_code=401, detail="Invalid Didit webhook signature")
    if request.headers.get("x-didit-test-webhook", "").lower() == "true":
        return {"ok": True}

    event_id = payload.get("event_id")
    session_id = payload.get("session_id")
    if not isinstance(event_id, str) or not isinstance(session_id, str):
        raise HTTPException(status_code=400, detail="Webhook is missing its event or session ID")
    if db.get(DiditWebhookEvent, event_id) is not None:
        return {"ok": True}

    session = db.get(DiditSession, session_id)
    if session is None:
        # A valid but unknown event is acknowledged to prevent futile provider retries.
        return {"ok": True}

    now = datetime.now(timezone.utc)
    event_type = payload.get("webhook_type")
    if event_type == "status.updated":
        new_status = str(payload.get("status") or "Unknown")
        event_created = payload.get("created_at")
        try:
            event_updated_at = datetime.fromtimestamp(float(event_created), timezone.utc) if event_created is not None else now
        except (TypeError, ValueError, OverflowError):
            event_updated_at = now
        if _utc(session.updated_at) <= event_updated_at:
            session.status = new_status
            session.updated_at = event_updated_at
            wallet = db.get(Wallet, session.address)
            latest = _latest_didit_session(db, session.address)
            if wallet and latest and latest.session_id == session_id:
                approved = new_status == "Approved"
                wallet.kyc_approved = approved
                wallet.updated_at = now

    db.add(DiditWebhookEvent(event_id=event_id, session_id=session_id, received_at=now))
    db.commit()
    return {"ok": True}


@app.post("/api/nonce")
def issue_nonce(request: WalletRequest, db: Session = Depends(get_db)) -> dict[str, str | int]:
    address = normalized_address(request.address)
    wallet = db.get(Wallet, address)
    didit_mode = _didit_mode()
    if wallet is None and didit_mode:
        wallet = Wallet(address=address, status="UNVERIFIED", kyc_approved=False, updated_at=datetime.now(timezone.utc))
        db.add(wallet)
        db.flush()
    eligible = wallet is not None and wallet.status == "UNVERIFIED" and (didit_mode or _is_kyc_approved(db, wallet))
    if not eligible:
        raise HTTPException(status_code=403, detail="Wallet has not completed KYC or is not eligible for wallet verification")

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
    didit_mode = _didit_mode()
    eligible = wallet is not None and wallet.status == "UNVERIFIED" and (didit_mode or _is_kyc_approved(db, wallet))
    if not eligible:
        raise HTTPException(status_code=403, detail="Wallet has not completed KYC or is not eligible for wallet verification")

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
    if wallet is None or wallet.status != "VERIFIED" or not _is_kyc_approved(db, wallet):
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
