// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Local test instrument only. Production uses each asset's native B20 and official NAV proxy.
contract MarketFixture {
    uint256 public uiMultiplier = 1e18;
    uint256 public oracleMultiplier = 1e18;
    bool public paused;
    bool public broken;
    uint8 public decimals = 8;
    uint80 public round = 1;
    uint80 public answeredInRound = 1;
    int256 public price = 100e8;
    uint256 public updatedAt = block.timestamp;

    function getOracleParams(address) external view returns (uint256, bool) {
        require(!broken);
        return (oracleMultiplier, paused);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!broken);
        return (round, price, updatedAt, updatedAt, answeredInRound);
    }

    function setMultipliers(uint256 onToken, uint256 inRegistry) external {
        uiMultiplier = onToken;
        oracleMultiplier = inRegistry;
    }

    function setFeed(int256 answer, uint256 timestamp) external {
        price = answer;
        updatedAt = timestamp;
    }

    function setRound(uint80 id, uint80 answered) external {
        round = id;
        answeredInRound = answered;
    }

    function setDecimals(uint8 precision) external {
        decimals = precision;
    }

    function setPaused(bool value) external {
        paused = value;
    }

    function setBroken(bool value) external {
        broken = value;
    }
}

/// @dev Standard Anvil lacks Base's native B20 execution. The local fork runner places this
/// view at the instrument address and loads both slots with their separately observed values.
/// The same signed calldata is independently simulated on Base's native EVM without this view.
contract AnvilNativeMultiplierView {
    uint256 public uiMultiplier;
    // The issuer registry reads the native legacy selector internally.
    uint256 public multiplier;
}
