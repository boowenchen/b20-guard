// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {B20AgentGuard as Guard} from "../src/B20AgentGuard.sol";
import {MarketFixture} from "./MarketFixture.sol";

interface VmDecisionTest {
    function warp(uint256 timestamp) external;
    function roll(uint256 blockNumber) external;
    function setBlockhash(uint256 blockNumber, bytes32 blockHash) external;
    function addr(uint256 key) external returns (address);
    function randomUint(uint256 min, uint256 max) external returns (uint256);
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function prank(address sender) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function chainId(uint256) external;
    function getChainId() external view returns (uint256);
}

contract SignedDecisionTest {
    VmDecisionTest private constant vm = VmDecisionTest(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes16 private constant MARKER = 0x80218021802180218021802180218021;
    address private constant AGENT = address(0xa11ce);
    bytes32 private constant SOURCE_HASH = keccak256("fixture header");
    Guard private guard;
    MarketFixture private stock;
    uint256 private signingMaterial;

    function setUp() public {
        vm.warp(2_000_000);
        vm.roll(101);
        vm.setBlockhash(100, SOURCE_HASH);
        stock = new MarketFixture();
        guard = new Guard(address(this), address(stock));
        signingMaterial = vm.randomUint(1, type(uint128).max);
        guard.setDecisionSigner(vm.addr(signingMaterial));
        guard.configureToken(address(stock), address(stock), 3600, 50);
        guard.updateMultiplierSnapshot(address(stock), 1e18);
        guard.setTokenAllowed(AGENT, address(stock), true);
        guard.registerPolicy(AGENT, 1000e8, uint64(block.timestamp + 1 days));
        guard.setSession(uint64(block.timestamp), uint64(block.timestamp + 1 hours));
    }

    function decision(Guard.Code code) private view returns (Guard.Decision memory d) {
        d.agent = AGENT;
        d.token = address(stock);
        d.quantityE18 = 1e18;
        d.quotePriceE8 = 100e8;
        d.expectedMultiplier = 1e18;
        d.sourceBlock = 100;
        d.sourceBlockHash = SOURCE_HASH;
        d.policyHash = guard.policyHash(AGENT, address(stock));
        d.requestHash = keccak256("request");
        d.receiptHash = keccak256(abi.encode(d.requestHash, code));
        d.nonce = guard.nextNonce(AGENT);
        d.deadline = uint64(block.timestamp + 5 minutes);
        d.expectedCode = code;
    }

    function submit(Guard.Decision memory d) private returns (Guard.Code) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        vm.prank(AGENT);
        return guard.recordDecision(d, v, r, s);
    }

    function testAllowThenSignedRefusalBooksOnlyTheAllow() public {
        require(submit(decision(Guard.Code.PASS)) == Guard.Code.PASS);
        stock.setMultipliers(1_000_537_939_576_369_481, 1_000_537_939_576_369_481);
        Guard.Decision memory rejected = decision(Guard.Code.MULTIPLIER_CHANGED);
        require(submit(rejected) == Guard.Code.MULTIPLIER_CHANGED);
        require(guard.spentUsdE8(AGENT, block.timestamp / 1 days) == 100e8 && guard.nextNonce(AGENT) == 2);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(rejected));
        vm.expectRevert(Guard.InvalidNonceOrDeadline.selector);
        vm.prank(AGENT);
        guard.recordDecision(rejected, v, r, s);
    }

    function testReceiptNotionalLimitAndSignedImpact() public {
        // The shipped NVDAc 5 exact-output quote at Base 68209087.
        stock.setFeed(13343173962, block.timestamp);
        guard.configureToken(address(stock), address(stock), 3600, 200);
        guard.updateMultiplierSnapshot(address(stock), 1e18);
        guard.registerPolicy(AGENT, 600e8, uint64(block.timestamp + 1 days), 500e8, 100);
        Guard.Decision memory d = decision(Guard.Code.NOTIONAL_LIMIT);
        d.quantityE18 = 5e18;
        d.quotedCostUsdE8 = 66634878700;
        d.quotePriceE8 = 13326975740;
        d.impactBpsCeil = 4;
        require(submit(d) == Guard.Code.NOTIONAL_LIMIT);
        require(guard.spentUsdE8(AGENT, block.timestamp / 1 days) == 0);

        d = decision(Guard.Code.PRICE_IMPACT);
        d.quotedCostUsdE8 = 133e8;
        d.quotePriceE8 = 133e8;
        d.impactBpsCeil = 101;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        d.impactBpsCeil = 100;
        vm.expectRevert(Guard.InvalidDecisionSignature.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
        d.impactBpsCeil = 101;
        require(submit(d) == Guard.Code.PRICE_IMPACT);
        d = decision(Guard.Code.PASS);
        d.quotedCostUsdE8 = 133e8;
        d.quotePriceE8 = 133e8;
        d.impactBpsCeil = 100;
        require(submit(d) == Guard.Code.PASS);
    }

    function testExactCostBoundaryAndUnsignedEntry() public {
        guard.registerPolicy(AGENT, 2000e8, uint64(block.timestamp + 1 days), 500e8, 100);
        guard.registerPolicy(AGENT, 3000e8, uint64(block.timestamp + 1 days));
        Guard.Order memory o = Guard.Order(5e18, 100e8, 500e8, 100);
        (Guard.Code code,,) = guard.simulateQuotedCheck(AGENT, address(stock), o);
        require(code == Guard.Code.PASS);
        o.quotedCostUsdE8++;
        o.quotePriceE8++;
        (code,,) = guard.simulateQuotedCheck(AGENT, address(stock), o);
        require(code == Guard.Code.NOTIONAL_LIMIT);
        o.quotedCostUsdE8 = 1;
        (code,,) = guard.simulateQuotedCheck(AGENT, address(stock), o);
        require(code == Guard.Code.INVALID_ORDER);
        vm.expectRevert(abi.encodeWithSelector(Guard.Blocked.selector, Guard.Code.SIGNED_QUOTE_REQUIRED));
        vm.prank(AGENT);
        guard.validateAndRecordIntent(address(stock), 1e18, 100e8, 1e18, 0, uint64(block.timestamp));
        vm.expectRevert(Guard.InvalidConfiguration.selector);
        guard.registerPolicy(AGENT, 2000e8, uint64(block.timestamp + 1 days), 500e8, 10001);
    }

    function testReceiptHashTamperingAndClientAuthorization() public {
        Guard.Decision memory d = decision(Guard.Code.PASS);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        vm.expectRevert(Guard.Unauthorized.selector);
        guard.recordDecision(d, v, r, s);
        d.receiptHash = keccak256("different receipt");
        vm.expectRevert(Guard.InvalidDecisionSignature.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
        vm.expectRevert(Guard.Unauthorized.selector);
        vm.prank(AGENT);
        guard.setDecisionSigner(AGENT);
    }

    function testReceiptCannotBeRebookedWithNewNonce() public {
        require(submit(decision(Guard.Code.PASS)) == Guard.Code.PASS);
        Guard.Decision memory duplicate = decision(Guard.Code.PASS);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(duplicate));
        vm.expectRevert(Guard.ReceiptAlreadyRecorded.selector);
        vm.prank(AGENT);
        guard.recordDecision(duplicate,v,r,s);
        require(guard.nextNonce(AGENT) == 1);
    }

    function testChainBoundAndRevokedOperator() public {
        Guard.Decision memory d = decision(Guard.Code.PASS);
        uint256 original = vm.getChainId();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        vm.chainId(original + 1);
        vm.expectRevert(Guard.InvalidDecisionSignature.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
        vm.chainId(original);
        guard.setDecisionSigner(AGENT);
        vm.expectRevert(Guard.InvalidDecisionSignature.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
    }

    function testStaleEvidenceAndEditedPolicy() public {
        Guard.Decision memory d = decision(Guard.Code.PASS);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        vm.setBlockhash(100, keccak256("replacement header"));
        vm.expectRevert(Guard.EvidenceBlockUnavailable.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
        vm.setBlockhash(100, SOURCE_HASH);
        guard.registerPolicy(AGENT, 999e8, uint64(block.timestamp + 1 days));
        vm.expectRevert(Guard.PolicyChanged.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
    }

    function testRuntimePriceChangeAndDeadline() public {
        Guard.Decision memory d = decision(Guard.Code.PASS);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        stock.setFeed(200e8, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Guard.UnexpectedDecision.selector, Guard.Code.SPREAD_EXCEEDED));
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
        vm.warp(d.deadline + 1);
        vm.expectRevert(Guard.InvalidNonceOrDeadline.selector);
        vm.prank(AGENT);
        guard.recordDecision(d, v, r, s);
    }

    function testBoundBuilderCodeInActualCalldata() public {
        Guard.Decision memory d = decision(Guard.Code.PASS);
        d.builderCodesHash = keccak256("baseapp,morpho");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signingMaterial, guard.decisionDigest(d));
        bytes memory input = abi.encodeCall(guard.recordDecision, (d,v,r,s));
        vm.prank(AGENT);
        (bool missing,) = address(guard).call(input);
        require(!missing);
        vm.prank(AGENT);
        (bool edited,) = address(guard).call(abi.encodePacked(input, "baseapp,otherX", hex"0e00", MARKER));
        require(!edited);
        vm.prank(AGENT);
        (bool ok,) = address(guard).call(abi.encodePacked(input, "baseapp,morpho", hex"0e00", MARKER));
        require(ok && guard.nextNonce(AGENT) == 1);
    }
}
