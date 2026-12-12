# Uniswap v4 Hook Template

## Permissioned DeFi demo

This repository contains a `beforeSwap` compliance hook, a FastAPI attestation service, and a small browser client. The backend can use Didit's hosted identity verification flow; an administrator-controlled mock approval remains available when Didit is not configured. The prototype is unaudited and is for Sepolia testing only.

### Backend

Create a PostgreSQL database, copy `backend/.env.example` to `backend/.env` if one does not already exist, and set a fresh backend signing key, `DATABASE_URL`, and the deployed hook address. Existing `.env` files should be updated without overwriting their other local settings. The API creates its tables at startup; `backend/schema.sql` documents them.

To use Didit, create a sandbox application and publish a KYC workflow in the Didit console. Set `DIDIT_API_KEY`, `DIDIT_WORKFLOW_ID`, and `DIDIT_WEBHOOK_SECRET` in `backend/.env`. Register an HTTPS webhook destination for `status.updated` at `/api/webhooks/didit`; use a public HTTPS tunnel during local development. Configure the optional `DIDIT_CALLBACK_URL` to return the hosted flow to the frontend. The user first signs a wallet ownership challenge, then completes the hosted Didit flow. A signed Didit webhook updates KYC status; the browser callback is not treated as proof of approval. When Didit credentials are configured, manual mock-KYC approval is disabled.

```bash
backend/.venv/bin/pip install -r backend/requirements-dev.txt
cd backend
../backend/.venv/bin/uvicorn app:app --reload
```

With Didit configured, users start verification from the frontend and complete the hosted flow. For mock mode only, approve a demo wallet from a trusted local shell:

```bash
curl -X POST http://127.0.0.1:8000/api/admin/approve/<wallet-address> \
  -H "X-Admin-API-Key: <ADMIN_API_KEY>"
```

For a demo retry, the connected wallet can use **Reset demo verification** in the frontend and sign a one-time reset message. The backend verifies wallet ownership; no admin secret is exposed to the browser. A trusted local operator can also reset a wallet from the shell with the admin endpoint:

```bash
curl -X POST http://127.0.0.1:8000/api/admin/reset/<wallet-address> \
  -H "X-Admin-API-Key: <ADMIN_API_KEY>"
```

The reset clears the local wallet approval, wallet proof, pending nonce, and linked Didit session so an old delayed webhook cannot restore the local approval. Then sign a fresh ownership message and start Didit again. Any attestation already issued remains usable until its signed expiry; the default lifetime is five minutes. This is a local prototype reset and does not erase identity records from Didit or revoke an already issued on-chain-compatible attestation.

In Didit mode, the wallet signs a one-time challenge before starting KYC, then requests an attestation after Didit approves the session. In mock mode, an admin first approves the wallet. The API stores Didit session status and challenge metadata only; it does not store KYC documents.

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Set the token addresses and pool parameters to an initialized Sepolia pool using the deployed hook. The Sepolia Hookmate router address is selected by the checked-in address map; the deploy preflight checks that it has code and answers `msgSender()`. The swap still requires the hook owner to trust that router.

### Sepolia deployment

Copy `.env.example` to `.env` if needed. Set `TRUSTED_SIGNER_ADDRESS` to the address derived from the backend signer key and provide deployed Sepolia token addresses for `TOKEN0_ADDRESS` and `TOKEN1_ADDRESS` before pool setup. Do not commit either real `.env` file. Use an encrypted Foundry keystore for the deployer.

Run a simulation first and inspect its chain ID, Pool Manager, router, and predicted hook address:

```bash
forge script script/00_DeployHook.s.sol --rpc-url https://rpc.sepolia.ethpandaops.io --account deployer --sender <owner-address> --gas-estimate-multiplier 700
```

The deployment script rejects non-Sepolia chains, a mismatched Pool Manager, and routers without code or `msgSender()`. Add `--broadcast` only after reviewing the simulation and confirming the signer, owner, and funds. After deployment, set `HOOK_ADDRESS` in both local env files. Trust the router with the owner account using:

```bash
forge script script/04_TrustRouter.s.sol --rpc-url https://rpc.sepolia.ethpandaops.io --account deployer --sender <owner-address> --gas-estimate-multiplier 300
```

Add `--broadcast` to send the router-trust transaction. Then initialize the pool using real token addresses. Pool initialization and router trust are on-chain transactions.

### Tests

```bash
forge build
forge test -vv
backend/.venv/bin/python -m pytest backend/test_api.py -q
```

**A template for writing Uniswap v4 Hooks 🦄**

### Get Started

This template provides a starting point for writing Uniswap v4 Hooks, including a simple example and preconfigured test environment. Start by creating a new repository using the "Use this template" button at the top right of this page. Alternatively you can also click this link:

[![Use this Template](https://img.shields.io/badge/Use%20this%20Template-101010?style=for-the-badge&logo=github)](https://github.com/uniswapfoundation/v4-template/generate)

1. The example hook [Counter.sol](src/Counter.sol) demonstrates the `beforeSwap()` and `afterSwap()` hooks
2. The test template [Counter.t.sol](test/Counter.t.sol) preconfigures the v4 pool manager, test tokens, and test liquidity.

<details>
<summary>Updating to v4-template:latest</summary>

This template is actively maintained -- you can update the v4 dependencies, scripts, and helpers:

```bash
git remote add template https://github.com/uniswapfoundation/v4-template
git fetch template
git merge template/main <BRANCH> --allow-unrelated-histories
```

</details>

### Requirements

This template is designed to work with Foundry (stable). If you are using Foundry Nightly, you may encounter compatibility issues. You can update your Foundry installation to the latest stable version by running:

```
foundryup
```

To set up the project, run the following commands in your terminal to install dependencies and run the tests:

```
forge install
forge test
```

### Local Development

Other than writing unit tests (recommended!), you can only deploy & test hooks on [anvil](https://book.getfoundry.sh/anvil/) locally. Scripts are available in the `script/` directory, which can be used to deploy hooks, create pools, provide liquidity and swap tokens. The scripts support both local `anvil` environment as well as running them directly on a production network.

### Executing locally with using **Anvil**:

1. Start Anvil (or fork a specific chain using anvil):

```bash
anvil
```

or

```bash
anvil --fork-url <YOUR_RPC_URL>
```

2. Execute scripts:

```bash
forge script script/00_DeployHook.s.sol \
    --rpc-url http://localhost:8545 \
    --private-key <PRIVATE_KEY> \
    --broadcast
```

### Using **RPC URLs** (actual transactions):

:::info
It is best to not store your private key even in .env or enter it directly in the command line. Instead use the `--account` flag to select your private key from your keystore.
:::

### Follow these steps if you have not stored your private key in the keystore:

<details>

1. Add your private key to the keystore:

```bash
cast wallet import <SET_A_NAME_FOR_KEY> --interactive
```

2. You will prompted to enter your private key and set a password, fill and press enter:

```
Enter private key: <YOUR_PRIVATE_KEY>
Enter keystore password: <SET_NEW_PASSWORD>
```

You should see this:

```
`<YOUR_WALLET_PRIVATE_KEY_NAME>` keystore was saved successfully. Address: <YOUR_WALLET_ADDRESS>
```

::: warning
Use `history -c` to clear your command history.
:::

</details>

1. Execute scripts:

```bash
forge script script/00_DeployHook.s.sol \
    --rpc-url <YOUR_RPC_URL> \
    --account <YOUR_WALLET_PRIVATE_KEY_NAME> \
    --sender <YOUR_WALLET_ADDRESS> \
    --broadcast
```

You will prompted to enter your wallet password, fill and press enter:

```
Enter keystore password: <YOUR_PASSWORD>
```

### Key Modifications to note:

1. Update the `token0` and `token1` addresses in the `BaseScript.sol` file to match the tokens you want to use in the network of your choice for sepolia and mainnet deployments.
2. Update the `token0Amount` and `token1Amount` in the `CreatePoolAndAddLiquidity.s.sol` file to match the amount of tokens you want to provide liquidity with.
3. Update the `token0Amount` and `token1Amount` in the `AddLiquidity.s.sol` file to match the amount of tokens you want to provide liquidity with.
4. Update the `amountIn` and `amountOutMin` in the `Swap.s.sol` file to match the amount of tokens you want to swap.

### Verifying the hook contract

```bash
forge verify-contract \
  --rpc-url <URL> \
  --chain <CHAIN_NAME_OR_ID> \
  # Generally etherscan
  --verifier <Verification_Provider> \
  # Use --etherscan-api-key <ETHERSCAN_API_KEY> if you are using etherscan
  --verifier-api-key <Verification_Provider_API_KEY> \
  --constructor-args <ABI_ENCODED_ARGS> \
  --num-of-optimizations <OPTIMIZER_RUNS> \
  <Contract_Address> \
  <path/to/Contract.sol:ContractName>
  --watch
```

### Troubleshooting

<details>

#### Permission Denied

When installing dependencies with `forge install`, Github may throw a `Permission Denied` error

Typically caused by missing Github SSH keys, and can be resolved by following the steps [here](https://docs.github.com/en/github/authenticating-to-github/connecting-to-github-with-ssh)

Or [adding the keys to your ssh-agent](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/generating-a-new-ssh-key-and-adding-it-to-the-ssh-agent#adding-your-ssh-key-to-the-ssh-agent), if you have already uploaded SSH keys

#### Anvil fork test failures

Some versions of Foundry may limit contract code size to ~25kb, which could prevent local tests to fail. You can resolve this by setting the `code-size-limit` flag

```
anvil --code-size-limit 40000
```

#### Hook deployment failures

Hook deployment failures are caused by incorrect flags or incorrect salt mining

1. Verify the flags are in agreement:
   - `getHookCalls()` returns the correct flags
   - `flags` provided to `HookMiner.find(...)`
2. Verify salt mining is correct:
   - In **forge test**: the _deployer_ for: `new Hook{salt: salt}(...)` and `HookMiner.find(deployer, ...)` are the same. This will be `address(this)`. If using `vm.prank`, the deployer will be the pranking address
   - In **forge script**: the deployer must be the CREATE2 Proxy: `0x4e59b44847b379578588920cA78FbF26c0B4956C`
     - If anvil does not have the CREATE2 deployer, your foundry may be out of date. You can update it with `foundryup`

</details>

### Additional Resources

- [Uniswap v4 docs](https://docs.uniswap.org/contracts/v4/overview)
- [v4-periphery](https://github.com/uniswap/v4-periphery)
- [v4-core](https://github.com/uniswap/v4-core)
- [v4-by-example](https://v4-by-example.org)
