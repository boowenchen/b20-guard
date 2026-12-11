"""Seed a local Anvil with an explicit fixture and verify the guard through RPC."""
import argparse
import json
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--rpc", default="http://127.0.0.1:18545")
args = parser.parse_args()
if urlparse(args.rpc).hostname not in {"127.0.0.1", "::1", "localhost"}:
    parser.error("This fixture requires loopback Anvil.")


def rpc(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = Request(args.rpc, body, {"Content-Type": "application/json"})
    with urlopen(req, timeout=10) as response:
        result = json.load(response)
    if "error" in result:
        raise RuntimeError(f"{method} returned {result['error'].get('code')}")
    return result["result"]


def artifact(name):
    return json.loads((ROOT / "out" / f"{name}.sol" / f"{name}.json").read_text())


def words(values):
    return "".join(f"{int(v, 16) if isinstance(v, str) else v:064x}" for v in values)


def call_data(contract, signature, *values):
    return "0x" + contract["methodIdentifiers"][signature] + words(values)


def send(data, sender, to=None):
    tx = {"data": data, "from": sender}
    if to:
        tx["to"] = to
    tx["gas"] = rpc("eth_estimateGas", [tx])
    tx_hash = rpc("eth_sendTransaction", [tx])
    for _ in range(20):
        receipt = rpc("eth_getTransactionReceipt", [tx_hash])
        if receipt is not None:
            break
        time.sleep(0.1)
    if not receipt or int(receipt["status"], 16) != 1:
        raise RuntimeError("Automining is required for the local fixture.")
    return receipt


def main():
    if rpc("eth_chainId", []) != "0x7a69" or "anvil" not in rpc("web3_clientVersion", []).lower():
        raise RuntimeError("Anvil chain 31337 required")
    admin, agent = rpc("eth_accounts", [])[:2]
    guard_spec = artifact("B20AgentGuard")
    fixture_spec = artifact("MarketFixture")
    fixture = send(fixture_spec["bytecode"]["object"], admin)["contractAddress"]
    guard_tx = send(guard_spec["bytecode"]["object"] + words([admin, fixture]), admin)
    guard = guard_tx["contractAddress"]
    now = int(rpc("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)
    qty, quote, multiplier = 10**18, 100 * 10**8, 10**18

    def configure(signature, *values):
        return send(call_data(guard_spec, signature, *values), admin, guard)

    configure("configureToken(address,address,uint32,uint16)", fixture, fixture, 3600, 50)
    configure("updateMultiplierSnapshot(address,uint256)", fixture, multiplier)
    configure("setSession(uint64,uint64)", now-1, now+18000)
    configure("registerPolicy(address,uint128,uint64)", agent, 1000 * 10**8, now+86400)
    configure("setTokenAllowed(address,address,bool)", agent, fixture, True)
    send(call_data(fixture_spec, "setFeed(int256,uint256)", quote, now), admin, fixture)
    probe = {"to": guard, "data": call_data(guard_spec, "simulateCheck(address,address,uint128,uint128)",
                                            agent, fixture, qty, quote)}

    def check(expected):
        result = rpc("eth_call", [probe, "latest"])[2:]
        decoded = tuple(int(result[i:i+64], 16) for i in range(0, len(result),64))
        if decoded != expected:
            raise RuntimeError(f"Unexpected guard output: {decoded}")

    check((0,quote,1000 * 10**8))
    # Snapshot preserves an unspent demo account after verifying a real local write and denial.
    snapshot = rpc("evm_snapshot", [])
    try:
        recorded = send(call_data(guard_spec, "validateAndRecordIntent(address,uint128,uint128,uint256,uint256,uint64)",
                                  fixture, qty, quote, multiplier, 0, now+18000), agent, guard)
        check((0,quote,900 * 10**8))
        send(call_data(fixture_spec, "setMultipliers(uint256,uint256)", 2*multiplier, 2*multiplier), admin, fixture)
        check((7,0,900 * 10**8))
    finally:
        if not rpc("evm_revert", [snapshot]):
            raise RuntimeError("Could not restore the local fixture snapshot")
    check((0,quote,1000 * 10**8))
    print(json.dumps({
        "chainId": 31337, "mode": "local_test_fixture", "guard": guard, "token": fixture, "agent": agent,
        "registry": fixture, "feed": fixture, "quantityE18": str(qty), "quotePriceE8": str(quote),
        "multiplier": str(multiplier), "maxAgeSeconds": 3600, "maxSpreadBps": 50, "dailyLimitUsdE8": str(1000 * 10**8),
        "sessionOpen": now-1, "sessionClose": now+18000, "guardDeployTx": guard_tx["transactionHash"],
        "guardDeployGasUsed": int(guard_tx["gasUsed"],16), "recordIntentGasUsed": int(recorded["gasUsed"],16),
        "checks": ["PASS", "RECORDED", "MULTIPLIER_CHANGED", "SNAPSHOT_RESTORED"]
    }, indent=2))


if __name__ == "__main__":
    main()
