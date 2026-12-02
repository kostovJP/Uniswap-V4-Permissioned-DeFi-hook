// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {CurrencyLibrary, Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {LiquidityAmounts} from "@uniswap/v4-core/test/utils/LiquidityAmounts.sol";
import {IPositionManager} from "@uniswap/v4-periphery/src/interfaces/IPositionManager.sol";
import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";

import {EasyPosm} from "./utils/libraries/EasyPosm.sol";

import {ComplianceHook} from "../src/ComplianceHook.sol";
import {BaseTest} from "./utils/BaseTest.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

// one-function interface
interface IMsgSender {
    function msgSender() external view returns (address);
}

contract ComplianceHookTest is BaseTest {
    using EasyPosm for IPositionManager;
    using PoolIdLibrary for PoolKey;
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;

    Currency currency0;
    Currency currency1;

    PoolKey poolKey;

    ComplianceHook hook;
    PoolId poolId;

    uint256 tokenId;
    int24 tickLower;
    int24 tickUpper;
    uint256 signerPk = 0xA11CE;
    address signer;

    function setUp() public {
        deployArtifactsAndLabel();

        (currency0, currency1) = deployCurrencyPair();

        // only beforeSwap, to match getHookPermissions()
        address flags = address(
            uint160(Hooks.BEFORE_SWAP_FLAG) ^ (0x4444 << 144) // namespace the hook to avoid collision
        );

        signer = vm.addr(signerPk);
        bytes memory constructorArgs = abi.encode(poolManager, signer, address(this));

        deployCodeTo("ComplianceHook.sol:ComplianceHook", constructorArgs, flags);
        hook = ComplianceHook(flags);
        hook.setRouter(address(swapRouter), true);

        // create the pool
        poolKey = PoolKey(currency0, currency1, 3000, 60, IHooks(hook));
        poolId = poolKey.toId();
        poolManager.initialize(poolKey, Constants.SQRT_PRICE_1_1);

        // provide full range liquidity to the pool
        tickLower = TickMath.minUsableTick(poolKey.tickSpacing);
        tickUpper = TickMath.maxUsableTick(poolKey.tickSpacing);

        uint128 liquidityAmount = 100e18;

        (uint256 amount0Expected, uint256 amount1Expected) = LiquidityAmounts.getAmountsForLiquidity(
            Constants.SQRT_PRICE_1_1,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            liquidityAmount
        );

        (tokenId,) = positionManager.mint(
            poolKey,
            tickLower,
            tickUpper,
            liquidityAmount,
            amount0Expected + 1,
            amount1Expected + 1,
            address(this),
            block.timestamp,
            Constants.ZERO_BYTES
        );
    }

    // function test_SwapIsBlocked() public {
    //     vm.expectRevert();
    //     swapRouter.swapExactTokensForTokens({
    //         amountIn: 1e18,
    //         amountOutMin: 0,
    //         zeroForOne: true,
    //         poolKey: poolKey,
    //         hookData: Constants.ZERO_BYTES,
    //         receiver: address(this),
    //         deadline: block.timestamp + 1
    //     });
    // }

    function _attestation(address user, uint256 expiresAt, uint256 pk) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encode(user, expiresAt, block.chainid, address(hook)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, MessageHashUtils.toEthSignedMessageHash(digest));
        return abi.encode(user, expiresAt, abi.encodePacked(r, s, v));
    }

    function _swap(bytes memory hookData) internal {
        swapRouter.swapExactTokensForTokens({
            amountIn: 1e18,
            amountOutMin: 0,
            zeroForOne: true,
            poolKey: poolKey,
            hookData: hookData,
            receiver: address(this),
            deadline: block.timestamp + 1
        });
    }

    function test_ValidAttestation_Swaps() public {
        _swap(_attestation(address(this), block.timestamp + 1 hours, signerPk));
    }

    function test_WrongSigner_Reverts() public {
        vm.expectRevert();
        _swap(_attestation(address(this), block.timestamp + 1 hours, 0xB0B));
    }

    function test_Expired_Reverts() public {
        vm.expectRevert();
        _swap(_attestation(address(this), block.timestamp - 1, signerPk));
    }

    function test_NoHookData_Reverts() public {
        vm.expectRevert();
        _swap("");
    }

    // temporary test:
    // checks if the router I am currently using, implements msgSender()
    // msgSender() --> used to get the original user
    function test_RouterHasMsgSender() public {
        try IMsgSender(address(swapRouter)).msgSender() returns (address a) {
            emit log_address(a); // implemented (returns 0 outside a swap)
        } catch {
            emit log("router does not implement msgSender");
        }
    }

    function test_WrongWallet_Reverts() public {
        // valid signature, but issued for someone other than the swapper
        vm.expectRevert();
        _swap(_attestation(address(0xBEEF), block.timestamp + 1 hours, signerPk));
    }

    function test_UntrustedRouter_Reverts() public {
        hook.setRouter(address(swapRouter), false);
        vm.expectRevert();
        _swap(_attestation(address(this), block.timestamp + 1 hours, signerPk));
    }

    function test_PythonGeneratedAttestation() public {
        bytes memory hookData = hex"0000000000000000000000007fa9385be102ac3eac297483dd6233d62b3e149600000000000000000000000000000000000000000000000000000000f486570000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000041f37712a1ce71cd27bdbd688664a05994b5e823e0d5f17515fef445be56cc69a20de9eee75be0ae8655d464f580511b3d3082e2b2cb51f392d71808514ebf03f01c00000000000000000000000000000000000000000000000000000000000000";
        _swap(hookData); // must succeed
    }
}
