// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {MockToken} from "../src/MockToken.sol";

contract DeployTokensScript is Script {
    function run() external {
        address owner = vm.envAddress("OWNER_ADDRESS");

        vm.startBroadcast();
        MockToken tokenA = new MockToken("Compliance Token A", "CTA", owner, 1_000_000e18);
        MockToken tokenB = new MockToken("Compliance Token B", "CTB", owner, 1_000_000e18);
        vm.stopBroadcast();

        console.log("Token A:", address(tokenA));
        console.log("Token B:", address(tokenB));
    }
}