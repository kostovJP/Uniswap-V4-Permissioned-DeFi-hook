import { BrowserProvider, Contract, Interface, MaxUint256, ZeroAddress, parseUnits } from 'ethers';
import './style.css';

const API = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000';
const SEPOLIA_ID = 11155111n;
const SEPOLIA_ROUTER = '0xf13D190e9117920c703d79B5F33732e10049b115';
const ERC20 = ['function decimals() view returns (uint8)', 'function approve(address spender,uint256 value) returns (bool)'];
const ROUTER = new Interface([
  'function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,bool zeroForOne,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bytes hookData,address receiver,uint256 deadline) payable returns (int256)',
]);

let provider;
let signer;
let walletAddress;
let attestation;

const $ = (id) => document.getElementById(id);
function status(message, kind = '') {
  $('status').textContent = message;
  $('status').className = `status ${kind}`;
}
async function api(path, body) {
  const response = await fetch(`${API}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || `API returned ${response.status}`);
  return data;
}

$('connect').addEventListener('click', async () => {
  try {
    if (!window.ethereum) throw new Error('Install or unlock an injected wallet such as MetaMask.');
    provider = new BrowserProvider(window.ethereum);
    await provider.send('eth_requestAccounts', []);
    signer = await provider.getSigner();
    walletAddress = await signer.getAddress();
    const network = await provider.getNetwork();
    if (network.chainId !== SEPOLIA_ID) {
      await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] });
      provider = new BrowserProvider(window.ethereum);
      signer = await provider.getSigner();
      walletAddress = await signer.getAddress();
    }
    $('wallet').textContent = walletAddress;
    const statusResponse = await fetch(`${API}/api/status/${walletAddress}`);
    const walletStatus = await statusResponse.json();
    if (!statusResponse.ok) throw new Error(walletStatus.detail || 'Unable to read wallet status.');
    $('verify').disabled = walletStatus.status !== 'KYC_APPROVED';
    $('attest').disabled = walletStatus.status !== 'VERIFIED';
    $('connect').textContent = 'Wallet connected';
    if (walletStatus.status === 'VERIFIED') {
      status('Wallet is verified. Request a fresh attestation.', 'success');
    } else if (walletStatus.status === 'KYC_APPROVED') {
      status('Mock KYC approved. Sign the wallet verification message.', 'success');
    } else {
      status('Wallet connected. Ask the mock-KYC administrator to approve this address.');
    }
  } catch (error) { status(error.message, 'error'); }
});

$('verify').addEventListener('click', async () => {
  try {
    status('Requesting a one-time wallet challenge…');
    const challenge = await api('/api/nonce', { address: walletAddress });
    const signature = await signer.signMessage(challenge.message);
    await api('/api/verify', { address: walletAddress, nonce: challenge.nonce, signature });
    $('attest').disabled = false;
    status('Wallet signature verified. Request an attestation.', 'success');
  } catch (error) { status(error.message, 'error'); }
});

$('attest').addEventListener('click', async () => {
  try {
    attestation = await api('/api/attestation', { address: walletAddress });
    $('swap').disabled = false;
    status(`Attestation ready until ${new Date(attestation.expires_at * 1000).toLocaleTimeString()}.`, 'success');
  } catch (error) { status(error.message, 'error'); }
});

$('swap').addEventListener('click', async () => {
  try {
    if (!attestation) throw new Error('Request an attestation first.');
    if (BigInt(await provider.send('eth_chainId', [])) !== SEPOLIA_ID) throw new Error('Switch the wallet to Sepolia.');
    const token0 = $('token0').value.trim();
    const token1 = $('token1').value.trim();
    if (!token0 || !token1) throw new Error('Enter both token addresses for an initialized hook pool.');
    const zeroForOne = $('direction').checked;
    const inputAddress = zeroForOne ? token0 : token1;
    const input = new Contract(inputAddress, ERC20, signer);
    const decimals = await input.decimals();
    const amountIn = parseUnits($('amount').value, decimals);
    const output = new Contract(zeroForOne ? token1 : token0, ERC20, signer);
    const amountOutMin = parseUnits($('minimum').value || '0', await output.decimals());
    if (token0.toLowerCase() >= token1.toLowerCase()) {
      throw new Error('Enter currencies in PoolKey order: token 0 must have the lower address.');
    }

    status('Approve the input token in your wallet…');
    const approval = await input.approve(SEPOLIA_ROUTER, MaxUint256);
    await approval.wait();

    const poolKey = {
      currency0: token0, currency1: token1, fee: Number($('fee').value),
      tickSpacing: Number($('spacing').value), hooks: attestation.hook_address,
    };
    const calldata = ROUTER.encodeFunctionData('swapExactTokensForTokens', [
      amountIn, amountOutMin, zeroForOne, poolKey, attestation.hook_data, walletAddress,
      Math.floor(Date.now() / 1000) + 180,
    ]);
    status('Confirm the permissioned swap in your wallet…');
    const transaction = await signer.sendTransaction({ to: SEPOLIA_ROUTER, data: calldata });
    await transaction.wait();
    status(`Swap confirmed: ${transaction.hash}`, 'success');
  } catch (error) { status(error.shortMessage || error.message, 'error'); }
});
