// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseScript} from "./base/BaseScript.sol";
import {ComplianceHook} from "../src/ComplianceHook.sol";

/// @notice Allows the configured Hookmate router to report the real swapper.
contract TrustRouterScript is BaseScript {
    function run() external {
        require(block.chainid == 11155111, "TrustRouterScript: Sepolia only");
        address hookAddress = vm.envAddress("HOOK_ADDRESS");
        require(hookAddress.code.length > 0, "TrustRouterScript: hook is not deployed");

        vm.startBroadcast();
        ComplianceHook(hookAddress).setRouter(address(swapRouter), true);
        vm.stopBroadcast();
    }
}
