// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {B20AgentGuard} from "../src/B20AgentGuard.sol";

interface VmDeploy {
    function envAddress(string calldata name) external returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

contract DeployB20Guard {
    VmDeploy private constant vm = VmDeploy(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (B20AgentGuard guard) {
        address owner = vm.envAddress("GUARD_OWNER");
        address registry = vm.envAddress("B20_ORACLE_REGISTRY");
        vm.startBroadcast();
        guard = new B20AgentGuard(owner, registry);
        vm.stopBroadcast();
    }
}
