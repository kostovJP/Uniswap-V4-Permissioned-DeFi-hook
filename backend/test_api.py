import os

os.environ["DATABASE_URL"] = "sqlite:////tmp/permissioned-defi-test.db"

from eth_account import Account
from eth_account.messages import encode_defunct

from backend import app as api


def test_mock_kyc_nonce_wallet_proof_and_attestation(monkeypatch):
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
    monkeypatch.setenv("ADMIN_API_KEY", "test-admin-key")
    from fastapi import HTTPException
    with api.SessionLocal() as db:
        try:
            api.issue_nonce(api.WalletRequest(address=Account.create().address), db)
        except HTTPException as error:
            assert error.status_code == 403
        else:
            raise AssertionError("unapproved wallet received a nonce")
