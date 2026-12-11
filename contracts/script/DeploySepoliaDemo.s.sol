// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {B20AgentGuard} from "../src/B20AgentGuard.sol";

interface VmSepolia {
    function envAddress(string calldata variable) external returns (address);
    function startBroadcast(address broadcaster) external;
    function stopBroadcast() external;
}

/// @notice Synthetic, non-transferable test instrument. The fixture is also the only demo agent.
/// The address has no human beneficiary. No real user attestation or market price is collected.
contract SepoliaDemoFixture {
    string public constant name = "B20 Guard synthetic test fixture";
    string public constant symbol = "DEMO";
    uint8 public constant decimals = 8;
    address public immutable operator;
    uint256 public uiMultiplier = 1e18;
    uint128 public quotePriceE8 = 100e8;
    uint256 public updatedAt = block.timestamp;
    uint80 public round = 1;
    bool public paused;

    error OperatorOnly();
    error BadFixtureInput();

    modifier onlyOperator() {
        if (msg.sender != operator) revert OperatorOnly();
        _;
    }

    constructor(address operator_) {
        if (block.chainid != 84532 || operator_ == address(0)) revert BadFixtureInput();
        operator = operator_;
    }

    function getOracleParams(address token) external view returns (uint256, bool) {
        if (token != address(this)) revert BadFixtureInput();
        return (uiMultiplier, paused);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (round, int256(uint256(quotePriceE8)), updatedAt, updatedAt, round);
    }

    /// @dev Refresh the synthetic quote or stage a multiplier/pause scenario.
    function publish(uint128 priceE8, uint256 multiplierWad, bool isPaused) external onlyOperator {
        if (priceE8 == 0 || multiplierWad == 0) revert BadFixtureInput();
        quotePriceE8 = priceE8;
        uiMultiplier = multiplierWad;
        paused = isPaused;
        updatedAt = block.timestamp;
        ++round;
    }

    /// @dev Only this contract's synthetic policy and test allowance are used.
    function recordDemo(B20AgentGuard guard, uint128 quantityE18) external onlyOperator returns (uint256) {
        return guard.validateAndRecordIntent(
            address(this),
            quantityE18,
            quotePriceE8,
            uiMultiplier,
            guard.nextNonce(address(this)),
            uint64(block.timestamp)
        );
    }
}

contract DeploySepoliaDemo {
    VmSepolia private constant vm = VmSepolia(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (address guard, address token, address agent, address feed, address registry) {
        require(block.chainid == 84532, "Base Sepolia demo only");
        address owner = vm.envAddress("GUARD_OWNER");
        vm.startBroadcast(owner);
        SepoliaDemoFixture fixture = new SepoliaDemoFixture(owner);
        B20AgentGuard ledger = new B20AgentGuard(owner, address(fixture));
        token = address(fixture);
        ledger.configureToken(token, token, 1800, 50);
        ledger.updateMultiplierSnapshot(token, 1e18);
        // Synthetic fixture account, not a customer or operator declaration.
        ledger.registerPolicy(token, 1000e8, type(uint64).max);
        ledger.setTokenAllowed(token, token, true);
        ledger.setSession(uint64(block.timestamp), uint64(block.timestamp + 5 hours));
        vm.stopBroadcast();
        return (address(ledger), token, token, token, token);
    }
}
