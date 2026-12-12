// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Testnet-only token. Anyone can mint, so never use it on a real network.
contract MockToken is ERC20 {
    constructor(string memory name_, string memory symbol_, address mintTo, uint256 amount)
        ERC20(name_, symbol_)
    {
        _mint(mintTo, amount);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}