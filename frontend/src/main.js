import { BrowserProvider, Contract, Interface, MaxUint256, isAddress, parseUnits } from 'ethers';
import './style.css';

const API = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000';
const SEPOLIA_ID = 11155111n;
const SEPOLIA_CHAIN_HEX = '0xaa36a7';
const SEPOLIA_ROUTER = '0xf13D190e9117920c703d79B5F33732e10049b115';
const ERC20 = ['function decimals() view returns (uint8)', 'function approve(address spender,uint256 value) returns (bool)'];
const ROUTER = new Interface([
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,bool zeroForOne,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bytes hookData,address receiver,uint256 deadline) payable returns (int256)',
]);

let provider;
let signer;
let walletAddress;
let onSepolia = false;
let attestation;
const $ = (id) => document.getElementById(id);

function showStatus(title, message, next = '', kind = '') {
  $('statusTitle').textContent = title;
  $('statusMessage').textContent = message;
  $('nextAction').textContent = next;
  $('nextLabel').hidden = !next;
  $('status').className = `status ${kind}`;
}

function friendlyError(error, context = 'request') {
  if (error?.code === 4001 || error?.code === 'ACTION_REJECTED') {
    return context === 'reset'
      ? 'You canceled the reset signature.'
      : context === 'ownership'
        ? 'You canceled the wallet signature.'
        : context === 'approval'
          ? 'You canceled token approval. No swap was submitted.'
          : context === 'swap'
            ? 'You canceled the swap. No swap was submitted.'
            : 'You canceled the wallet request.';
  }
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(error?.message || '')) {
    return 'The app could not reach its service. Check that the backend is running, then try again.';
  }
  if (/insufficient funds/i.test(error?.shortMessage || error?.message || '')) {
    return 'This wallet does not have enough Sepolia ETH to pay the network fee.';
  }
  if (/too many decimal places|invalid address|invalid integer|bad address/i.test(error?.message || '')) {
    return 'One of the swap details is not valid. Check the token addresses and amounts.';
  }
  if (error?.code === 'CALL_EXCEPTION' || /execution reverted/i.test(error?.shortMessage || error?.message || '')) {
    if (context === 'approval') return 'The token approval failed on the Sepolia test network.';
    if (context === 'swap') return 'The network could not complete this swap. Check the token pair, pool settings, amount, and swap pass.';
  }
  if (error?.code === 'INVALID_ARGUMENT') return 'One of the swap details is not valid. Check the token addresses and amounts.';
  return error?.shortMessage || error?.reason || error?.message || 'Something went wrong. Please try again.';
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
  if (!response.ok) throw new Error(data.detail || `Request failed (${response.status}). Try again.`);
  return data;
}

function setConnectedControls(connected) {
  $('connect').textContent = connected ? (onSepolia ? 'Reconnect wallet' : 'Switch to Sepolia') : 'Connect wallet';
  $('connect').setAttribute('aria-label', connected ? (onSepolia ? 'Reconnect wallet' : 'Switch wallet to Sepolia') : 'Connect a wallet');
  $('verify').disabled = true;
  $('startKyc').disabled = true;
  $('refreshKyc').disabled = !connected;
  $('resetDemo').disabled = true;
  $('resetDemo').hidden = true;
  $('attest').disabled = true;
  $('swap').disabled = true;
  if (!connected) {
    $('resetDemo').hidden = true;
    $('wallet').textContent = 'No wallet connected';
    $('network').textContent = 'Connect a wallet to continue.';
  }
}

function explainDiditStatus(value) {
  const normalized = (value || '').toLowerCase();
  if (normalized === 'not started') {
    return ['Identity check not started', 'No identity check has been completed for this session.', 'Start the identity check.'];
  }
  if (normalized === 'declined' || normalized === 'rejected') {
    return ['Identity check declined', 'Didit did not approve this attempt.', 'Start a new identity check, or ask the demo administrator for help.'];
  }
  if (normalized === 'expired') {
    return ['Identity check expired', 'This verification session is no longer active.', 'Start a new identity check.'];
  }
  if (normalized === 'failed' || normalized === 'abandoned') {
    return ['Identity check not completed', 'The verification session ended before approval.', 'Start a new identity check and complete each step.'];
  }
  if (normalized === 'approved') {
    return ['Identity check approved', 'Your wallet ownership still needs to be confirmed.', 'Sign the wallet ownership message.'];
  }
  if (normalized === 'in progress' || normalized === 'processing' || normalized === 'started') {
    return ['Identity check in progress', 'Your verification session is still open.', 'Choose “Continue identity check” to reopen it, then return here and refresh your status.'];
  }
  return ['Identity check not finished', 'Complete the open Didit verification session.', 'Return here and refresh your status.'];
}

async function refreshKycStatus() {
  if (!walletAddress) return;
  if (!onSepolia) {
    showStatus('Switch to Sepolia', 'This demo runs on the Sepolia test network.', 'Click “Switch to Sepolia” and approve the network change in your wallet.', 'error');
    return;
  }

  const response = await fetch(`${API}/api/status/${walletAddress}`);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.detail || 'Could not check your verification status. Try again.');

  const approved = result.status === 'KYC_APPROVED';
  const verified = result.status === 'VERIFIED';
  const didit = result.provider === 'didit';
  const walletVerified = result.status === 'WALLET_VERIFIED';
  $('refreshKyc').disabled = false;
  $('verify').disabled = didit ? (walletVerified || verified) : !approved;
  $('startKyc').disabled = !didit || (!walletVerified && !approved) || verified;
  $('resetDemo').hidden = !didit;
  $('resetDemo').disabled = !didit || result.status === 'UNVERIFIED';
  $('attest').disabled = !verified;
  const providerStatus = (result.didit_status || '').toLowerCase();
  $('startKyc').textContent = ['in progress', 'processing', 'started'].includes(providerStatus)
    ? 'Continue identity check'
    : ['declined', 'rejected', 'expired', 'failed', 'abandoned'].includes(providerStatus)
      ? 'Try identity check again'
      : 'Start identity check';

  if (verified) {
    if (attestation && Number(attestation.expires_at) > Math.floor(Date.now() / 1000)) {
      updateAttestationExpiry();
      showStatus('Verification complete', 'Your identity check and wallet ownership are approved.', 'Enter the token addresses and amount below, then continue with the swap.', 'success');
    } else {
      showStatus('Verification complete', 'Your identity check and wallet ownership are approved.', 'Request a short-lived swap pass.', 'success');
    }
  } else if (approved) {
    showStatus('Identity check approved', 'Your wallet ownership still needs to be confirmed.', 'Sign the wallet ownership message.');
  } else if (walletVerified) {
    const [title, message, next] = explainDiditStatus(result.didit_status);
    showStatus(title, message, next, result.didit_status?.toLowerCase() === 'declined' ? 'error' : '');
  } else if (result.didit_status) {
    const [title, message, next] = explainDiditStatus(result.didit_status);
    showStatus(title, message, next, ['declined', 'rejected', 'expired', 'failed'].includes(result.didit_status?.toLowerCase()) ? 'error' : '');
  } else if (didit) {
    showStatus('Wallet connected', 'This test app uses Didit Sandbox; it does not perform a real identity check.', 'Sign the wallet ownership message.');
  } else {
    showStatus('Wallet connected', 'This demo address has not been approved for the mock identity check.', 'Ask the demo administrator to approve this address.');
  }
}

async function connectWallet() {
  if (!window.ethereum) {
    showStatus('Wallet app not found', 'Install or open a browser wallet such as MetaMask.', 'Then return and choose “Connect wallet.”', 'error');
    return;
  }
  try {
    provider = new BrowserProvider(window.ethereum);
    await provider.send('eth_requestAccounts', []);
    signer = await provider.getSigner();
    walletAddress = await signer.getAddress();
    let network = await provider.getNetwork();
    onSepolia = network.chainId === SEPOLIA_ID;
    $('wallet').textContent = walletAddress;
    $('network').textContent = onSepolia ? 'Sepolia test network' : 'Wrong network';
    setConnectedControls(true);
    if (network.chainId !== SEPOLIA_ID) {
      showStatus('Switch to Sepolia', 'Your wallet is on a different network.', 'Approve the Sepolia network change in your wallet.');
      await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: SEPOLIA_CHAIN_HEX }] });
      provider = new BrowserProvider(window.ethereum);
      signer = await provider.getSigner();
      walletAddress = await signer.getAddress();
      network = await provider.getNetwork();
      onSepolia = network.chainId === SEPOLIA_ID;
    }
    $('wallet').textContent = walletAddress;
    $('network').textContent = onSepolia ? 'Sepolia test network' : 'Wrong network';
    setConnectedControls(true);
    await refreshKycStatus();
  } catch (error) {
    if (error?.code === 4001) {
      if (walletAddress) {
        showStatus('Network change canceled', 'Your wallet is connected, but it is still on a different network.', 'Click “Switch to Sepolia” and approve the change when you are ready.', 'error');
      } else {
        showStatus('Wallet connection canceled', 'No changes were made.', 'Click “Connect wallet” when you are ready.', 'error');
      }
    } else if (walletAddress) {
      showStatus('Wallet connected, status unavailable', friendlyError(error), 'Check that the backend is running, then choose “Refresh status.”', 'error');
    } else {
      showStatus('Could not connect wallet', friendlyError(error), 'Check your wallet and try “Connect wallet” again.', 'error');
    }
  }
}

async function handleWalletChange(accounts) {
  attestation = undefined;
  $('swap').disabled = true;
  $('passExpiry').textContent = '';
  if (!accounts?.length) {
    walletAddress = undefined;
    signer = undefined;
    onSepolia = false;
    setConnectedControls(false);
    $('passExpiry').textContent = '';
    showStatus('Wallet disconnected', 'Your wallet is no longer connected to this app.', 'Choose “Connect wallet.”');
    return;
  }
  try {
    provider = new BrowserProvider(window.ethereum);
    signer = await provider.getSigner();
    walletAddress = await signer.getAddress();
    onSepolia = (await provider.getNetwork()).chainId === SEPOLIA_ID;
    $('wallet').textContent = walletAddress;
    $('network').textContent = onSepolia ? 'Sepolia test network' : 'Wrong network';
    setConnectedControls(true);
    await refreshKycStatus();
  } catch (error) {
    showStatus('Wallet changed', friendlyError(error), 'Reconnect your wallet to continue.', 'error');
  }
}

function updateAttestationExpiry() {
  if (!attestation) return;
  const remaining = Number(attestation.expires_at) - Math.floor(Date.now() / 1000);
  if (remaining <= 0) {
    attestation = undefined;
    $('swap').disabled = true;
    $('attest').disabled = false;
    $('passExpiry').textContent = '';
    showStatus('Swap pass expired', 'The pass timed out before it was used.', 'Request a new swap pass.', 'error');
  } else {
    const minutes = Math.floor(remaining / 60);
    const seconds = remaining % 60;
    $('passExpiry').textContent = `Swap pass expires in ${minutes}:${String(seconds).padStart(2, '0')}.`;
  }
}

$('connect').addEventListener('click', connectWallet);

if (window.ethereum?.on) {
  window.ethereum.on('accountsChanged', handleWalletChange);
  window.ethereum.on('chainChanged', () => handleWalletChange(walletAddress ? [walletAddress] : []));
  window.ethereum.on('disconnect', () => handleWalletChange([]));
}

$('startKyc').addEventListener('click', async () => {
  $('startKyc').disabled = true;
  showStatus('Opening identity check', 'A new Didit Sandbox session is being prepared.', 'Complete the steps in the Didit window.');
  try {
    const session = await api('/api/kyc/session', { address: walletAddress });
    window.location.assign(session.url);
  } catch (error) {
    $('startKyc').disabled = false;
    showStatus('Could not start identity check', friendlyError(error), 'Check the backend connection, then try again.', 'error');
  }
});

$('refreshKyc').addEventListener('click', async () => {
  showStatus('Checking identity status', 'Getting the latest update from the verification service.', 'This may take a moment.');
  try { await refreshKycStatus(); }
  catch (error) { showStatus('Could not refresh status', friendlyError(error), 'Check the backend connection and try again.', 'error'); }
});

$('resetDemo').addEventListener('click', async () => {
  $('resetDemo').disabled = true;
  showStatus('Confirm reset in your wallet', 'Your wallet will sign a one-time message. It does not move funds.', 'Approve the signature request to reset this demo address.');
  try {
    const challenge = await api('/api/demo/reset/nonce', { address: walletAddress });
    const signature = await signer.signMessage(challenge.message);
    await api('/api/demo/reset', { address: walletAddress, nonce: challenge.nonce, signature });
    attestation = undefined;
    $('swap').disabled = true;
    $('passExpiry').textContent = '';
    await refreshKycStatus();
    showStatus('Demo verification reset', 'This app cleared its saved verification for this wallet.', 'Sign the wallet ownership message and complete the identity check again.');
  } catch (error) {
    $('resetDemo').disabled = false;
    showStatus('Reset not completed', friendlyError(error, 'reset'), 'Your current verification status was not changed. Try again when ready.', 'error');
  }
});

$('verify').addEventListener('click', async () => {
  $('verify').disabled = true;
  showStatus('Confirm wallet ownership', 'Your wallet will sign a message. This does not move funds.', 'Approve the signature request in your wallet.');
  try {
    const challenge = await api('/api/nonce', { address: walletAddress });
    const signature = await signer.signMessage(challenge.message);
    await api('/api/verify', { address: walletAddress, nonce: challenge.nonce, signature });
    await refreshKycStatus();
  } catch (error) {
    $('verify').disabled = false;
    showStatus('Wallet ownership not confirmed', friendlyError(error, 'ownership'), 'Try signing again when you are ready.', 'error');
  }
});

$('attest').addEventListener('click', async () => {
  $('attest').disabled = true;
  showStatus('Preparing swap pass', 'The app is requesting a short-lived pass for this wallet.', 'Wait for the pass, then review the swap details.');
  try {
    attestation = await api('/api/attestation', { address: walletAddress });
    $('swap').disabled = false;
    $('passExpiry').textContent = '';
    updateAttestationExpiry();
    showStatus('Ready to swap', 'Your temporary swap pass is ready.', 'Enter the token addresses and amount, then choose “Approve token and swap.”', 'success');
  } catch (error) {
    $('attest').disabled = false;
    showStatus('Could not prepare swap pass', friendlyError(error), 'Refresh your identity status, then request a new pass.', 'error');
  }
});

$('swap').addEventListener('click', async () => {
  if (!attestation) {
    $('swap').disabled = true;
    showStatus('Swap pass needed', 'There is no active swap pass for this wallet.', 'Choose “Get a swap pass” first.', 'error');
    return;
  }
  if (Number(attestation.expires_at) <= Math.floor(Date.now() / 1000)) {
    updateAttestationExpiry();
    return;
  }

  let approvalConfirmed = false;
  let stage = 'validation';
  try {
    $('swap').disabled = true;
    if (BigInt(await provider.send('eth_chainId', [])) !== SEPOLIA_ID) {
      onSepolia = false;
      setConnectedControls(true);
      showStatus('Switch to Sepolia', 'Your wallet changed networks.', 'Click “Switch to Sepolia” before continuing.', 'error');
      return;
    }
    const token0 = $('token0').value.trim();
    const token1 = $('token1').value.trim();
    if (!isAddress(token0) || !isAddress(token1)) throw new Error('Enter both valid token contract addresses from the demo setup.');
    if (token0.toLowerCase() === token1.toLowerCase()) throw new Error('Choose two different token addresses.');
    const inputAmount = Number($('amount').value);
    const minimumAmount = Number($('minimum').value);
    if (!Number.isFinite(inputAmount) || inputAmount <= 0) throw new Error('Enter an amount greater than zero.');
    if (!Number.isFinite(minimumAmount) || minimumAmount < 0) throw new Error('Enter a minimum received amount of zero or more.');
    const zeroForOne = $('direction').value === '0to1';
    const inputAddress = zeroForOne ? token0 : token1;
    const input = new Contract(inputAddress, ERC20, signer);
    const decimals = await input.decimals();
    const amountIn = parseUnits($('amount').value, decimals);
    const output = new Contract(zeroForOne ? token1 : token0, ERC20, signer);
    const amountOutMin = parseUnits($('minimum').value || '0', await output.decimals());
    if (token0.toLowerCase() >= token1.toLowerCase()) {
      throw new Error('Pool Token 0 must be the lower address. Restore the Token 0 and Token 1 order shown in the demo setup.');
    }

    stage = 'approval';
    showStatus('Approve token use', 'Your wallet will ask permission for the router to use this token.', 'Review the request. Then confirm it to continue.');
    const approval = await input.approve(SEPOLIA_ROUTER, MaxUint256);
    await approval.wait();
    approvalConfirmed = true;

    const poolKey = {
      currency0: token0, currency1: token1, fee: Number($('fee').value),
      tickSpacing: Number($('spacing').value), hooks: attestation.hook_address,
    };
    const calldata = ROUTER.encodeFunctionData('swapExactTokensForTokens', [
      amountIn, amountOutMin, zeroForOne, poolKey, attestation.hook_data, walletAddress,
      Math.floor(Date.now() / 1000) + 180,
    ]);
    stage = 'swap';
    showStatus('Confirm swap', 'Your wallet will show the swap and network fee.', 'Review the details and confirm to send the swap.');
    const transaction = await signer.sendTransaction({ to: SEPOLIA_ROUTER, data: calldata });
    showStatus('Swap sent', 'Waiting for the Sepolia network to confirm it.', 'Keep this page open for the result.');
    await transaction.wait();
    showStatus('Swap complete', `Your swap was confirmed. Transaction: ${transaction.hash}`, 'You can make another swap before the pass expires.', 'success');
  } catch (error) {
    const context = stage;
    const rejected = error?.code === 4001 || error?.code === 'ACTION_REJECTED';
    const validationError = stage === 'validation';
    const heading = validationError ? 'Check swap details' : approvalConfirmed ? 'Swap not completed' : 'Token approval not completed';
    const message = friendlyError(error, context);
    const next = rejected
      ? 'No swap was sent. Choose “Approve token and swap” to try again.'
      : validationError
        ? 'Review the token addresses, amount, and pool settings, then try again.'
      : approvalConfirmed
        ? 'Token approval succeeded, but the swap did not. Check the wallet activity, then try again while the pass is active.'
        : 'No swap was sent. Check the wallet activity, then try again.';
    showStatus(heading, message, next, 'error');
  } finally {
    $('swap').disabled = !onSepolia || !attestation || Number(attestation.expires_at) <= Math.floor(Date.now() / 1000);
  }
});

window.setInterval(updateAttestationExpiry, 1000);
showStatus('Welcome', 'This test app needs a wallet connected to the Sepolia test network.', 'Choose “Connect wallet.”');
setConnectedControls(false);
