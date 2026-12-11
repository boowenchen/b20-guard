// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SepoliaDemoFixture} from "../script/DeploySepoliaDemo.s.sol";
import {B20AgentGuard as Guard} from "../src/B20AgentGuard.sol";

interface VmFixtureTest {
    function chainId(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function warp(uint256) external;
}

contract SepoliaDemoTest {
    VmFixtureTest constant vm = VmFixtureTest(address(uint160(uint256(keccak256("hevm cheat code")))));

    function testSepoliaOnlyAndOperatorControl() public {
        vm.chainId(8453);
        vm.expectRevert(SepoliaDemoFixture.BadFixtureInput.selector);
        new SepoliaDemoFixture(address(this));
        vm.chainId(84532);
        SepoliaDemoFixture fixture = new SepoliaDemoFixture(address(this));
        vm.prank(address(9));
        vm.expectRevert(SepoliaDemoFixture.OperatorOnly.selector);
        fixture.publish(100e8, 2e18, false);
        vm.prank(address(9));
        vm.expectRevert(SepoliaDemoFixture.OperatorOnly.selector);
        fixture.recordDemo(Guard(address(0)), 1e18);
    }

    function testSyntheticAgentSessionAndRefresh() public {
        vm.chainId(84532);
        vm.warp(200000);
        SepoliaDemoFixture fixture = new SepoliaDemoFixture(address(this));
        address instrument = address(fixture);
        Guard guard = new Guard(address(this), instrument);
        guard.configureToken(instrument, instrument, 1800, 50);
        guard.updateMultiplierSnapshot(instrument, 1e18);
        guard.registerPolicy(instrument, 1000e8, type(uint64).max);
        guard.setTokenAllowed(instrument, instrument, true);
        guard.setSession(200000, 218000);
        require(fixture.recordDemo(guard, 1e18) == 100e8);
        require(guard.nextNonce(instrument) == 1);
        vm.warp(201801);
        (Guard.Code stale,,) = guard.simulateCheck(instrument, instrument, 1e18, 100e8);
        require(stale == Guard.Code.STALE_FEED);
        vm.warp(218000);
        (Guard.Code closed,,) = guard.simulateCheck(instrument, instrument, 1e18, 100e8);
        require(closed == Guard.Code.MARKET_CLOSED);
        guard.setSession(218000, 236000);
        fixture.publish(100e8, 1e18, false);
        require(fixture.recordDemo(guard, 1e18) == 100e8);
    }
}
