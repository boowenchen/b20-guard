// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IB20 {
    function uiMultiplier() external view returns (uint256);
}

interface IOracleRegistry {
    function getOracleParams(address token) external view returns (uint256, bool);
}

interface INavFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Zero-custody intent ledger. Prices are USD per raw B20 token in E8.
/// Quantity is the number of raw tokens normalized to E18, before UI/share conversion.
contract B20AgentGuard {
    enum Code {
        PASS,
        CIRCUIT_OPEN,
        POLICY_MISSING,
        ATTESTATION_REQUIRED,
        TOKEN_NOT_ALLOWED,
        INVALID_ORDER,
        SOURCE_UNAVAILABLE,
        MULTIPLIER_CHANGED,
        MARKET_CLOSED,
        STALE_FEED,
        SPREAD_EXCEEDED,
        DAILY_LIMIT,
        NOTIONAL_LIMIT,
        PRICE_IMPACT,
        SIGNED_QUOTE_REQUIRED,
        NAV_DEVIATION
    }

    struct Policy {
        uint128 dailyLimitUsdE8;
        uint64 nonUsAttestedUntil;
        uint128 maxOrderUsdE8;
        uint16 maxImpactBps;
        bool enforceQuote;
    }

    struct Session {
        uint64 open;
        uint64 close;
    }

    struct Order {
        uint128 quantityE18;
        uint128 quotePriceE8;
        uint128 quotedCostUsdE8;
        uint16 impactBpsCeil;
    }

    struct Asset {
        address feed;
        uint32 maxAge;
        uint16 maxSpreadBps;
        uint256 multiplierSnapshot;
    }

    struct MarketData {
        uint256 tokenMultiplier;
        uint256 registryMultiplier;
        bool paused;
        uint128 navE8;
        uint256 updatedAt;
    }

    /// @dev The receipt hash commits to the complete signed offchain document. The request hash
    /// identifies its request. Market policy is independently enforced again in the booking block.
    struct Decision {
        address agent;
        address token;
        uint128 quantityE18;
        uint128 quotePriceE8;
        uint128 quotedCostUsdE8;
        uint16 impactBpsCeil;
        uint256 expectedMultiplier;
        uint64 sourceBlock;
        bytes32 sourceBlockHash;
        bytes32 policyHash;
        bytes32 requestHash;
        bytes32 receiptHash;
        bytes32 builderCodesHash;
        uint256 nonce;
        uint64 deadline;
        Code expectedCode;
    }

    bytes32 public constant DECISION_TYPEHASH = keccak256(
        "Decision(address agent,address token,uint128 quantityE18,uint128 quotePriceE8,uint128 quotedCostUsdE8,uint16 impactBpsCeil,uint256 expectedMultiplier,uint64 sourceBlock,bytes32 sourceBlockHash,bytes32 policyHash,bytes32 requestHash,bytes32 receiptHash,bytes32 builderCodesHash,uint256 nonce,uint64 deadline,uint8 expectedCode)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes16 private constant ERC8021 = 0x80218021802180218021802180218021;
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable owner;
    address public decisionSigner;
    IOracleRegistry public immutable oracleRegistry;
    bool public circuitOpen;
    Session[] public sessions;
    bytes32 public sessionsHash;
    mapping(address => Policy) public policies;
    mapping(address => Asset) public assets;
    mapping(address => mapping(address => bool)) public tokenAllowed;
    mapping(address => mapping(uint256 => uint256)) public spentUsdE8;
    mapping(address => uint256) public nextNonce;
    mapping(address => mapping(bytes32 => bool)) public recordedReceipts;

    error Unauthorized();
    error InvalidConfiguration();
    error Blocked(Code code);
    error InvalidNonceOrDeadline();
    error InvalidDecisionSignature();
    error ReceiptAlreadyRecorded();
    error EvidenceBlockUnavailable();
    error PolicyChanged();
    error UnexpectedDecision(Code actual);
    error InvalidBuilderSuffix();

    event PolicyRegistered(address indexed agent, uint128 dailyLimitUsdE8, uint64 nonUsAttestedUntil);
    event QuotePolicySet(address indexed agent, uint128 maxOrderUsdE8, uint16 maxImpactBps);
    event AssetConfigured(address indexed token, address indexed feed, uint32 maxAge, uint16 maxSpreadBps);
    event TokenPermission(address indexed agent, address indexed token, bool allowed);
    event SessionSet(uint64 opensAt, uint64 closesAt);
    event MultiplierSnapshotUpdated(address indexed token, uint256 previous, uint256 current);
    event CircuitChanged(bool open);
    event DecisionSignerChanged(address indexed signer);
    event DecisionRecorded(
        address indexed agent,
        bytes32 indexed requestHash,
        bytes32 indexed receiptHash,
        address signer,
        bytes32 digest,
        bool allowed,
        Code reasonCode,
        uint256 bookedUsdE8,
        bytes32 builderCodesHash
    );
    event IntentRecorded(
        address indexed agent,
        address indexed token,
        uint256 indexed nonce,
        uint128 quantityE18,
        uint128 quotePriceE8,
        uint256 notionalUsdE8,
        uint256 multiplier
    );

    constructor(address owner_, address registry_) {
        if (owner_ == address(0) || registry_ == address(0)) revert InvalidConfiguration();
        owner = owner_;
        decisionSigner = owner_;
        oracleRegistry = IOracleRegistry(registry_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    function setDecisionSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert InvalidConfiguration();
        decisionSigner = signer;
        emit DecisionSignerChanged(signer);
    }

    function policyHash(address agent, address token) public view returns (bytes32) {
        return keccak256(
            abi.encode(policies[agent], tokenAllowed[agent][token], assets[token], circuitOpen, sessionsHash)
        );
    }

    function decisionDigest(Decision calldata decision) public view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPEHASH, keccak256("sidecoo B20 Guard"), keccak256("3"), block.chainid, address(this)
        ));
        return keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(DECISION_TYPEHASH, decision))));
    }

    /// @dev Owner records a beneficiary declaration already received. Zero expiry revokes it.
    function registerPolicy(address agent, uint128 dailyLimitUsdE8, uint64 nonUsAttestedUntil) public onlyOwner {
        if (agent == address(0)) revert InvalidConfiguration();
        Policy storage policy = policies[agent];
        policy.dailyLimitUsdE8 = dailyLimitUsdE8;
        policy.nonUsAttestedUntil = nonUsAttestedUntil;
        emit PolicyRegistered(agent, dailyLimitUsdE8, nonUsAttestedUntil);
    }

    function registerPolicy(
        address agent, uint128 dailyLimitUsdE8, uint64 nonUsAttestedUntil, uint128 maxOrderUsdE8, uint16 maxImpactBps
    ) external onlyOwner {
        if (maxImpactBps > 10000) revert InvalidConfiguration();
        registerPolicy(agent, dailyLimitUsdE8, nonUsAttestedUntil);
        Policy storage policy = policies[agent];
        policy.maxOrderUsdE8 = maxOrderUsdE8;
        policy.maxImpactBps = maxImpactBps;
        policy.enforceQuote = true;
        emit QuotePolicySet(agent, maxOrderUsdE8, maxImpactBps);
    }

    function configureToken(address token, address feed, uint32 maxAge, uint16 maxSpreadBps) external onlyOwner {
        if (token == address(0) || maxAge == 0 || maxSpreadBps > 10000 || INavFeed(feed).decimals() != 8) {
            revert InvalidConfiguration();
        }
        // An updated feed needs a new, independently acknowledged baseline.
        assets[token] = Asset(feed, maxAge, maxSpreadBps, 0);
        emit AssetConfigured(token, feed, maxAge, maxSpreadBps);
    }

    function setTokenAllowed(address agent, address token, bool allowed) external onlyOwner {
        tokenAllowed[agent][token] = allowed;
        emit TokenPermission(agent, token, allowed);
    }

    /// @notice Replace the complete calendar with one dated session.
    function setSession(uint64 opensAt, uint64 closesAt) external onlyOwner {
        delete sessions;
        _appendSession(opensAt, closesAt);
        sessionsHash = keccak256(abi.encode(sessions));
    }

    /// @notice Replace the complete calendar atomically. Intervals are sorted and half-open.
    function setSessions(uint64[] calldata opens, uint64[] calldata closes) external onlyOwner {
        if (opens.length != closes.length || opens.length == 0) revert InvalidConfiguration();
        delete sessions;
        for (uint256 i; i < opens.length; ++i) {
            if (i > 0 && opens[i] < closes[i - 1]) revert InvalidConfiguration();
            _appendSession(opens[i], closes[i]);
        }
        sessionsHash = keccak256(abi.encode(sessions));
    }

    function _appendSession(uint64 opensAt, uint64 closesAt) private {
        if (closesAt <= opensAt || closesAt - opensAt > 6 hours + 30 minutes) revert InvalidConfiguration();
        sessions.push(Session(opensAt, closesAt));
        emit SessionSet(opensAt, closesAt);
    }

    // Most recent session with open <= now, or the first upcoming session.
    function _session() private view returns (Session memory) {
        uint256 hi = sessions.length;
        if (hi == 0) return Session(0, 0);
        uint256 lo;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (sessions[mid].open <= block.timestamp) lo = mid + 1;
            else hi = mid;
        }
        return sessions[lo == 0 ? 0 : lo - 1];
    }

    function sessionOpen() external view returns (uint64) { return _session().open; }
    function sessionClose() external view returns (uint64) { return _session().close; }

    function updateMultiplierSnapshot(address token, uint256 expected) external onlyOwner {
        Asset storage asset = assets[token];
        if (asset.feed == address(0) || expected == 0) revert InvalidConfiguration();
        (uint256 registryMultiplier, bool paused) = oracleRegistry.getOracleParams(token);
        if (paused || registryMultiplier != expected || IB20(token).uiMultiplier() != expected) {
            revert InvalidConfiguration();
        }
        emit MultiplierSnapshotUpdated(token, asset.multiplierSnapshot, expected);
        asset.multiplierSnapshot = expected;
    }

    function tripCircuitBreaker() external onlyOwner {
        circuitOpen = true;
        emit CircuitChanged(true);
    }

    function resetCircuitBreaker() external onlyOwner {
        circuitOpen = false;
        emit CircuitChanged(false);
    }

    /// @dev Separate external view so aggregator/precompile reverts and bad ABI become a denial code.
    function readMarketData(address token) external view returns (MarketData memory data) {
        data.tokenMultiplier = IB20(token).uiMultiplier();
        (data.registryMultiplier, data.paused) = oracleRegistry.getOracleParams(token);
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) =
            INavFeed(assets[token].feed).latestRoundData();
        if (roundId == 0 || answeredInRound < roundId || answer <= 0 || uint256(answer) > type(uint128).max) {
            revert InvalidConfiguration();
        }
        data.navE8 = uint128(uint256(answer));
        data.updatedAt = updatedAt;
    }

    function simulateCheck(address agent, address token, uint128 quantityE18, uint128 quotePriceE8)
        public
        view
        returns (Code code, uint256 notionalUsdE8, uint256 remainingUsdE8)
    {
        return _check(agent, token, Order(quantityE18, quotePriceE8, 0, 0));
    }

    /// @notice Preview using the same exact quote operands as a signed decision.
    function simulateQuotedCheck(address agent, address token, Order calldata order)
        external view returns (Code, uint256, uint256)
    {
        return _check(agent, token, order);
    }

    function _check(address agent, address token, Order memory order)
        private view returns (Code, uint256, uint256)
    {
        Policy memory policy = policies[agent];
        uint256 spent = spentUsdE8[agent][block.timestamp / 1 days];
        uint256 room = spent < policy.dailyLimitUsdE8 ? policy.dailyLimitUsdE8 - spent : 0;
        if (circuitOpen) return (Code.CIRCUIT_OPEN, 0, room);
        if (policy.dailyLimitUsdE8 == 0) return (Code.POLICY_MISSING, 0, room);
        if (block.timestamp >= policy.nonUsAttestedUntil) return (Code.ATTESTATION_REQUIRED, 0, room);
        Asset storage asset = assets[token];
        if (!tokenAllowed[agent][token] || asset.feed == address(0)) return (Code.TOKEN_NOT_ALLOWED, 0, room);
        if (order.quantityE18 == 0 || order.quotePriceE8 == 0) return (Code.INVALID_ORDER, 0, room);

        try this.readMarketData(token) returns (MarketData memory data) {
            if (data.paused || data.tokenMultiplier == 0 || data.registryMultiplier == 0) {
                return (Code.SOURCE_UNAVAILABLE, 0, room);
            }
            if (data.tokenMultiplier != asset.multiplierSnapshot || data.registryMultiplier != data.tokenMultiplier) {
                return (Code.MULTIPLIER_CHANGED, 0, room);
            }
            Session memory session = _session();
            if (block.timestamp < session.open || block.timestamp >= session.close) return (Code.MARKET_CLOSED, 0, room);
            if (
                data.updatedAt == 0 || data.updatedAt < session.open || data.updatedAt > block.timestamp
                    || block.timestamp - data.updatedAt > asset.maxAge
            ) return (Code.STALE_FEED, 0, room);

            return _priceCheck(policy, asset.maxSpreadBps, order, data.navE8, room);
        } catch {
            return (Code.SOURCE_UNAVAILABLE, 0, room);
        }
    }

    function _priceCheck(Policy memory policy, uint16 spread, Order memory order, uint128 nav, uint256 room)
        private pure returns (Code, uint256, uint256)
    {
        uint256 navGross = uint256(order.quantityE18) * nav;
        uint256 gross = uint256(order.quantityE18) * order.quotePriceE8;
        uint256 notional = ((gross > navGross ? gross : navGross) - 1) / 1e18 + 1;
        if (policy.enforceQuote) {
            if (order.quotedCostUsdE8 == 0) return (Code.SIGNED_QUOTE_REQUIRED, 0, room);
            // Preserve exact USDC cost for the policy comparison; price is rounded up to E8.
            gross = uint256(order.quotedCostUsdE8) * 1e18;
            if ((gross - 1) / order.quantityE18 + 1 != order.quotePriceE8) return (Code.INVALID_ORDER, 0, room);
            if (order.impactBpsCeil > policy.maxImpactBps) return (Code.PRICE_IMPACT, notional, room);
        }
        uint256 difference = navGross > gross ? navGross - gross : gross - navGross;
        // Floor the permitted difference, avoiding overflow for full uint128 operands.
        if (difference > (navGross / 10000) * spread + (navGross % 10000) * spread / 10000) {
            return (policy.enforceQuote ? Code.NAV_DEVIATION : Code.SPREAD_EXCEEDED, notional, room);
        }
        if (policy.enforceQuote && order.quotedCostUsdE8 > policy.maxOrderUsdE8) return (Code.NOTIONAL_LIMIT, notional, room);
        if (notional > room) return (Code.DAILY_LIMIT, notional, room);
        return (Code.PASS, notional, room);
    }

    /// @dev msg.sender owns the budget. Idempotency uses an exact nonce; stale signed intents expire.
    function validateAndRecordIntent(
        address token,
        uint128 quantityE18,
        uint128 quotePriceE8,
        uint256 expectedMultiplier,
        uint256 nonce,
        uint64 deadline
    ) external returns (uint256 notionalUsdE8) {
        if (nonce != nextNonce[msg.sender] || deadline < block.timestamp) {
            revert InvalidNonceOrDeadline();
        }
        (Code code, uint256 amount,) = simulateCheck(msg.sender, token, quantityE18, quotePriceE8);
        if (code != Code.PASS) revert Blocked(code);
        if (expectedMultiplier != assets[token].multiplierSnapshot) revert Blocked(Code.MULTIPLIER_CHANGED);
        nextNonce[msg.sender] = nonce + 1;
        spentUsdE8[msg.sender][block.timestamp / 1 days] += amount;
        emit IntentRecorded(msg.sender, token, nonce, quantityE18, quotePriceE8, amount, expectedMultiplier);
        return amount;
    }

    /// @notice Submit from the agent wallet. A matching signed refusal succeeds without booking spend.
    /// Schema 0 Builder Codes go in the actual ERC-8021 transaction suffix in addition to their signed hash.
    function recordDecision(Decision calldata d, uint8 v, bytes32 r, bytes32 s) external returns (Code) {
        if (msg.sender != d.agent) revert Unauthorized();
        if (d.nonce != nextNonce[d.agent] || d.deadline < block.timestamp) revert InvalidNonceOrDeadline();
        if (d.requestHash == 0 || d.receiptHash == 0) revert InvalidConfiguration();
        if (recordedReceipts[d.agent][d.receiptHash]) revert ReceiptAlreadyRecorded();
        if (d.sourceBlockHash == 0 || blockhash(d.sourceBlock) != d.sourceBlockHash) revert EvidenceBlockUnavailable();
        if (policyHash(d.agent, d.token) != d.policyHash) revert PolicyChanged();
        _checkBuilderSuffix(d.builderCodesHash);
        bytes32 digest = decisionDigest(d);
        if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER || ecrecover(digest, v, r, s) != decisionSigner) {
            revert InvalidDecisionSignature();
        }

        (Code code, uint256 amount,) = _check(d.agent, d.token, Order(d.quantityE18, d.quotePriceE8, d.quotedCostUsdE8, d.impactBpsCeil));
        if (code == Code.PASS && d.expectedMultiplier != assets[d.token].multiplierSnapshot) {
            code = Code.MULTIPLIER_CHANGED;
        }
        if (code != d.expectedCode) revert UnexpectedDecision(code);
        _bookDecision(d, digest, code, amount);
        return code;
    }

    function _bookDecision(Decision calldata d, bytes32 digest, Code code, uint256 amount) private {
        nextNonce[d.agent] = d.nonce + 1;
        recordedReceipts[d.agent][d.receiptHash] = true;
        uint256 booked = code == Code.PASS ? amount : 0;
        if (code == Code.PASS) {
            spentUsdE8[d.agent][block.timestamp / 1 days] += amount;
        }
        emit DecisionRecorded(
            d.agent, d.requestHash, d.receiptHash, decisionSigner, digest, code == Code.PASS, code, booked, d.builderCodesHash
        );
    }

    function _checkBuilderSuffix(bytes32 expected) private pure {
        // All ABI inputs are static: sixteen decision words plus v, r, s.
        uint256 start = 4 + 19 * 32;
        uint256 end = msg.data.length;
        if (expected == 0 && end == start) return;
        if (expected == 0 || end <= start + 18 || end > start + 18 + 255) revert InvalidBuilderSuffix();
        uint256 length = end - start - 18;
        if (
            uint8(msg.data[end - 18]) != length || msg.data[end - 17] != 0
                || bytes16(msg.data[end - 16:]) != ERC8021 || keccak256(msg.data[start:start + length]) != expected
        ) revert InvalidBuilderSuffix();
    }
}
