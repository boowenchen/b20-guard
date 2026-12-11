// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {B20AgentGuard as Guard} from "../src/B20AgentGuard.sol";
import {MarketFixture} from "./MarketFixture.sol";

interface VmTest {
    function warp(uint256 timestamp) external;
    function prank(address actor) external;
    function startPrank(address actor) external;
    function stopPrank() external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata payload) external;
    function expectEmit(bool, bool, bool, bool, address) external;
}

contract B20AgentGuardTest {
    VmTest constant vm = VmTest(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 constant OPEN = 1796826600; // 2026-12-09 14:30 UTC
    uint64 constant CLOSE = OPEN + 6 hours + 30 minutes;
    address constant AGENT = address(0xA11CE);
    Guard guard;
    MarketFixture stock;

    event IntentRecorded(
        address indexed agent,
        address indexed token,
        uint256 indexed nonce,
        uint128 quantityE18,
        uint128 quotePriceE8,
        uint256 notionalUsdE8,
        uint256 multiplier
    );

    function setUp() public {
        vm.warp(OPEN + 5 minutes);
        stock = new MarketFixture();
        guard = new Guard(address(this), address(stock));
        allowAsset(address(stock));
        guard.registerPolicy(AGENT, 1000e8, CLOSE + 7 days);
        guard.setSession(OPEN, CLOSE);
    }

    function allowAsset(address token) internal {
        guard.configureToken(token, address(stock), 300, 50);
        guard.updateMultiplierSnapshot(token, 1e18);
        guard.setTokenAllowed(AGENT, token, true);
    }

    function status(uint128 qty, uint128 quote) internal view returns (Guard.Code code) {
        (code,,) = guard.simulateCheck(AGENT, address(stock), qty, quote);
    }

    function record(address token, uint128 qty, uint128 quote, uint256 nonce) internal {
        vm.prank(AGENT);
        guard.validateAndRecordIntent(token, qty, quote, 1e18, nonce, CLOSE + 7 days);
    }

    function expectBlock(Guard.Code code) internal {
        vm.expectRevert(abi.encodeWithSelector(Guard.Blocked.selector, code));
    }

    function testRecordExactBoundaryEventAndViews() public {
        (Guard.Code code, uint256 amount, uint256 room) = guard.simulateCheck(AGENT, address(stock), 10e18, 100e8);
        require(code == Guard.Code.PASS && room == 1000e8 && amount == room);
        vm.expectEmit(true, true, true, true, address(guard));
        emit IntentRecorded(AGENT, address(stock), 0, 10e18, 100e8, 1000e8, 1e18);
        record(address(stock), 10e18, 100e8, 0);
        require(guard.spentUsdE8(AGENT, block.timestamp / 1 days) == room && guard.nextNonce(AGENT) == 1);
        require(status(1, 100e8) == Guard.Code.DAILY_LIMIT);
    }

    function testCrossTokenAllowanceAndPolicyUpdateCannotResetSpent() public {
        MarketFixture second = new MarketFixture();
        allowAsset(address(second));
        record(address(stock), 8e18, 100e8, 0);
        guard.registerPolicy(AGENT, 900e8, CLOSE + 7 days);
        expectBlock(Guard.Code.DAILY_LIMIT);
        record(address(second), 2e18, 100e8, 1);
        record(address(second), 1e18, 100e8, 1);
        guard.registerPolicy(AGENT, 700e8, CLOSE + 7 days);
        require(status(1, 100e8) == Guard.Code.DAILY_LIMIT);
    }

    function testUtcDayRolloverKeepsNonce() public {
        record(address(stock), 10e18, 100e8, 0);
        vm.warp(OPEN + 1 days + 5 minutes);
        guard.setSession(OPEN + 1 days, CLOSE + 1 days);
        stock.setFeed(100e8, block.timestamp);
        record(address(stock), 10e18, 100e8, 1);
        require(guard.nextNonce(AGENT) == 2);
    }

    function testRejectedAndReplayedIntentAccounting() public {
        expectBlock(Guard.Code.SPREAD_EXCEEDED);
        record(address(stock), 1e18, 101e8, 0);
        require(guard.nextNonce(AGENT) == 0 && guard.spentUsdE8(AGENT, block.timestamp / 1 days) == 0);
        record(address(stock), 1e18, 100e8, 0);
        vm.expectRevert(Guard.InvalidNonceOrDeadline.selector);
        record(address(stock), 1e18, 100e8, 0);
        vm.expectRevert(Guard.InvalidNonceOrDeadline.selector);
        vm.prank(AGENT);
        guard.validateAndRecordIntent(address(stock), 1e18, 100e8, 1e18, 1, uint64(block.timestamp - 1));
    }

    function testPolicyAndAttestationExpiryAndRevocation() public {
        guard.registerPolicy(AGENT, 0, CLOSE);
        require(status(1e18, 100e8) == Guard.Code.POLICY_MISSING);
        guard.registerPolicy(AGENT, 1000e8, 0);
        require(status(1e18, 100e8) == Guard.Code.ATTESTATION_REQUIRED);
        guard.registerPolicy(AGENT, 1000e8, uint64(block.timestamp));
        expectBlock(Guard.Code.ATTESTATION_REQUIRED);
        record(address(stock), 1e18, 100e8, 0);
    }

    function testTokenWhitelistZeroOrderAndPause() public {
        guard.setTokenAllowed(AGENT, address(stock), false);
        require(status(1e18, 100e8) == Guard.Code.TOKEN_NOT_ALLOWED);
        guard.setTokenAllowed(AGENT, address(stock), true);
        require(status(0, 100e8) == Guard.Code.INVALID_ORDER && status(1, 0) == Guard.Code.INVALID_ORDER);
        guard.tripCircuitBreaker();
        require(status(1e18, 100e8) == Guard.Code.CIRCUIT_OPEN);
        guard.resetCircuitBreaker();
        require(status(1e18, 100e8) == Guard.Code.PASS);
    }

    function testMultiplierChangeBlocksUntilOwnerAcknowledgesExactValue() public {
        stock.setMultipliers(2e18, 2e18);
        require(status(1e18, 100e8) == Guard.Code.MULTIPLIER_CHANGED);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.updateMultiplierSnapshot(address(stock), 1e18);
        guard.updateMultiplierSnapshot(address(stock), 2e18);
        expectBlock(Guard.Code.MULTIPLIER_CHANGED);
        record(address(stock), 1e18, 100e8, 0);
        vm.prank(AGENT);
        uint256 amount = guard.validateAndRecordIntent(address(stock), 1e18, 100e8, 2e18, 0, CLOSE);
        require(amount == 100e8); // NAV is already multiplier-adjusted.
    }

    function testRegistryMismatchPauseAndBrokenSource() public {
        stock.setMultipliers(1e18, 2e18);
        require(status(1e18, 100e8) == Guard.Code.MULTIPLIER_CHANGED);
        stock.setPaused(true);
        require(status(1e18, 100e8) == Guard.Code.SOURCE_UNAVAILABLE);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.updateMultiplierSnapshot(address(stock), 1e18);
        stock.setBroken(true);
        require(status(1e18, 100e8) == Guard.Code.SOURCE_UNAVAILABLE);
    }

    function testSessionOpenCloseAndPriorDay() public {
        vm.warp(OPEN - 1);
        require(status(1e18, 100e8) == Guard.Code.MARKET_CLOSED);
        vm.warp(OPEN);
        stock.setFeed(100e8, OPEN);
        require(status(1e18, 100e8) == Guard.Code.PASS);
        vm.warp(CLOSE);
        require(status(1e18, 100e8) == Guard.Code.MARKET_CLOSED);
        vm.warp(CLOSE + 3 days);
        require(status(1e18, 100e8) == Guard.Code.MARKET_CLOSED);
    }

    function testBatchSessionBoundariesAndAtomicReplacement() public {
        uint64[] memory opens = new uint64[](2);
        uint64[] memory closes = new uint64[](2);
        opens[0] = OPEN;
        closes[0] = CLOSE;
        opens[1] = OPEN + 1 days;
        closes[1] = opens[1] + 3 hours;
        bytes32 original = guard.policyHash(AGENT, address(stock));
        guard.setSessions(opens, closes);
        require(guard.policyHash(AGENT, address(stock)) != original);
        vm.warp(CLOSE);
        require(status(1e18, 100e8) == Guard.Code.MARKET_CLOSED);
        vm.warp(opens[1]);
        stock.setFeed(100e8, opens[1] - 1);
        require(status(1e18, 100e8) == Guard.Code.STALE_FEED);
        stock.setFeed(100e8, opens[1]);
        require(status(1e18, 100e8) == Guard.Code.PASS);
        vm.warp(closes[1]);
        require(status(1e18, 100e8) == Guard.Code.MARKET_CLOSED);

        bytes32 schedule = guard.sessionsHash();
        opens[1] = OPEN + 1;
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.setSessions(opens, closes);
        opens[1] = OPEN - 1;
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.setSessions(opens, closes);
        require(guard.sessionsHash() == schedule);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.setSessions(opens, new uint64[](1));
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.setSessions(new uint64[](0), new uint64[](0));
        vm.prank(AGENT);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.setSessions(opens, closes);

        guard.setSession(OPEN, CLOSE);
        require(guard.policyHash(AGENT, address(stock)) == original);
    }

    function testFeedAgeInclusiveFutureAndPreOpenPrice() public {
        stock.setFeed(100e8, block.timestamp - 300);
        require(status(1e18, 100e8) == Guard.Code.PASS);
        vm.warp(block.timestamp + 1);
        require(status(1e18, 100e8) == Guard.Code.STALE_FEED);
        stock.setFeed(100e8, block.timestamp + 1);
        require(status(1e18, 100e8) == Guard.Code.STALE_FEED);
        vm.warp(OPEN + 1);
        stock.setFeed(100e8, OPEN - 1);
        require(status(1e18, 100e8) == Guard.Code.STALE_FEED);
    }

    function testPriceAndRoundFailClosed() public {
        stock.setFeed(0, block.timestamp);
        require(status(1e18, 1) == Guard.Code.SOURCE_UNAVAILABLE);
        stock.setFeed(-1, block.timestamp);
        require(status(1e18, 1) == Guard.Code.SOURCE_UNAVAILABLE);
        stock.setFeed(100e8, block.timestamp);
        stock.setRound(2, 1);
        require(status(1e18, 100e8) == Guard.Code.SOURCE_UNAVAILABLE);
    }

    function testQuoteOnBothSidesOfSpreadBoundary() public view {
        require(status(1e18, 10050000000) == Guard.Code.PASS && status(1e18, 9950000000) == Guard.Code.PASS);
        require(status(1e18, 10050000001) == Guard.Code.SPREAD_EXCEEDED);
        require(status(1e18, 9949999999) == Guard.Code.SPREAD_EXCEEDED);
    }

    function testAccessControlAndIdentityBinding() public {
        vm.startPrank(AGENT);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.registerPolicy(AGENT, type(uint128).max, CLOSE);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.configureToken(address(stock), address(stock), 300, 50);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.setTokenAllowed(AGENT, address(stock), true);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.setSession(OPEN, CLOSE);
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.tripCircuitBreaker();
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.resetCircuitBreaker();
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.updateMultiplierSnapshot(address(stock), 1e18);
        vm.stopPrank();
        vm.prank(address(0xBAD));
        expectBlock(Guard.Code.POLICY_MISSING);
        guard.validateAndRecordIntent(address(stock), 1e18, 100e8, 1e18, 0, CLOSE);
    }

    function testInvalidConfiguration() public {
        stock.setDecimals(6);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.configureToken(address(stock), address(stock), 300, 50);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.setSession(OPEN, CLOSE + 1);
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        new Guard(address(0), address(stock));
    }

    function testFuzzNotionalRoundsUp(uint128 qty) public {
        if (qty == 0) qty = 1;
        guard.registerPolicy(AGENT, type(uint128).max, CLOSE);
        (Guard.Code code, uint256 amount,) = guard.simulateCheck(AGENT, address(stock), qty, 100e8);
        uint256 gross = uint256(qty) * 100e8;
        require(code == Guard.Code.PASS && amount * 1e18 >= gross && (amount - 1) * 1e18 < gross);
    }

    function testFuzzMultiplierJump(uint128 next) public {
        if (next == 0 || next == 1e18) next = 1e18 + 1;
        stock.setMultipliers(next, next);
        require(status(1e18, 100e8) == Guard.Code.MULTIPLIER_CHANGED);
    }

    function testFuzzAllowanceAndStaleAge(uint96 units, uint16 elapsed) public {
        uint128 qty = uint128(units) + 1;
        Guard.Code expected = qty > 10e18 ? Guard.Code.DAILY_LIMIT : Guard.Code.PASS;
        require(status(qty, 100e8) == expected);
        vm.warp(OPEN + 300 + (elapsed % 20000));
        require(status(qty, 100e8) == (elapsed % 20000 > 300 ? Guard.Code.STALE_FEED : expected));
    }
}
