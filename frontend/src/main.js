import { BrowserProvider, Contract, Interface, MaxUint256, isAddress, parseUnits } from 'ethers';
import './style.css';

const API = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000';
const SEPOLIA_ID = 11155111n;
const SEPOLIA_CHAIN_HEX = '0xaa36a7';
const SEPOLIA_READ_RPC = import.meta.env.VITE_SEPOLIA_READ_RPC || 'https://ethereum-sepolia-rpc.publicnode.com';
const SEPOLIA_ROUTER = '0xf13D190e9117920c703d79B5F33732e10049b115';
const LAST_SUCCESSFUL_SWAP_KEY = 'permissioned-swap:last-successful-swap';
const ERC20 = [
  'function decimals() view returns (uint8)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 value) returns (bool)',
];
const ROUTER = new Interface([
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,bool zeroForOne,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bytes hookData,address receiver,uint256 deadline) payable returns (int256)',
]);

let provider;
let signer;
let walletAddress;
let onSepolia = false;
let providerName = 'Browser wallet';
let ownershipVerified = false;
let kycVerified = false;
let kycProvider = 'didit';
let diditStatus;
let attestation;
let attestationExpired = false;
let attestationError;
let swapErrorMessage;
let swapCompleted = false;
let swapInProgress = false;
let pendingSwapAddress;
let toastTimeout;

const $ = (id) => document.getElementById(id);
const activeAttestation = () => Boolean(attestation && Number(attestation.expires_at) > Math.floor(Date.now() / 1000));

function setPill(element, text, state = 'muted') {
  element.textContent = text;
  element.className = `state-pill ${state}-pill`;
}

function setIndicator(id, state) {
  const element = $(id);
  element.className = `status-dot ${state}-dot`;
}

function notify(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => { toast.hidden = true; }, 2600);
}

function setBusy(button, busy, busyLabel = 'Working…') {
  if (busy) {
    button.dataset.previousLabel = button.textContent;
    button.textContent = busyLabel;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  } else {
    button.textContent = button.dataset.previousLabel || button.textContent;
    delete button.dataset.previousLabel;
    button.removeAttribute('aria-busy');
  }
}

function saveSuccessfulSwap(address, hash) {
  try {
    localStorage.setItem(LAST_SUCCESSFUL_SWAP_KEY, JSON.stringify({ address: address.toLowerCase(), hash, savedAt: Date.now() }));
  } catch (error) {
    console.warn('Could not save the successful swap status in this browser.', error);
  }
}

function restoreSuccessfulSwap(address) {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SUCCESSFUL_SWAP_KEY) || 'null');
    if (!saved || saved.address !== address.toLowerCase() || !/^0x[0-9a-fA-F]{64}$/.test(saved.hash || '')) return false;
    lastTransaction = { hash: saved.hash };
    lastTransactionType = 'Swap transaction';
    lastTransactionConfirmed = true;
    $('transactionResult').hidden = false;
    $('transactionMessage').textContent = 'Swap transaction confirmed';
    $('transactionHash').textContent = saved.hash;
    $('transactionDot').className = 'status-dot success-dot';
    swapCompleted = true;
    return true;
  } catch (error) {
    console.warn('Could not restore the successful swap status from this browser.', error);
    return false;
  }
}

function friendlyError(error, context = 'request') {
  console.error(`[${context}]`, error);
  const nestedError = error?.error || error?.info?.error || error?.cause;
  const errorCode = error?.code ?? nestedError?.code;
  const detail = [error?.shortMessage, error?.reason, error?.message, nestedError?.shortMessage, nestedError?.reason, nestedError?.message]
    .filter(Boolean).join(' ');
  if (errorCode === 4001 || errorCode === 'ACTION_REJECTED' || /user rejected|user denied|request rejected/i.test(detail)) {
    return context === 'reset' ? 'You canceled the reset signature.'
      : context === 'ownership' ? 'You canceled the ownership signature.'
        : context === 'approval' ? 'You canceled token approval. No swap was sent.'
          : context === 'swap' ? 'You canceled the swap. No swap was sent.'
            : 'You canceled the wallet request.';
  }
  if (errorCode === 'TRANSACTION_PENDING') return 'Your transaction is still pending on Sepolia. Do not submit it again yet; check its hash in wallet activity or the explorer.';
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(detail)) {
    return 'The app could not reach its service. Check that the backend is running, then try again.';
  }
  if (/DIDIT_API_KEY|workflow ID|verification session/i.test(detail)) {
    return 'The identity verification service could not start this check. Try again or ask the demo administrator for help.';
  }
  if (/signer configuration|attestation signer/i.test(detail)) {
    return 'The swap pass service is not configured. Ask the demo administrator for help.';
  }
  if (/insufficient funds/i.test(detail)) return 'This wallet does not have enough Sepolia test ETH to pay the network fee.';
  if (/nonce too low|nonce has already been used/i.test(detail)) return 'This wallet has a pending transaction. Wait for it to finish, then retry the swap.';
  if (/replacement fee too low|replacement transaction underpriced/i.test(detail)) return 'A wallet transaction with the same sequence number is pending. Wait for it to finish, then retry.';
  if (/timed out|timeout/i.test(detail) && context !== 'request') return 'The network did not return a transaction result in time. Check the transaction activity before retrying.';
  if (/mined but reverted/i.test(detail)) return context === 'approval'
    ? 'The approval transaction was mined but reverted on Sepolia. No swap was sent.'
    : 'The swap transaction was mined but reverted on Sepolia. Open its transaction details to see the reason.';
  if (/too many decimal places|invalid address|invalid integer|bad address/i.test(detail) || error?.code === 'INVALID_ARGUMENT') {
    return 'One of the swap details is not valid. Check the token addresses and amounts.';
  }
  if (error?.code === 'CALL_EXCEPTION' || /execution reverted/i.test(detail)) {
    if (context === 'approval') return 'Token approval failed on the Sepolia test network. Check the wallet activity and try again.';
    if (context === 'swap') return 'The network could not complete this swap. Check the token pair, pool settings, amount, and swap pass.';
  }
  if (context === 'approval') return 'Token approval did not complete. Check the approval transaction in your wallet activity before trying again.';
  if (context === 'swap') return 'The swap was not confirmed. Check wallet activity and the transaction status before retrying.';
  return error?.shortMessage || error?.reason || 'This step could not be completed. Check your wallet and network, then try again.';
}

function transactionHashFromError(error) {
  const candidates = [
    error?.transactionHash,
    error?.hash,
    error?.data?.txHash,
    error?.data?.transactionHash,
    error?.error?.data?.txHash,
    error?.error?.data?.transactionHash,
    error?.info?.error?.data?.txHash,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^0x[0-9a-fA-F]{64}$/.test(candidate)) return candidate;
  }
  const serialized = (() => { try { return JSON.stringify(error); } catch { return ''; } })();
  return serialized.match(/0x[0-9a-fA-F]{64}/)?.[0];
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (error) {
    throw new TypeError(error?.message || 'Failed to fetch');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
  return data;
}

async function readSepoliaReceipt(hash) {
  const response = await fetch(SEPOLIA_READ_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }),
  });
  if (!response.ok) throw new Error(`Sepolia RPC returned HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || 'Sepolia RPC receipt lookup failed');
  return payload.result;
}

async function waitForSuccessfulTransaction(transaction, transactionType, transactionProvider) {
  try {
    const receipt = await transaction.wait();
    if (Number(receipt.status) === 1) return receipt;
    throw Object.assign(new Error(`${transactionType} transaction was mined but reverted on Sepolia.`), { receipt });
  } catch (waitError) {
    // Wallet/RPC receipt polling can lag behind MetaMask. Check both providers
    // repeatedly, and only report failure when a reverted receipt is observed.
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const lookups = await Promise.allSettled([
        Promise.resolve(waitError?.receipt || null),
        transactionProvider.getTransactionReceipt(transaction.hash),
        readSepoliaReceipt(transaction.hash),
      ]);
      const receipts = lookups
        .filter((result) => result.status === 'fulfilled' && result.value)
        .map((result) => result.value);
      const successfulReceipt = receipts.find((receipt) => Number(receipt.status) === 1);
      if (successfulReceipt) return successfulReceipt;
      const failedReceipt = receipts.find((receipt) => Number(receipt.status) === 0);
      if (failedReceipt) {
        throw Object.assign(new Error(`${transactionType} transaction was mined but reverted on Sepolia.`), { receipt: failedReceipt });
      }
      await new Promise((resolve) => window.setTimeout(resolve, 2_000));
    }
    throw Object.assign(new Error('The transaction was submitted, but Sepolia has not returned its receipt yet.'), {
      code: 'TRANSACTION_PENDING',
      transactionHash: transaction.hash,
      cause: waitError,
    });
  }
}

function showInitialWalletState(message = 'Connect a wallet to begin.') {
  $('wallet').textContent = 'Not connected';
  $('providerName').textContent = 'Provider: not connected';
  $('networkName').textContent = 'Sepolia test network';
  $('walletFeedback').textContent = message;
  $('ownershipStatus').textContent = 'Waiting for wallet';
  setPill($('walletPill'), 'Not connected', 'muted');
  setIndicator('ownershipDot', 'muted');
  $('copyWallet').disabled = true;
  $('changeWallet').hidden = true;
  $('disconnect').hidden = true;
}

function renderProgress() {
  const connected = Boolean(walletAddress && onSepolia);
  const prerequisitesMet = connected && ownershipVerified && kycVerified;
  const passReady = activeAttestation();
  let current = 1;
  if (connected && ownershipVerified && !kycVerified) current = 2;
  else if (prerequisitesMet && !passReady && !swapCompleted) current = 3;
  else if (prerequisitesMet && (passReady || swapCompleted)) current = 4;

  const complete = {
    1: connected && ownershipVerified,
    2: connected && ownershipVerified && kycVerified,
    3: prerequisitesMet && (passReady || swapCompleted),
    4: swapCompleted,
  };
  document.querySelectorAll('.progress-step').forEach((item) => {
    const step = Number(item.dataset.step);
    const label = item.querySelector('span:last-child').textContent;
    const progressState = complete[step] ? 'complete' : step === current ? 'current step' : 'upcoming';
    item.setAttribute('aria-label', `Step ${step}, ${label}, ${progressState}`);
    item.classList.toggle('is-current', step === current && !complete[step]);
    item.classList.toggle('is-complete', Boolean(complete[step]));
    if (step === current) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
    item.querySelector('.progress-marker').textContent = complete[step] ? '✓' : String(step);
  });
}

function diditState(status) {
  const value = (status || '').toLowerCase();
  if (value === 'approved') return { label: 'Verified', message: 'Didit approved this identity check.', kind: 'success' };
  if (value === 'declined' || value === 'rejected') return { label: 'Declined', message: 'Didit declined this attempt. The current API did not provide a reason. You can retry or ask the demo administrator for details.', kind: 'error' };
  if (value === 'expired') return { label: 'Expired', message: 'This verification session expired. Start a new check.', kind: 'warning' };
  if (value === 'failed' || value === 'abandoned' || value === 'canceled' || value === 'cancelled') return { label: 'Not completed', message: 'The session ended before the identity check was completed. You can start a new check.', kind: 'warning' };
  if (value === 'in progress' || value === 'processing' || value === 'started' || value === 'pending' || value === 'under review') return { label: 'In progress', message: 'Your verification session is open. Continue it, then return here and refresh the status.', kind: 'warning' };
  if (value === 'not started') return { label: 'Not started', message: 'Your wallet is ready. Start the identity check when you are ready.', kind: 'muted' };
  if (!value) return { label: 'Not started', message: 'Your wallet is ready. Start the identity check when you are ready.', kind: 'muted' };
  return { label: 'Status pending', message: 'Didit is updating this verification status. Refresh shortly for the result.', kind: 'warning' };
}

function renderKyc() {
  const pill = $('kycPill');
  const action = $('startKyc');
  const providerStatus = (diditStatus || '').toLowerCase();
  $('verify').disabled = !walletAddress || !onSepolia || ownershipVerified || (kycProvider !== 'didit' && !kycVerified);
  $('verify').className = $('verify').disabled ? 'secondary' : '';
  if (!walletAddress) {
    setPill(pill, 'Locked', 'muted');
    $('kycFeedback').textContent = 'Connect your wallet and confirm ownership to unlock this step.';
    action.disabled = true;
    action.className = 'secondary';
    $('refreshKyc').disabled = true;
    $('resetDemo').hidden = true;
    $('resetDemo').disabled = true;
    $('resetHelp').hidden = true;
    return;
  }
  if (kycVerified) {
    setPill(pill, 'Verified', 'success');
    $('kycFeedback').textContent = !onSepolia
      ? 'Identity check approved. Switch back to Sepolia before continuing.'
      : kycProvider === 'didit' ? 'Didit approved this wallet.' : 'The demo administrator approved this wallet.';
    action.disabled = true;
    action.className = 'secondary';
    $('refreshKyc').disabled = false;
    $('resetDemo').hidden = kycProvider !== 'didit';
    $('resetDemo').disabled = kycProvider !== 'didit' || !onSepolia;
    $('resetHelp').hidden = kycProvider !== 'didit' || !onSepolia;
    return;
  }
  if (kycProvider !== 'didit') {
    setPill(pill, 'Not approved', 'warning');
    $('kycFeedback').textContent = 'This demo wallet needs administrator approval before it can be used. Ask the demo administrator for help.';
    action.disabled = true;
    action.className = 'secondary';
    $('refreshKyc').disabled = false;
    $('resetDemo').hidden = true;
    $('resetDemo').disabled = true;
    $('resetHelp').hidden = true;
    return;
  }
  if (!onSepolia) {
    const state = diditStatus ? diditState(diditStatus) : undefined;
    setPill(pill, state?.label || 'Switch network', state?.kind || 'warning');
    $('kycFeedback').textContent = state
      ? `${state.message} Switch back to Sepolia to continue.`
      : 'Switch back to the Sepolia test network to continue this step.';
    action.disabled = true;
    action.className = 'secondary';
    $('refreshKyc').disabled = true;
    $('resetDemo').disabled = true;
    $('resetHelp').hidden = true;
    return;
  }
  if (!ownershipVerified) {
    setPill(pill, 'Waiting', 'muted');
    $('kycFeedback').textContent = 'Confirm wallet ownership first. This is a separate check from identity verification.';
    action.disabled = true;
    action.className = 'secondary';
    $('refreshKyc').disabled = false;
    $('resetDemo').hidden = kycProvider !== 'didit';
    $('resetDemo').disabled = true;
    $('resetHelp').hidden = true;
    return;
  }

  if (providerStatus === 'declined' || providerStatus === 'rejected') {
    setPill(pill, 'Declined', 'error');
    $('kycFeedback').textContent = diditState(diditStatus).message;
    action.textContent = 'Retry verification';
    action.disabled = false;
  } else if (providerStatus === 'expired' || providerStatus === 'failed' || providerStatus === 'abandoned' || providerStatus === 'canceled' || providerStatus === 'cancelled') {
    const state = diditState(diditStatus);
    setPill(pill, state.label, state.kind);
    $('kycFeedback').textContent = state.message;
    action.textContent = 'Retry verification';
    action.disabled = kycProvider !== 'didit';
  } else if (providerStatus === 'in progress' || providerStatus === 'processing' || providerStatus === 'started' || providerStatus === 'pending' || providerStatus === 'under review') {
    setPill(pill, 'In progress', 'warning');
    $('kycFeedback').textContent = diditState(diditStatus).message;
    action.textContent = 'Continue verification';
    action.disabled = kycProvider !== 'didit';
  } else if (providerStatus === 'not started' || !providerStatus) {
    setPill(pill, 'Not started', 'muted');
    $('kycFeedback').textContent = 'Your wallet is ready. Start the identity check when you are ready.';
    action.textContent = 'Start verification';
    action.disabled = false;
  } else {
    const state = diditState(diditStatus);
    setPill(pill, state.label, state.kind);
    $('kycFeedback').textContent = state.message;
    action.disabled = true;
  }
  $('refreshKyc').disabled = false;
  action.className = action.disabled ? 'secondary' : '';
  $('resetDemo').hidden = kycProvider !== 'didit';
  $('resetDemo').disabled = kycProvider !== 'didit' || (!ownershipVerified && !kycVerified && !diditStatus);
  $('resetHelp').hidden = kycProvider !== 'didit' || $('resetDemo').disabled;
}

function renderAttestation() {
  const active = activeAttestation();
  $('attest').disabled = !walletAddress || !onSepolia || !ownershipVerified || !kycVerified;
  $('attest').className = ownershipVerified && kycVerified && !active ? '' : 'secondary';
  if (active) {
    setPill($('attestationPill'), onSepolia ? 'Ready' : 'Switch network', onSepolia ? 'success' : 'warning');
    $('attestationFeedback').textContent = onSepolia
      ? 'Attestation received and ready to use for a swap.'
      : 'Attestation is ready but can only be used on Sepolia. Switch networks before continuing.';
    $('passExpiry').hidden = false;
    const seconds = Number(attestation.expires_at) - Math.floor(Date.now() / 1000);
    $('passExpiry').textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  } else if (attestationExpired) {
    setPill($('attestationPill'), 'Expired', 'warning');
    $('attestationFeedback').textContent = 'The attestation expired before it was used. Request a new one.';
    $('passExpiry').hidden = true;
  } else if (attestationError) {
    setPill($('attestationPill'), 'Unavailable', 'error');
    $('attestationFeedback').textContent = attestationError;
    $('passExpiry').hidden = true;
  } else if (!walletAddress || !onSepolia || !ownershipVerified || !kycVerified) {
    setPill($('attestationPill'), 'Locked', 'muted');
    $('attestationFeedback').textContent = 'Complete wallet ownership and identity verification first.';
    $('passExpiry').hidden = true;
  } else {
    setPill($('attestationPill'), 'Ready to request', 'warning');
    $('attestationFeedback').textContent = 'Both checks are complete. Request your temporary swap pass.';
    $('passExpiry').hidden = true;
  }
}

function renderSwap() {
  const ready = Boolean(walletAddress && onSepolia && ownershipVerified && kycVerified && activeAttestation());
  $('swapFields').disabled = !ready || swapInProgress;
  $('reviewSwap').disabled = !ready || swapInProgress;
  $('reviewSwap').className = ready ? 'swap-submit' : 'swap-submit secondary';
  $('changeWallet').disabled = swapInProgress;
  $('disconnect').disabled = swapInProgress;
  if (swapInProgress) {
    setPill($('swapPill'), 'Pending', 'warning');
    if (!walletAddress || walletAddress.toLowerCase() !== pendingSwapAddress?.toLowerCase()) {
      $('swapFeedback').textContent = 'A transaction from the previously connected wallet is still in progress. Wait for its result before starting another swap.';
    }
  } else if (swapErrorMessage) {
    setPill($('swapPill'), 'Needs attention', 'error');
    $('swapFeedback').textContent = swapErrorMessage;
    $('swapFeedback').className = 'inline-feedback error-text';
  } else if (swapCompleted) {
    setPill($('swapPill'), 'Swap complete', 'success');
    $('swapFeedback').className = 'inline-feedback success-text';
    $('swapFeedback').textContent = activeAttestation()
      ? 'Swap successful! Your transaction is confirmed on Sepolia. Your swap pass is still active.'
      : 'Swap successful! Your transaction is confirmed on Sepolia. Get a new swap pass before swapping again.';
  } else if (ready) {
    setPill($('swapPill'), swapCompleted ? 'Swap complete' : 'Ready', 'success');
    $('swapFeedback').textContent = 'Enter the amount, review the transaction, then confirm it in your wallet.';
  } else if (!walletAddress || !ownershipVerified || !kycVerified) {
    setPill($('swapPill'), 'Locked', 'muted');
    $('swapFeedback').textContent = 'Complete the wallet and identity checks to unlock the swap.';
  } else if (attestationExpired || !attestation) {
    setPill($('swapPill'), 'Waiting for pass', 'warning');
    $('swapFeedback').textContent = 'Get an attestation first. The swap form unlocks when it is ready.';
  } else {
    setPill($('swapPill'), 'Switch network', 'warning');
    $('swapFeedback').textContent = 'Switch your wallet to the Sepolia test network to continue.';
  }
  if (!swapErrorMessage && !swapCompleted) $('swapFeedback').className = 'inline-feedback';
  updateDirectionLabels();
  renderProgress();
}

function renderAll() {
  renderKyc();
  renderAttestation();
  renderSwap();
  renderProgress();
}

function updateDirectionLabels() {
  const zeroForOne = $('direction').value === '0to1';
  const pay = zeroForOne ? 'CTB' : 'CTA';
  const receive = zeroForOne ? 'CTA' : 'CTB';
  $('receiveToken').textContent = receive;
  $('receiveTokenIcon').textContent = receive === 'CTA' ? 'A' : 'B';
  $('receiveTokenIcon').className = `token-token ${receive.toLowerCase()}`;
  $('payContract').textContent = zeroForOne ? 'Pool Token 0' : 'Pool Token 1';
  $('receiveContract').textContent = zeroForOne ? 'Pool Token 1' : 'Pool Token 0';
  $('payTokenAddress').textContent = zeroForOne ? '0x87ff…D5d9B9' : '0x960b…c709e2';
  $('receiveTokenAddress').textContent = zeroForOne ? '0x960b…c709e2' : '0x87ff…D5d9B9';
}

function showWalletConnected(address) {
  walletAddress = address;
  if (!restoreSuccessfulSwap(address)) swapCompleted = false;
  providerName = window.ethereum?.isMetaMask ? 'MetaMask' : 'Browser wallet';
  $('wallet').textContent = `${address.slice(0, 6)}…${address.slice(-4)}`;
  $('wallet').title = address;
  $('providerName').textContent = `Provider: ${providerName}`;
  $('networkName').textContent = onSepolia ? 'Sepolia test network' : 'Wrong network · switch to Sepolia';
  $('copyWallet').disabled = false;
  $('changeWallet').hidden = false;
  $('disconnect').hidden = false;
  $('connect').hidden = onSepolia;
  if (!onSepolia) {
    $('connect').textContent = 'Switch to Sepolia';
    $('connect').setAttribute('aria-label', 'Switch wallet to Sepolia');
  }
  setPill($('walletPill'), 'Connected', 'success');
}

function showWalletDisconnected(message = 'Connect a wallet to begin.') {
  walletAddress = undefined;
  signer = undefined;
  provider = undefined;
  onSepolia = false;
  ownershipVerified = false;
  kycVerified = false;
  diditStatus = undefined;
  attestation = undefined;
  attestationExpired = false;
  attestationError = undefined;
  swapErrorMessage = undefined;
  swapCompleted = false;
  $('transactionResult').hidden = true;
  $('connect').hidden = false;
  $('connect').textContent = 'Connect wallet';
  $('connect').setAttribute('aria-label', 'Connect a wallet');
  showInitialWalletState(message);
  $('walletFeedback').textContent = message;
  setPill($('walletPill'), 'Not connected', 'muted');
  setPill($('kycPill'), 'Locked', 'muted');
  $('kycFeedback').textContent = 'Connect your wallet and confirm ownership to unlock this step.';
  setIndicator('ownershipDot', 'muted');
  $('ownershipStatus').textContent = 'Waiting for wallet';
  renderAll();
}

async function readWalletStatus() {
  const response = await fetch(`${API}/api/status/${walletAddress}`);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.detail || 'Could not read verification status');
  kycProvider = result.provider || 'mock';
  diditStatus = result.didit_status;
  ownershipVerified = result.status === 'WALLET_VERIFIED' || result.status === 'VERIFIED';
  kycVerified = result.status === 'KYC_APPROVED' || result.status === 'VERIFIED';
  $('ownershipStatus').textContent = ownershipVerified ? 'Verified' : 'Not verified';
  setIndicator('ownershipDot', ownershipVerified ? 'success' : 'muted');
  $('walletFeedback').textContent = ownershipVerified
    ? 'Wallet ownership verified. This wallet signed a one-time message.'
    : kycProvider === 'didit'
      ? 'Sign the ownership message to prove you control this wallet. No funds move.'
      : kycVerified
        ? 'Identity approval is recorded. Sign the ownership message to continue.'
        : 'The wallet is connected. Identity approval is needed before ownership can be confirmed.';
  renderAll();
  return result;
}

async function refreshStatus({ showLoading = true } = {}) {
  if (!walletAddress) return;
  if (!onSepolia) {
    $('kycFeedback').textContent = 'Switch to the Sepolia test network before checking status.';
    renderAll();
    return;
  }
  if (showLoading) {
    $('refreshKyc').disabled = true;
    $('refreshKyc').textContent = 'Refreshing…';
    $('kycFeedback').textContent = 'Checking for the latest verification update…';
  }
  try {
    await readWalletStatus();
  } catch (error) {
    $('kycFeedback').textContent = friendlyError(error, 'status');
    $('kycPill').textContent = 'Status unavailable';
    $('kycPill').className = 'state-pill error-pill';
  } finally {
    $('refreshKyc').disabled = !walletAddress;
    $('refreshKyc').textContent = 'Refresh status';
  }
}

async function connectWallet() {
  if (!window.ethereum) {
    $('walletFeedback').textContent = 'No browser wallet was found. Install or open MetaMask, then try again.';
    setPill($('walletPill'), 'Wallet not found', 'error');
    return;
  }
  const button = $('connect');
  setBusy(button, true, 'Connecting…');
  try {
    provider = new BrowserProvider(window.ethereum);
    await provider.send('eth_requestAccounts', []);
    signer = await provider.getSigner();
    const account = await signer.getAddress();
    onSepolia = (await provider.getNetwork()).chainId === SEPOLIA_ID;
    showWalletConnected(account);
    if (!onSepolia) {
      $('walletFeedback').textContent = 'Wallet connected. Switch to Sepolia to continue.';
      setPill($('walletPill'), 'Wrong network', 'warning');
      $('connect').textContent = 'Switch to Sepolia';
      await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: SEPOLIA_CHAIN_HEX }] });
      provider = new BrowserProvider(window.ethereum);
      signer = await provider.getSigner();
      onSepolia = (await provider.getNetwork()).chainId === SEPOLIA_ID;
      showWalletConnected(await signer.getAddress());
    }
    if (onSepolia) await readWalletStatus();
  } catch (error) {
    if (error?.code === 4001) {
      $('walletFeedback').textContent = walletAddress
        ? 'Network switch canceled. Choose “Switch to Sepolia” when ready.'
        : 'Wallet connection canceled. Choose “Connect wallet” when ready.';
      setPill($('walletPill'), walletAddress ? 'Wrong network' : 'Not connected', 'warning');
    } else {
      $('walletFeedback').textContent = friendlyError(error, 'connect');
      setPill($('walletPill'), 'Connection issue', 'error');
    }
  } finally {
    setBusy(button, false);
    $('connect').textContent = walletAddress ? (onSepolia ? 'Reconnect wallet' : 'Switch to Sepolia') : 'Connect wallet';
    renderAll();
  }
}

async function changeWallet() {
  if (!window.ethereum) return;
  try {
    await window.ethereum.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
  } catch (error) {
    if (error?.code === 4001) {
      $('walletFeedback').textContent = 'Wallet change canceled. Your current wallet remains connected.';
      return;
    }
    // Providers without wallet_requestPermissions can still offer their account chooser.
    try {
      await provider.send('eth_requestAccounts', []);
      $('walletFeedback').textContent = 'Choose a different account in your wallet, then return here.';
    } catch (fallbackError) {
      $('walletFeedback').textContent = friendlyError(fallbackError, 'change wallet');
    }
  }
}

async function handleAccountsChanged(accounts) {
  if (!accounts?.length) {
    showWalletDisconnected('Wallet disconnected. Connect it again to continue.');
    return;
  }
  attestation = undefined;
  attestationExpired = false;
  attestationError = undefined;
  $('transactionResult').hidden = true;
  $('passExpiry').hidden = true;
  swapCompleted = false;
  swapErrorMessage = undefined;
  provider = new BrowserProvider(window.ethereum);
  signer = await provider.getSigner();
  onSepolia = (await provider.getNetwork()).chainId === SEPOLIA_ID;
  showWalletConnected(await signer.getAddress());
  ownershipVerified = false;
  kycVerified = false;
  diditStatus = undefined;
  $('walletFeedback').textContent = onSepolia ? 'Wallet changed. Checking this address…' : 'Switch to Sepolia to continue.';
  renderAll();
  if (onSepolia) await refreshStatus({ showLoading: false });
}

function handleNetworkChanged() {
  if (!walletAddress) return;
  provider = new BrowserProvider(window.ethereum);
  provider.getNetwork().then(async (network) => {
    onSepolia = network.chainId === SEPOLIA_ID;
    if (onSepolia) {
      signer = await provider.getSigner();
      showWalletConnected(await signer.getAddress());
      await refreshStatus({ showLoading: false });
    } else {
      $('connect').hidden = false;
      $('connect').textContent = 'Switch to Sepolia';
      $('connect').setAttribute('aria-label', 'Switch wallet to Sepolia');
      $('networkName').textContent = 'Wrong network · switch to Sepolia';
      setPill($('walletPill'), 'Wrong network', 'warning');
      $('walletFeedback').textContent = 'Your wallet changed networks. Switch back to Sepolia to continue.';
      renderAll();
    }
  }).catch((error) => { $('walletFeedback').textContent = friendlyError(error, 'network'); });
}

function updateExpiry() {
  if (!attestation) return;
  if (activeAttestation()) {
    const seconds = Number(attestation.expires_at) - Math.floor(Date.now() / 1000);
    $('passExpiry').textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    return;
  }
  attestation = undefined;
  attestationExpired = true;
  attestationError = undefined;
  swapErrorMessage = undefined;
  $('attestationFeedback').textContent = 'Attestation expired before it was used. Get a new attestation to continue.';
  setPill($('attestationPill'), 'Expired', 'warning');
  $('passExpiry').hidden = true;
  $('swapFeedback').textContent = 'Your attestation expired. Request a new one to unlock the swap form.';
  renderAll();
}

function copyText(value, description) {
  try {
    navigator.clipboard.writeText(value).then(() => notify(`${description} copied`)).catch((error) => {
      console.error('clipboard', error);
      notify('Could not copy. Select and copy the text instead.');
    });
  } catch (error) {
    console.error('clipboard', error);
    notify('Could not copy. Select and copy the text instead.');
  }
}

function validateSwap() {
  const token0 = $('token0').value.trim();
  const token1 = $('token1').value.trim();
  if (!isAddress(token0) || !isAddress(token1)) throw new Error('Enter valid addresses for both pool tokens.');
  if (token0.toLowerCase() >= token1.toLowerCase()) throw new Error('Pool Token 0 must be the lower address. Restore the project token order.');
  const amount = Number($('amount').value);
  const minimum = Number($('minimum').value);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter an amount greater than zero.');
  if (!Number.isFinite(minimum) || minimum < 0) throw new Error('Enter a minimum output of zero or more.');
  return { token0, token1, amount, minimum, zeroForOne: $('direction').value === '0to1' };
}

function openSwapReview() {
  try {
    const details = validateSwap();
    const pay = details.zeroForOne ? 'CTB' : 'CTA';
    const receive = details.zeroForOne ? 'CTA' : 'CTB';
    $('reviewPay').textContent = `${details.amount} ${pay}`;
    $('reviewReceive').textContent = `Quote unavailable · ${receive}`;
    $('reviewMinimum').textContent = `${details.minimum} ${receive}`;
    $('reviewFee').textContent = $('fee').value;
    $('reviewSpacing').textContent = $('spacing').value;
    swapErrorMessage = undefined;
    $('swapFeedback').className = 'inline-feedback';
    $('swapFeedback').textContent = 'Review the token and amount details in the confirmation panel.';
    $('reviewDialog').showModal();
  } catch (error) {
    $('swapFeedback').textContent = error.message;
    $('swapFeedback').className = 'inline-feedback error-text';
    $('amount').setAttribute('aria-invalid', String(/amount/i.test(error.message)));
    $('token0').setAttribute('aria-invalid', String(/address|Token 0/i.test(error.message)));
    $('token1').setAttribute('aria-invalid', String(/address/i.test(error.message)));
  }
}

async function executeSwap() {
  if (swapInProgress) return;
  $('reviewDialog').close();
  let approvalConfirmed = false;
  let stage = 'validation';
  const executionSigner = signer;
  const executionWallet = walletAddress;
  const executionAttestation = attestation;
  swapInProgress = true;
  pendingSwapAddress = executionWallet;
  swapErrorMessage = undefined;
  $('reviewSwap').setAttribute('aria-busy', 'true');
  $('swapFeedback').className = 'inline-feedback';
  renderSwap();
  try {
    if (BigInt(await executionSigner.provider.send('eth_chainId', [])) !== SEPOLIA_ID) throw new Error('Switch your wallet to Sepolia before sending this swap.');
    const { token0, token1, amount, minimum, zeroForOne } = validateSwap();
    const inputAddress = zeroForOne ? token0 : token1;
    const input = new Contract(inputAddress, ERC20, executionSigner);
    const decimals = await input.decimals();
    const amountIn = parseUnits($('amount').value, decimals);
    const output = new Contract(zeroForOne ? token1 : token0, ERC20, executionSigner);
    const amountOutMin = parseUnits($('minimum').value || '0', await output.decimals());

    stage = 'approval';
    if (walletAddress?.toLowerCase() !== executionWallet.toLowerCase()) throw new Error('The selected wallet changed before approval. Reconnect the original wallet to continue.');
    const currentAllowance = await input.allowance(executionWallet, SEPOLIA_ROUTER);
    if (currentAllowance < amountIn) {
      $('swapFeedback').textContent = 'Approve token use in your wallet. This demo requests an unlimited token allowance for its router.';
      $('reviewSwap').textContent = 'Waiting for token approval…';
      const approval = await input.approve(SEPOLIA_ROUTER, MaxUint256);
      lastTransaction = approval;
      lastTransactionType = 'Token approval';
      lastTransactionConfirmed = false;
      $('transactionResult').hidden = false;
      $('transactionMessage').textContent = 'Token approval submitted; waiting for confirmation.';
      $('transactionDot').className = 'status-dot warning-dot';
      $('transactionHash').textContent = approval.hash;
      await waitForSuccessfulTransaction(approval, 'Token approval', executionSigner.provider);
      approvalConfirmed = true;
      lastTransactionConfirmed = true;
      $('transactionMessage').textContent = 'Token approval confirmed';
      $('transactionDot').className = 'status-dot success-dot';
      $('swapFeedback').textContent = 'Token approval confirmed. Your wallet should now ask you to confirm the swap as a separate transaction.';
    } else {
      $('swapFeedback').textContent = 'Your token approval is already set. Your wallet will now ask you to confirm the swap.';
    }
    if (walletAddress?.toLowerCase() !== executionWallet.toLowerCase()) throw new Error('The wallet changed after approval. Approval completed for the original wallet, but no swap was sent.');
    if (BigInt(await executionSigner.provider.send('eth_chainId', [])) !== SEPOLIA_ID) throw new Error('The network changed after approval. Approval completed, but no swap was sent. Switch back to Sepolia and request a fresh attestation.');
    if (Number(executionAttestation.expires_at) <= Math.floor(Date.now() / 1000)) throw new Error('The attestation expired after approval. Request a new attestation before swapping.');

    const poolKey = {
      currency0: token0, currency1: token1, fee: Number($('fee').value),
      tickSpacing: Number($('spacing').value), hooks: executionAttestation.hook_address,
    };
    const calldata = ROUTER.encodeFunctionData('swapExactTokensForTokens', [
      amountIn, amountOutMin, zeroForOne, poolKey, executionAttestation.hook_data, executionWallet,
      Math.floor(Date.now() / 1000) + 180,
    ]);
    stage = 'swap';
    $('swapFeedback').textContent = 'Token approval confirmed. Review and confirm the swap in your wallet.';
    $('reviewSwap').textContent = 'Waiting for swap confirmation…';
    // Ask MetaMask to submit and return the hash directly. BrowserProvider's
    // signer.sendTransaction also fetches the transaction back immediately;
    // some RPCs lag after broadcast and can make that lookup fail even though
    // MetaMask has submitted the transaction successfully.
    let transactionHash;
    try {
      transactionHash = await window.ethereum.request({
        method: 'eth_sendTransaction',
        params: [{ from: executionWallet, to: SEPOLIA_ROUTER, data: calldata, value: '0x0' }],
      });
    } catch (sendError) {
      // A wallet can broadcast successfully and still surface an RPC response
      // error. Recover the hash if the provider included it in that error.
      transactionHash = transactionHashFromError(sendError);
      if (!transactionHash) throw sendError;
    }
    if (typeof transactionHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) {
      throw new Error('MetaMask did not return a valid transaction hash. Check wallet activity before retrying.');
    }
    const transaction = {
      hash: transactionHash,
      wait: () => executionSigner.provider.waitForTransaction(transactionHash),
    };
    lastTransaction = transaction;
    lastTransactionType = 'Swap transaction';
    lastTransactionConfirmed = false;
    $('transactionResult').hidden = false;
    $('transactionMessage').textContent = 'Swap submitted; waiting for confirmation.';
    $('transactionDot').className = 'status-dot warning-dot';
    $('transactionHash').textContent = transaction.hash;
    $('swapFeedback').textContent = 'Swap sent. Waiting for Sepolia to confirm it…';
    await waitForSuccessfulTransaction(transaction, 'Swap', executionSigner.provider);
    lastTransactionConfirmed = true;
    const sameWallet = walletAddress?.toLowerCase() === executionWallet.toLowerCase();
    swapCompleted = sameWallet;
    if (sameWallet) saveSuccessfulSwap(executionWallet, transaction.hash);
    swapErrorMessage = undefined;
    $('transactionResult').hidden = false;
    $('transactionMessage').textContent = sameWallet
      ? 'Swap transaction confirmed'
      : `Swap confirmed for previous wallet ${executionWallet.slice(0, 6)}…${executionWallet.slice(-4)}`;
    $('transactionHash').textContent = transaction.hash;
    $('transactionDot').className = 'status-dot success-dot';
    $('swapFeedback').textContent = sameWallet
      ? 'Swap successful! Your transaction is confirmed on Sepolia.'
      : `Swap successful! The transaction for ${executionWallet.slice(0, 6)}…${executionWallet.slice(-4)} is confirmed on Sepolia.`;
    $('swapFeedback').className = `inline-feedback ${sameWallet ? 'success-text' : 'warning-text'}`;
    renderSwap();
  } catch (error) {
    // Last-chance reconciliation: if the transaction hash is known and the
    // receipt lookup succeeded after another step raised, never label a mined
    // successful swap as failed.
    if (stage === 'swap' && lastTransactionType === 'Swap transaction' && lastTransaction?.hash) {
      const receipt = await readSepoliaReceipt(lastTransaction.hash).catch(() => null);
      if (receipt && Number(receipt.status) === 1) {
        lastTransactionConfirmed = true;
        swapCompleted = walletAddress?.toLowerCase() === executionWallet.toLowerCase();
        if (swapCompleted) saveSuccessfulSwap(executionWallet, lastTransaction.hash);
        swapErrorMessage = undefined;
        $('transactionResult').hidden = false;
        $('transactionMessage').textContent = 'Swap transaction confirmed';
        $('transactionHash').textContent = lastTransaction.hash;
        $('transactionDot').className = 'status-dot success-dot';
        $('swapFeedback').textContent = 'Swap successful! Your transaction is confirmed on Sepolia.';
        $('swapFeedback').className = 'inline-feedback success-text';
        renderSwap();
        return;
      }
    }
    const walletChanged = walletAddress?.toLowerCase() !== executionWallet.toLowerCase();
    const message = walletChanged
      ? approvalConfirmed
        ? 'Your wallet changed after token approval. Approval remains with the previous wallet; no swap was sent.'
        : 'Your wallet changed before the swap was sent. Reconnect the original wallet to continue.'
      : friendlyError(error, stage);
    swapErrorMessage = stage === 'validation'
      ? (/^(Enter |Pool Token 0|Choose two|Switch your wallet)/.test(error.message) ? error.message : message)
      : approvalConfirmed
        ? `${message} Token approval succeeded; check wallet activity before retrying.`
        : message;
    $('swapFeedback').textContent = swapErrorMessage;
    $('swapFeedback').className = 'inline-feedback error-text';
    $('reviewSwap').textContent = approvalConfirmed ? 'Retry swap' : 'Review swap';
    if (lastTransaction && !lastTransactionConfirmed) {
      $('transactionResult').hidden = false;
      $('transactionHash').textContent = lastTransaction.hash;
      const reverted = Boolean(error?.receipt);
      $('transactionMessage').textContent = error?.code === 'TRANSACTION_PENDING'
        ? `${lastTransactionType} is still pending; check the transaction hash before retrying`
        : reverted
          ? `${lastTransactionType} failed on the network`
          : `${lastTransactionType} submitted; confirmation is not available yet`;
      $('transactionDot').className = `status-dot ${reverted ? 'error-dot' : 'warning-dot'}`;
    }
  } finally {
    swapInProgress = false;
    pendingSwapAddress = undefined;
    $('reviewSwap').removeAttribute('aria-busy');
    renderSwap();
    if (!swapCompleted) $('reviewSwap').textContent = 'Review swap';
  }
}

$('connect').addEventListener('click', connectWallet);
$('changeWallet').addEventListener('click', changeWallet);
$('disconnect').addEventListener('click', () => {
  showWalletDisconnected('Disconnected from this app. Your wallet remains connected in the browser; use its site permissions to revoke access completely.');
  $('walletFeedback').textContent = 'Disconnected from this app. Your browser wallet may still grant this site access.';
});
$('copyWallet').addEventListener('click', () => walletAddress && copyText(walletAddress, 'Wallet address'));
$('copyHash').addEventListener('click', () => copyText($('transactionHash').textContent, 'Transaction hash'));
$('verify').addEventListener('click', async () => {
  const button = $('verify');
  setBusy(button, true, 'Waiting for signature…');
  $('walletFeedback').textContent = 'Your wallet will ask you to sign a message. No transaction will be sent.';
  try {
    const challenge = await api('/api/nonce', { address: walletAddress });
    const signature = await signer.signMessage(challenge.message);
    await api('/api/verify', { address: walletAddress, nonce: challenge.nonce, signature });
    ownershipVerified = true;
    $('ownershipStatus').textContent = 'Verified';
    setIndicator('ownershipDot', 'success');
    $('walletFeedback').textContent = 'Wallet ownership verified. You can now start the identity check.';
    await refreshStatus({ showLoading: false });
  } catch (error) {
    $('walletFeedback').textContent = friendlyError(error, 'ownership');
    setIndicator('ownershipDot', 'error');
  } finally {
    setBusy(button, false);
    renderAll();
  }
});

$('startKyc').addEventListener('click', async () => {
  const button = $('startKyc');
  setBusy(button, true, 'Opening verification…');
  $('kycFeedback').textContent = 'Preparing a Didit Sandbox session…';
  try {
    const session = await api('/api/kyc/session', { address: walletAddress });
    window.location.assign(session.url);
  } catch (error) {
    $('kycFeedback').textContent = friendlyError(error, 'Didit');
    setPill($('kycPill'), 'Could not start', 'error');
    setBusy(button, false);
  }
});

$('refreshKyc').addEventListener('click', () => refreshStatus());
$('resetDemo').addEventListener('click', async () => {
  const button = $('resetDemo');
  setBusy(button, true, 'Confirm in wallet…');
  $('kycFeedback').textContent = 'Sign a one-time message to clear this demo’s saved status. It will not move funds.';
  try {
    const challenge = await api('/api/demo/reset/nonce', { address: walletAddress });
    const signature = await signer.signMessage(challenge.message);
    await api('/api/demo/reset', { address: walletAddress, nonce: challenge.nonce, signature });
    ownershipVerified = false;
    kycVerified = false;
    diditStatus = undefined;
    attestation = undefined;
    attestationExpired = false;
    attestationError = undefined;
    swapErrorMessage = undefined;
    swapCompleted = false;
    $('transactionResult').hidden = true;
    $('passExpiry').hidden = true;
    $('kycFeedback').textContent = 'Demo status reset. Sign the ownership message, then complete the identity check again.';
    await refreshStatus({ showLoading: false });
  } catch (error) {
    $('kycFeedback').textContent = friendlyError(error, 'reset');
  } finally {
    setBusy(button, false);
    renderAll();
  }
});

$('attest').addEventListener('click', async () => {
  const button = $('attest');
  attestationError = undefined;
  swapErrorMessage = undefined;
  setBusy(button, true, 'Requesting…');
  $('attestationFeedback').textContent = 'Requesting an attestation for your verified wallet…';
  try {
    attestation = await api('/api/attestation', { address: walletAddress });
    attestationExpired = false;
    attestationError = undefined;
    $('attestationFeedback').textContent = 'Attestation received and ready to use for a swap.';
    setPill($('attestationPill'), 'Ready', 'success');
    renderAll();
  } catch (error) {
    attestationError = friendlyError(error, 'attestation');
    $('attestationFeedback').textContent = attestationError;
    setPill($('attestationPill'), 'Unavailable', 'error');
  } finally {
    setBusy(button, false);
    renderAttestation();
  }
});

$('direction').addEventListener('change', updateDirectionLabels);
$('reviewSwap').addEventListener('click', openSwapReview);
$('cancelReview').addEventListener('click', () => $('reviewDialog').close());
$('reviewDialog').addEventListener('close', () => {
  if (!swapInProgress && !swapCompleted && !swapErrorMessage) {
    $('swapFeedback').className = 'inline-feedback';
    $('swapFeedback').textContent = 'Review closed. Adjust the amount if needed, or choose “Review swap” to continue.';
  }
});
$('confirmSwap').addEventListener('click', executeSwap);

for (const inputId of ['token0', 'token1', 'amount', 'minimum']) {
  $(inputId).addEventListener('input', () => $(inputId).removeAttribute('aria-invalid'));
}

if (window.ethereum?.on) {
  window.ethereum.on('accountsChanged', (accounts) => handleAccountsChanged(accounts).catch((error) => {
    $('walletFeedback').textContent = friendlyError(error, 'account change');
  }));
  window.ethereum.on('chainChanged', handleNetworkChanged);
  window.ethereum.on('disconnect', () => showWalletDisconnected('Wallet disconnected. Connect it again to continue.'));
}

window.setInterval(updateExpiry, 1000);
showInitialWalletState();
renderAll();
