-- The API creates these tables through SQLAlchemy on startup.
-- This file documents the PostgreSQL schema for operators.
CREATE TABLE IF NOT EXISTS wallets (
    address VARCHAR(42) PRIMARY KEY,
    status VARCHAR(16) NOT NULL CHECK (status IN ('VERIFIED', 'UNVERIFIED')),
    kyc_approved BOOLEAN NOT NULL DEFAULT FALSE,
    verified_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallet_nonces (
    id BIGSERIAL PRIMARY KEY,
    address VARCHAR(42) NOT NULL,
    nonce VARCHAR(66) NOT NULL UNIQUE,
    message TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS wallet_nonces_address_created_idx
    ON wallet_nonces (address, created_at DESC);
