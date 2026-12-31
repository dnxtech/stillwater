// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PallasCheck} from "./PallasCheck.sol";

/// Test-only entry point for the curve check.
contract PallasHarness {
    function isMulBase(uint256 k, uint256 x, uint256 y) external pure returns (bool) {
        return PallasCheck.isMulBase(k, x, y);
    }
}
