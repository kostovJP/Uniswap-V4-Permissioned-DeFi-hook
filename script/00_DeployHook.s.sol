// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console} from "forge-std/console.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";

import {BaseScript} from "./base/BaseScript.sol";

import {ComplianceHook} from "../src/ComplianceHook.sol";

/// @notice Mines the address and deploys ComplianceHook
contract DeployHookScript is BaseScript {
    function run() public {
        require(block.chainid == 11155111, "DeployHookScript: Sepolia only");
        require(
            address(poolManager) == address(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543),
            "DeployHookScript: unexpected Sepolia PoolManager"
        );
        require(address(swapRouter).code.length > 0, "DeployHookScript: Sepolia router has no code");
        (bool supportsMsgSender,) = address(swapRouter).staticcall(abi.encodeWithSelector(bytes4(keccak256("msgSender()"))));
        require(supportsMsgSender, "DeployHookScript: router does not implement msgSender()");

        // Only beforeSwap: must match getHookPermissions()
        uint160 flags = uint160(Hooks.BEFORE_SWAP_FLAG);

        address trustedSigner = vm.envAddress("TRUSTED_SIGNER_ADDRESS");
        address owner = vm.envAddress("OWNER_ADDRESS");

        console.log("Chain ID:", block.chainid);
        console.log("PoolManager:", address(poolManager));
        console.log("SwapRouter:", address(swapRouter));

        // Constructor args are part of the mined address, so they must match the deploy call below
        bytes memory constructorArgs = abi.encode(poolManager, trustedSigner, owner);
        (address hookAddress, bytes32 salt) =
            HookMiner.find(CREATE2_FACTORY, flags, type(ComplianceHook).creationCode, constructorArgs);

        vm.startBroadcast();
        ComplianceHook hook = new ComplianceHook{salt: salt}(poolManager, trustedSigner, owner);
        vm.stopBroadcast();

        require(address(hook) == hookAddress, "DeployHookScript: Hook Address Mismatch");
        console.log("ComplianceHook deployed at:", address(hook));
    }
}
