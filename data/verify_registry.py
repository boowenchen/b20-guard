"""Refresh the four issuer identities and one block-consistent Base snapshot.

Python 3, standard library only. No wallet, signer, API key or transaction methods.
"""
import argparse
import concurrent.futures
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ISSUER = "https://api.coinbase.com/v1/tokenized-stocks"
CHAINLINK = "https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json"
RPC = "https://base-rpc.publicnode.com"
FACTORIES = {
    "0x9cb220581b91b0c83223012fe69688b92ad07a76": "Aero Slipstream",
    "0xf8f2eb4940cfe7d13603dddd87f123820fc061ef": "Aerodrome Slipstream",
}
USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
SYMBOLS = ("NVDAc", "TSLAc", "AMDc", "ANTc")
# Independently reviewed issuer identities. A changed address requires human review.
PINS = dict(zip(SYMBOLS, (
    "0xb20000000000000000000078ee7ce2fe4908108c",
    "0xb2000000000000000000001e800a7f5189430cd0",
    "0xb2000000000000000000000d8ce462e99ee7a47b",
    "0xb20000000000000000000016e38fd364d271ba28",
), strict=True))
SELECTORS = {
    "symbol": "95d89b41", "decimals": "313ce567", "totalSupply": "18160ddd",
    "uiMultiplier": "a60bf13d", "newUIMultiplier": "dc767007", "effectiveAt": "97a4064f",
    "description": "7284e416", "latestRoundData": "feaf968c", "tickSpacings": "9cbbbe86",
    "getPool": "28af8d0b", "token0": "0dfe1681", "token1": "d21220a7",
    "factory": "c45a0155", "tickSpacing": "d0c93a7c", "liquidity": "1a686502",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def download(url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    headers = {"User-Agent": "sidecoo-B20-Guard/1.0", "Content-Type": "application/json"}
    with urlopen(Request(url, data, headers=headers), timeout=12) as response:
        return response.read().decode("utf-8")


def issuer_get(url):
    try:
        return json.loads(download(url)), "direct HTTPS"
    except URLError:
        # Transparent public reader, no TLS downgrade. Addresses must still match PINS.
        text = download("https://r.jina.ai/" + url)
        return json.loads(text.split("Markdown Content:", 1)[1]), "HTTPS via Jina Reader"


def issuer_records():
    tokens, page, seen, paths = [], "", set(), set()
    while page not in seen:
        seen.add(page)
        params = {"page_size": 500}
        if page:
            params["page_token"] = page
        record, transport = issuer_get(ISSUER + "?" + urlencode(params))
        paths.add(transport)
        tokens.extend(record["tokens"])
        page = record.get("next_page_token")
        if not page:
            return tokens, sorted(paths)
    raise ValueError("Issuer pagination repeated its cursor")


def rpc(methods):
    requests = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p}
                for i, (m, p) in enumerate(methods)]
    results = json.loads(download(RPC, requests))
    by_id = {row["id"]: row for row in results}
    require(len(by_id) == len(requests), "Incomplete RPC batch")
    for row in by_id.values():
        if "error" in row:
            raise RuntimeError(f"Base RPC: {row['error']}")
    return [by_id[i]["result"] for i in range(len(methods))]


def calls(block, target, names):
    return rpc([("eth_call", [{"to": target, "data": "0x" + SELECTORS[name]}, block]) for name in names])


def abi_words(value):
    data = bytes.fromhex(value[2:])
    require(data and len(data) % 32 == 0, "Invalid ABI words")
    return [int.from_bytes(data[i:i+32]) for i in range(0, len(data), 32)]


def abi_text(value):
    payload = bytes.fromhex(value[2:])
    offset = int.from_bytes(payload[:32])
    length = int.from_bytes(payload[offset:offset+32])
    require(offset == 32 and length <= len(payload) - offset - 32, "Invalid ABI string")
    return payload[offset+32:offset+32+length].decode()


def as_address(value):
    words = abi_words(value)
    require(len(words) == 1 and words[0] < 2**160, "Invalid ABI address")
    return f"0x{words[0]:040x}"


def inspect(block, symbol, issuer, feeds, issuer_feeds, factories):
    rows = [r for r in issuer if r["symbol"] == symbol]
    require(len(rows) == 1 and rows[0]["contract_address"].lower() == PINS[symbol], f"{symbol} issuer identity mismatch")
    entry, address = rows[0], PINS[symbol]
    raw = calls(block, address, ["symbol", "decimals", "totalSupply", "uiMultiplier", "newUIMultiplier", "effectiveAt"])
    require(abi_text(raw[0]) == symbol, f"{symbol} onchain symbol mismatch")
    decimals, supply, current, pending, effective = (int(v, 16) for v in raw[1:])
    require(decimals == int(entry["decimals"]) and current > 0, f"{symbol} token metadata mismatch")

    underlying = symbol[:-1]
    names = {f"Coinbase {underlying}", f"Coinbase {underlying} / USD"}
    feeds_found = [r for r in feeds if r.get("name") in names]
    require(len(feeds_found) == 1, f"{symbol} Chainlink feed missing or ambiguous")
    proxy = feeds_found[0]["proxyAddress"]
    issuer_feed = issuer_feeds.get(address)
    if issuer_feed:
        require(issuer_feed.lower() == proxy.lower(), f"{symbol} published feeds disagree")
    d, label, latest = calls(block, proxy, ["decimals", "description", "latestRoundData"])
    round_id, answer, _, updated, answered_in = abi_words(latest)
    if answer >= 2**255:
        answer -= 2**256
    require(abi_text(label) in names and answer > 0 and updated > 0 and answered_in >= round_id,
            f"{symbol} invalid NAV round")
    feed = {"address": proxy, "description": abi_text(label), "decimals": int(d, 16),
            "answer": str(answer), "updatedAt": updated, "roundId": str(round_id),
            "listedInIssuerNavFeeds": issuer_feed is not None}

    pools = [pool for factory, spacings in factories.items()
             for pool in inspect_pools(block, address, factory, spacings)]
    pools.sort(key=lambda pool: int(pool["liquidity"]), reverse=True)
    return {"symbol": symbol, "name": entry["name"], "status": "verified_mainnet",
            "address": entry["contract_address"], "decimals": decimals, "supplyRaw": str(supply),
            "multiplierWad": str(current), "scheduledMultiplierWad": str(pending), "effectiveAt": effective,
            "pools": pools, "feed": feed,
            "sources": [ISSUER, "https://www.base.org/markets/stocks?asset=" + symbol.lower(),
                        "https://basescan.org/address/" + address, CHAINLINK]}


def inspect_pools(block, address, factory, spacings):
    arguments = address[2:].zfill(64) + USDC[2:].zfill(64)
    addresses = rpc([("eth_call", [{"to": factory, "data": "0x" + SELECTORS["getPool"] +
                      arguments + f"{s:064x}"}, block]) for s in spacings])
    for spacing, value in zip(spacings, addresses, strict=True):
        pool = as_address(value)
        if int(pool, 16) == 0:
            continue
        a, b, parent, tier, liquidity = calls(block, pool, ["token0", "token1", "factory", "tickSpacing", "liquidity"])
        token0, token1 = as_address(a), as_address(b)
        require({token0, token1} == {address, USDC} and as_address(parent) == factory and int(tier, 16) == spacing,
                f"{pool} failed pool provenance")
        yield {"venue": FACTORIES[factory], "address": pool, "quoteSymbol": "USDC",
               "token0": token0, "token1": token1, "factory": factory, "tickSpacing": spacing,
               "liquidity": str(int(liquidity, 16)), "source": "https://basescan.org/address/" + pool}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--block", type=int, help="Replay a specific Base block. Default: finalized.")
    args = parser.parse_args()
    target = hex(args.block) if args.block is not None else "finalized"
    chain, header = rpc([("eth_chainId", []), ("eth_getBlockByNumber", [target, False])])
    require(int(chain, 16) == 8453 and header is not None, "Base block unavailable")
    block = header["number"]
    # Independent HTTPS sources provide issuer identity and official proxy addresses.
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        issued = pool.submit(issuer_records)
        feed_list = pool.submit(issuer_get, ISSUER + "/nav-feeds")
        directory = pool.submit(download, CHAINLINK)
        issuer, transport = issued.result()
        nav, nav_transport = feed_list.result()
        feeds = json.loads(directory.result())
    nav_map = {r["contract_address"].lower(): r["nav_feed_address"] for r in nav["nav_feeds"]}
    factories = {}
    for factory in FACTORIES:
        array = abi_words(calls(block, factory, ["tickSpacings"])[0])
        require(array[0] == 32 and array[1] == len(array[2:]) and all(0 < s < 2**23 for s in array[2:]),
                "Invalid factory tick spacing list")
        factories[factory] = array[2:]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        tickets = [pool.submit(inspect, block, s, issuer, feeds, nav_map, factories) for s in SYMBOLS]
        tokens = [ticket.result() for ticket in tickets]
    check, = rpc([("eth_getBlockByNumber", [block, False])])
    require(check["hash"] == header["hash"], "Block changed during verification")
    timestamp = int(header["timestamp"], 16)
    require(all(t["feed"]["updatedAt"] <= timestamp for t in tokens), "NAV round timestamp after block")
    output = {"schemaVersion": 1, "chainId": 8453, "rpc": RPC,
              "block": {"number": int(block, 16), "hash": header["hash"], "timestamp": timestamp,
                        "timeUtc": datetime.fromtimestamp(timestamp, timezone.utc).isoformat()},
              "verifiedAtUtc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "provenance": {"issuer": ISSUER, "issuerTransport": transport,
                             "issuerNavTransport": nav_transport, "issuerNavFeeds": ISSUER + "/nav-feeds",
                             "feedDirectory": CHAINLINK, "issuerRecordCount": len(issuer),
                             "integration": "https://docs.base.org/build-on-base/integrate-defi/list-tokenized-stocks",
                             "poolFactories": [{"name": FACTORIES[f], "address": f, "tickSpacings": tiers,
                                                "source": "https://basescan.org/address/" + f + "#code"}
                                               for f, tiers in factories.items()],
                             "poolScope": "USDC pairs for every enabled tick spacing on the two listed factories.",
                             "liquidityUnit": "Concentrated-liquidity L in the active tick; not USD TVL.",
                             "feedUnit": "Total-return reference USD per raw token, already multiplier-adjusted."},
              "tokens": tokens}
    path = Path(__file__).with_name("b20_registry.json")
    stage = path.with_suffix(".tmp")
    stage.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    stage.replace(path)
    print(f"Base {int(block, 16)} {header['hash']} | {len(tokens)} issuer identities verified")
    for t in tokens:
        print(f"{t['symbol']:5} {t['address']} | {len(t['pools'])} verified USDC pools | multiplier {t['multiplierWad']}")


if __name__ == "__main__":
    main()
