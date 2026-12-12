import os
import asyncio
import hashlib
import hmac
import json
import time
from types import SimpleNamespace

os.environ["DATABASE_URL"] = "sqlite:////tmp/permissioned-defi-test.db"

from eth_account import Account
from eth_account.messages import encode_defunct
from starlette.requests import Request

from backend import app as api


def use_mock_kyc(monkeypatch):
    for key in ("DIDIT_API_KEY", "DIDIT_WORKFLOW_ID"):
        monkeypatch.delenv(key, raising=False)


def test_mock_kyc_nonce_wallet_proof_and_attestation(monkeypatch):
    use_mock_kyc(monkeypatch)
    api.Base.metadata.drop_all(api.engine)
    api.Base.metadata.create_all(api.engine)
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-key")
    signer = Account.create()
    monkeypatch.setenv("BACKEND_SIGNER_PRIVATE_KEY", signer.key.hex())
    monkeypatch.setenv("CHAIN_ID", "11155111")
    monkeypatch.setenv("HOOK_ADDRESS", "0x1111111111111111111111111111111111111111")
    monkeypatch.setenv("ATTESTATION_TTL_SECONDS", "300")

    wallet = Account.create()
    with api.SessionLocal() as db:
        approved = api.approve_wallet(wallet.address, "test-admin-key", db)
        assert approved["kyc"] == "APPROVED"
        assert api.wallet_status(wallet.address, db)["status"] == "KYC_APPROVED"

        challenge = api.issue_nonce(api.WalletRequest(address=wallet.address), db)
        signature = Account.sign_message(encode_defunct(text=challenge["message"]), wallet.key).signature.hex()
        proof = api.verify_wallet(
            api.VerifyRequest(address=wallet.address, nonce=challenge["nonce"], signature=signature), db
        )
        assert proof["status"] == "VERIFIED"
        assert api.wallet_status(wallet.address, db)["status"] == "VERIFIED"

        # A wallet marked verified cannot use the challenge flow again.
        from fastapi import HTTPException
        try:
            api.verify_wallet(
                api.VerifyRequest(address=wallet.address, nonce=challenge["nonce"], signature=signature), db
            )
        except HTTPException as error:
            assert error.status_code == 403
        else:
            raise AssertionError("verified wallet was allowed to replay its challenge")

        result = api.issue_attestation(api.AttestationRequest(address=wallet.address), db)
        assert result["hook_data"].startswith("0x")
        assert result["chain_id"] == 11155111
        assert result["signer_address"].lower() == signer.address.lower()


def test_wallet_must_be_approved_before_nonce(monkeypatch):
    use_mock_kyc(monkeypatch)
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-key")
    from fastapi import HTTPException
    with api.SessionLocal() as db:
        try:
            api.issue_nonce(api.WalletRequest(address=Account.create().address), db)
        except HTTPException as error:
            assert error.status_code == 403
        else:
            raise AssertionError("unapproved wallet received a nonce")


def test_admin_can_reset_didit_wallet_for_demo_retry(monkeypatch):
    api.Base.metadata.drop_all(api.engine)
    api.Base.metadata.create_all(api.engine)
    monkeypatch.setenv("DIDIT_API_KEY", "didit-test-key")
    monkeypatch.setenv("DIDIT_WORKFLOW_ID", "workflow-test-id")
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-key")
    wallet = Account.create()
    now = api.datetime.now(api.timezone.utc)
    with api.SessionLocal() as db:
        db.add(api.Wallet(address=wallet.address, status="VERIFIED", kyc_approved=True, verified_at=now, updated_at=now))
        db.add(api.DiditSession(session_id="approved-session", address=wallet.address, status="Approved", created_at=now, updated_at=now))
        db.commit()
        assert api.wallet_status(wallet.address, db)["status"] == "VERIFIED"

        from fastapi import HTTPException
        try:
            api.reset_wallet_verification(wallet.address, "wrong-key", db)
        except HTTPException as error:
            assert error.status_code == 401
        else:
            raise AssertionError("reset accepted an invalid admin key")

        result = api.reset_wallet_verification(wallet.address, "test-admin-key", db)
        assert result["status"] == "UNVERIFIED"
        assert api.wallet_status(wallet.address, db)["status"] == "UNVERIFIED"
        assert db.query(api.DiditSession).filter_by(address=wallet.address).count() == 0


def test_wallet_can_sign_to_reset_its_own_demo_verification(monkeypatch):
    api.Base.metadata.drop_all(api.engine)
    api.Base.metadata.create_all(api.engine)
    monkeypatch.setenv("DIDIT_API_KEY", "didit-test-key")
    monkeypatch.setenv("DIDIT_WORKFLOW_ID", "workflow-test-id")
    wallet = Account.create()
    now = api.datetime.now(api.timezone.utc)
    with api.SessionLocal() as db:
        db.add(api.Wallet(address=wallet.address, status="VERIFIED", kyc_approved=True, verified_at=now, updated_at=now))
        db.add(api.DiditSession(session_id="approved-session", address=wallet.address, status="Approved", created_at=now, updated_at=now))
        db.commit()
        challenge = api.issue_reset_nonce(api.WalletRequest(address=wallet.address), db)
        signature = Account.sign_message(encode_defunct(text=challenge["message"]), wallet.key).signature.hex()
        result = api.reset_verification(
            api.ResetRequest(address=wallet.address, nonce=challenge["nonce"], signature=signature), db
        )
        assert result["status"] == "UNVERIFIED"
        assert api.wallet_status(wallet.address, db)["status"] == "UNVERIFIED"
        assert db.query(api.DiditSession).filter_by(address=wallet.address).count() == 0

        from fastapi import HTTPException
        try:
            api.reset_verification(
                api.ResetRequest(address=wallet.address, nonce=challenge["nonce"], signature=signature), db
            )
        except HTTPException as error:
            assert error.status_code == 400
        else:
            raise AssertionError("reset signature was replayable")


def test_didit_session_and_signed_approval_webhook(monkeypatch):
    api.Base.metadata.drop_all(api.engine)
    api.Base.metadata.create_all(api.engine)
    monkeypatch.setenv("DIDIT_API_KEY", "didit-test-key")
    monkeypatch.setenv("DIDIT_WORKFLOW_ID", "workflow-test-id")
    monkeypatch.setenv("DIDIT_WEBHOOK_SECRET", "webhook-test-secret")
    wallet = Account.create()
    with api.SessionLocal() as db:
        challenge = api.issue_nonce(api.WalletRequest(address=wallet.address), db)
        signature = Account.sign_message(encode_defunct(text=challenge["message"]), wallet.key).signature.hex()
        proof = api.verify_wallet(
            api.VerifyRequest(address=wallet.address, nonce=challenge["nonce"], signature=signature), db
        )
        assert proof["status"] == "VERIFIED"
        assert api.wallet_status(wallet.address, db)["status"] == "WALLET_VERIFIED"

    session_id = "didit-session-test"

    def fake_didit_post(url, *, headers, json, timeout):
        assert url == "https://verification.didit.me/v3/session/"
        assert headers["x-api-key"] == "didit-test-key"
        assert json["workflow_id"] == "workflow-test-id"
        assert json["vendor_data"].lower() == wallet.address.lower()
        return SimpleNamespace(
            raise_for_status=lambda: None,
            json=lambda: {"session_id": session_id, "url": "https://verify.didit.me/session/test", "status": "Not Started"},
        )

    monkeypatch.setattr(api.httpx, "post", fake_didit_post)
    with api.SessionLocal() as db:
        started = api.create_didit_session(api.DiditSessionRequest(address=wallet.address), db)
        assert started["session_id"] == session_id
        repeated = api.create_didit_session(api.DiditSessionRequest(address=wallet.address), db)
        assert repeated["session_id"] == session_id
        assert db.query(api.DiditSession).count() == 1

    payload = {
        "event_id": "didit-event-test",
        "webhook_type": "status.updated",
        "timestamp": int(time.time()),
        "created_at": int(time.time()) + 1,
        "session_id": session_id,
        "status": "Approved",
        "vendor_data": wallet.address,
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    signature = hmac.new(b"webhook-test-secret", canonical, hashlib.sha256).hexdigest()
    body = json.dumps(payload).encode()

    async def invoke_webhook():
        delivered = False

        async def receive():
            nonlocal delivered
            if delivered:
                return {"type": "http.request", "body": b"", "more_body": False}
            delivered = True
            return {"type": "http.request", "body": body, "more_body": False}

        request = Request(
            {"type": "http", "method": "POST", "path": "/api/webhooks/didit", "headers": [
                (b"x-timestamp", str(payload["timestamp"]).encode()),
                (b"x-signature-v2", signature.encode()),
                (b"content-type", b"application/json"),
            ]},
            receive,
        )
        with api.SessionLocal() as db:
            return await api.didit_webhook(request, db)

    assert asyncio.run(invoke_webhook()) == {"ok": True}
    with api.SessionLocal() as db:
        assert api.wallet_status(wallet.address, db)["status"] == "VERIFIED"
    assert asyncio.run(invoke_webhook()) == {"ok": True}
