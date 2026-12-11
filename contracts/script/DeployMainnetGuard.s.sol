// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {B20AgentGuard} from "../src/B20AgentGuard.sol";

interface VmMainnet {
    function envAddress(string calldata variable) external returns (address);
    function startBroadcast(address sender) external;
    function stopBroadcast() external;
}

/// @notice Forge script run in simulation. GUARD_OWNER is a public address.
contract DeployMainnetGuard {
    VmMainnet private constant vm = VmMainnet(address(uint160(uint256(keccak256("hevm cheat code")))));
    address public constant COINBASE_B20_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;

    function run() external returns (B20AgentGuard deployed) {
        require(block.chainid == 8453 && COINBASE_B20_REGISTRY.code.length != 0, "Base mainnet registry required");
        address owner = vm.envAddress("GUARD_OWNER");
        vm.startBroadcast(owner);
        deployed = new B20AgentGuard(owner, COINBASE_B20_REGISTRY);
        vm.stopBroadcast();
    }
}
