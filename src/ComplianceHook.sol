// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IPoolManager, SwapParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";

// interface needed for actual user verificiation
interface IMsgSender {
    function msgSender() external view returns (address);
}

contract ComplianceHook is BaseHook {
    error NotVerified();
    error InvalidAttestation();
    error AttestationExpired();
    error UntrustedRouter();
    error WrongUser();
    error NotOwner();


    address public immutable trustedSigner; // backend's address
    address public immutable owner;

    mapping(address => bool) public trustedRouters;

    // constructor(IPoolManager _poolManager, address _trustedSigner) BaseHook(_poolManager) {
    //     trustedSigner = _trustedSigner;
    // }

    constructor(IPoolManager _poolManager, address _trustedSigner, address _owner) BaseHook(_poolManager) {
        trustedSigner = _trustedSigner;
        owner = _owner;
    }

    // public --> A public function can be called externally and internally
    // pure --> function declared pure promises not to read or modify the state
    // override --> (inheritance) states that this function is replacing a virtual function.
    //-------------------------------------------------------------------------------------
    // memory --> The struct Permissions is created temporarily during execution and discarded afterwards
    // storage --> persists data permanently on the blockchain between function calls.
    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: false,
            afterInitialize: false,
            beforeAddLiquidity: false,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    function setRouter(address router, bool trusted) external {
        if (msg.sender != owner) revert NotOwner();
        trustedRouters[router] = trusted;
    }

    function _beforeSwap(address sender, PoolKey calldata, SwapParams calldata, bytes calldata hookData)
        internal
        override
        view
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (hookData.length == 0) revert InvalidAttestation();

        if (!trustedRouters[sender]) revert UntrustedRouter();
        address swapper = IMsgSender(sender).msgSender();

        (address user, uint256 expiresAt, bytes memory sig) = abi.decode(hookData, (address, uint256, bytes));

        if (swapper != user) revert WrongUser();

        if (block.timestamp > expiresAt) revert AttestationExpired();

        bytes32 digest = keccak256(abi.encode(user, expiresAt, block.chainid, address(this)));
        address signer = ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(digest), sig);
        if (signer != trustedSigner) revert InvalidAttestation();

        return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    // // "calldata" is a temporary, READ-ONLY data location where arguments
    // // passed to external functions live
    // // internal --> this function cannot be called directly by external users or contracts.
    // function _beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
    //     internal
    //     override
    //     returns (bytes4, BeforeSwapDelta, uint24)
    // {
    //     revert NotVerified();
    //     // return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    // }
}
