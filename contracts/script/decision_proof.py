"""Record signed decisions only on a private child Anvil; verify the saved evidence without a node."""
import argparse
import hashlib
import json
import os
import re
import socket
import subprocess
import time
from contextlib import contextmanager
from datetime import datetime, time as clock_time, timezone
from decimal import Decimal
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "contracts"
EVIDENCE = ROOT / "evidence" / "contract"
WORK = CONTRACTS / "cache" / "tool-tmp"
RPC = "https://mainnet.base.org"
BASE_SIMULATION_RPC = "https://base-rpc.publicnode.com"
MARKER = "8021" * 8
CODE = "bc_local_w2"
EVENT = "DecisionRecorded(address,bytes32,bytes32,address,bytes32,bool,uint8,uint256,bytes32)"
FIELDS = [
    ("agent", "address"), ("token", "address"), ("quantityE18", "uint128"), ("quotePriceE8", "uint128"),
    ("quotedCostUsdE8", "uint128"), ("impactBpsCeil", "uint16"),
    ("expectedMultiplier", "uint256"), ("sourceBlock", "uint64"), ("sourceBlockHash", "bytes32"),
    ("policyHash", "bytes32"), ("requestHash", "bytes32"), ("receiptHash", "bytes32"),
    ("builderCodesHash", "bytes32"), ("nonce", "uint256"), ("deadline", "uint64"), ("expectedCode", "uint8")
]
RECORD = "recordDecision((" + ",".join(t for _, t in FIELDS) + "),uint8,bytes32,bytes32)"
DOMAIN = [("name", "string"), ("version", "string"), ("chainId", "uint256"), ("verifyingContract", "address")]
REASONS = {0: "PASS", 7: "MULTIPLIER_CHANGED", 11: "DAILY_LIMIT", 12: "NOTIONAL_LIMIT", 13: "PRICE_IMPACT"}


def json_bytes(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sha(obj):
    return "0x" + hashlib.sha256(json_bytes(obj)).hexdigest()


def emit(path, obj):
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def public_output(raw):
    text = raw.decode(encoding="utf-8", errors="replace")
    for prefix in (str(ROOT), ROOT.as_posix()):
        text = text.replace(prefix + "/", "").replace(prefix + chr(92), "")
    return text


def run(*args, dest=None, cwd=ROOT):
    kwargs = {"cwd": cwd, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT, "timeout": 160}
    p = subprocess.run(list(map(str, args)), **kwargs)
    if dest:
        dest.write_text(public_output(p.stdout).replace("\r\n", "\n"), encoding="utf-8", newline="\n")
    if p.returncode:
        raise RuntimeError(f"{args[0]} {args[1]} exited {p.returncode}: {p.stdout.decode(errors='replace')[-1800:]}")
    return p.stdout.decode(encoding="utf-8", errors="replace").strip()


def word(x):
    return f"{int(x, 16) if isinstance(x, str) and x.startswith('0x') else int(x):064x}"


def pieces(raw):
    raw = raw.removeprefix("0x")
    assert len(raw) % 64 == 0
    return ["0x" + raw[i:i+64] for i in range(0, len(raw), 64)]


def spec(name, unit=None):
    return json.loads((CONTRACTS / "out" / ((unit or name) + ".sol") / (name + ".json")).read_text(encoding="utf-8"))


def data(abi, method, *args):
    return "0x" + abi["methodIdentifiers"][method] + "".join(map(word, args))


def typed(chain, guard, message):
    return {"types": {name: [{"name": k, "type": t} for k, t in rows]
                      for name, rows in (("EIP712Domain", DOMAIN), ("Decision", FIELDS))},
            "primaryType": "Decision",
            "domain": {"name": "sidecoo B20 Guard", "version": "3", "chainId": chain, "verifyingContract": guard},
            "message": message}


@contextmanager
def node(chain=31337, pin=None, network=None):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    cmd = ["anvil", "--silent", "--host", "127.0.0.1", "--port", str(port), "--chain-id", str(chain),
           "--mnemonic-random", "12", "--accounts", "3", "--cache-path", str(WORK)]
    if pin:
        cmd += ["--fork-url", RPC, "--fork-block-number", str(pin), "--no-storage-caching", "--no-bal"]
    if network:
        cmd += ["--network",network]
    # Discard both streams even on error: node startup banners can contain development keys.
    p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def rpc(method, params):
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        req = Request(url, json.dumps(payload).encode(), {"Content-Type": "application/json"})
        with urlopen(req, timeout=45) as response:
            result = json.load(response)
        if "error" in result:
            raise RuntimeError(f"{method}: {result['error'].get('code')} {result['error'].get('message', '')[:240]}")
        return result["result"]

    try:
        for _ in range(200):
            if p.poll() is not None:
                raise RuntimeError(f"Child Anvil stopped with status {p.returncode}")
            try:
                if int(rpc("eth_chainId", []), 16) == chain:
                    break
            except (OSError, URLError):
                time.sleep(0.15)
        else:
            raise RuntimeError("Child Anvil did not become ready")
        assert "anvil" in rpc("web3_clientVersion", []).lower()
        yield url, rpc
    finally:
        p.terminate()
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def send(rpc, sender, contract, encoded):
    tx = {"from": sender, "data": encoded, "gas": hex(9_000_000)}
    if contract:
        tx["to"] = contract
    h = rpc("eth_sendTransaction", [tx])
    for _ in range(100):
        receipt = rpc("eth_getTransactionReceipt", [h])
        if receipt:
            break
        time.sleep(0.08)
    if not receipt or int(receipt["status"],16) != 1:
        if receipt:
            trace = rpc("debug_traceTransaction",[h,{"tracer":"callTracer"}])
            def leaves(frame):
                return [{"to":frame.get("to"),"selector":frame.get("input","")[:10],
                         "output":frame.get("output","")[:76],"error":frame.get("error")}
                        ] + [item for child in frame.get("calls",[]) for item in leaves(child)]
            raise RuntimeError("Local execution failed: " + json.dumps(leaves(trace))[:1800])
        rpc("eth_call", [tx, "latest"])
        raise RuntimeError("Local transaction did not succeed")
    return receipt


def quote_terms(quote):
    # Ceil to integral bps preserves the exact inequality for every integer policy limit.
    route, = [r for r in quote["routes"] if r["pool"] == quote["pool"]]
    squared = int(route["sqrtPriceX96Before"]) ** 2
    mid_num, mid_den = (2**192, squared) if route["token0"] == quote["settlementAsset"] else (squared, 2**192)
    cost = int(quote["amountInRaw"])
    midpoint = int(quote["amountOutRaw"]) * mid_num
    impact = ((cost * mid_den - midpoint) * 10000 + midpoint - 1) // midpoint
    return cost * 100, min(10001, max(0, impact))


def book(rpc, guard, signer, client, source, request_hash, document, order, label):
    abi = spec("B20AgentGuard")
    block = lambda tag: rpc("eth_getBlockByNumber", [tag, False])
    latest = block("latest")
    call = lambda method, *args: rpc("eth_call", [{"to": guard, "data": data(abi, method, *args)}, "latest"])
    reason, asset, qty, price, multiplier = order
    policy_hash = call("policyHash(address,address)", client, asset)
    nonce = int(call("nextNonce(address)", client), 16)
    today = int(latest["timestamp"],16) // 86400
    budget = lambda: int(call("spentUsdE8(address,uint256)", client, today), 16)
    budget_before = budget()
    cost, impact = quote_terms(document["quote"]) if "quote" in document else ((qty * price + 10**18 - 1) // 10**18, 0)
    simulated = call("simulateQuotedCheck(address,address,(uint128,uint128,uint128,uint16))", client, asset, qty, price, cost, impact)
    assert int(pieces(simulated)[0], 16) == reason
    codes = CODE.encode()
    codes_hash = run("cast", "keccak", "0x" + codes.hex())
    msg = {
        "agent": client, "token": asset, "quantityE18": str(qty), "quotePriceE8": str(price),
        "quotedCostUsdE8": str(cost), "impactBpsCeil": impact,
        "expectedMultiplier": str(multiplier), "sourceBlock": str(int(source["number"],16)), "sourceBlockHash": source["hash"],
        "policyHash": policy_hash, "requestHash": request_hash, "receiptHash": sha(document),
        "builderCodesHash": codes_hash, "nonce": str(nonce), "deadline": str(int(latest["timestamp"],16) + 3600),
        "expectedCode": reason
    }
    chain_id = int(rpc("eth_chainId",[]),16)
    typed_data = typed(chain_id, guard, msg)
    signature = rpc("eth_signTypedData_v4", [signer, json.dumps(typed_data, separators=(",", ":"))])
    sig = bytes.fromhex(signature[2:])
    assert len(sig) == 65 and sig[64] in (27, 28)
    args = [msg[k] for k, _ in FIELDS] + [sig[64], int.from_bytes(sig[:32],"big"), int.from_bytes(sig[32:64],"big")]
    suffix = codes.hex() + bytes([len(codes), 0]).hex() + MARKER
    proof = send(rpc, client, guard, data(abi, RECORD, *args) + suffix)
    result = {
        "mode": label, "chainId": chain_id, "execution": "intent only", "tradeExecuted": False,
        "operator": signer, "client": client, "externalIntegration": False, "guard": guard,
        "builderCode": CODE, "builderCodeStatus": "local example, no registration claimed",
        "evidenceBlock": source, "simulationBlock": latest, "simulateCheckRaw": simulated,
        "receiptDocument": document, "typedData": typed_data, "signature": signature,
        "receipt": proof, "transaction": rpc("eth_getTransactionByHash", [proof["transactionHash"]]),
        "recordBlock": block(proof["blockNumber"]), "spentUsdE8Before": str(budget_before),
        "spentUsdE8After": str(budget()), "nonceAfter": str(int(call("nextNonce(address)", client),16))
    }
    return result


def check(proof):
    tx, r, typed_data = proof["transaction"], proof["receipt"], proof["typedData"]
    signed = typed_data["message"]
    assert len(r["logs"]) == 1 and int(r["status"],16) == 1 and r["transactionHash"] == tx["hash"]
    assert tx["from"].lower() == proof["client"].lower() == signed["agent"].lower()
    assert tx["to"].lower() == proof["guard"].lower() == typed_data["domain"]["verifyingContract"].lower()
    assert int(tx["chainId"],16) == typed_data["domain"]["chainId"] == proof["chainId"]
    assert proof["chainId"] == (31337 if proof["mode"] == "local_fixture" else 8453)
    assert r["blockHash"] == proof["recordBlock"]["hash"] and tx["hash"] in proof["recordBlock"]["transactions"]
    assert signed["sourceBlockHash"] == proof["evidenceBlock"]["hash"]
    assert int(signed["sourceBlock"]) == int(proof["evidenceBlock"]["number"],16)
    assert signed["receiptHash"] == sha(proof["receiptDocument"])
    doc = proof["receiptDocument"]
    assert signed["requestHash"] == doc["requestHash"]
    if proof["mode"] == "local_fixture":
        assert sha(doc["request"]) == doc["requestHash"]
    if proof["mode"] == "Base anchor on local Anvil fork":
        receipt_file = WORK / ("verify-ed25519-" + doc["requestHash"][2:14] + ".json")
        emit(receipt_file, doc)
        # The supplied verifier pins the independently distributed Ed25519 public key.
        transcript = ROOT / "evidence" / "rpc" / f"{doc['symbol']}-{doc['quantity']}-base.json"
        result = json.loads(run("node", ROOT / "verify-receipt.mjs", receipt_file, "--raw", transcript))
        assert result["signatureValid"] and result["offlineReplay"] and result["receiptHash"] == signed["receiptHash"]
        assert doc["asset"] == signed["token"] and int(signed["quantityE18"]) == int(Decimal(doc["quantity"]) * 10**18)
        assert doc["blockHash"] == signed["sourceBlockHash"] and doc["blockNumber"] == int(signed["sourceBlock"])
        assert doc["verdict"] == ("ALLOW" if signed["expectedCode"] == 0 else "BLOCK")
        assert REASONS[signed["expectedCode"]] == doc["reasonCode"]
        assert (int(signed["quotedCostUsdE8"]), signed["impactBpsCeil"]) == quote_terms(doc["quote"])
        amount_in, amount_out = int(doc["quote"]["amountInRaw"]), int(doc["quote"]["amountOutRaw"])
        assert int(signed["quotePriceE8"]) == (amount_in * 10**10 + amount_out - 1) // amount_out
    event = r["logs"][0]
    assert event["address"].lower() == proof["guard"].lower()
    assert event["topics"] == [run("cast", "keccak", EVENT), "0x" + word(signed["agent"]), signed["requestHash"], signed["receiptHash"]]
    signer, digest, allowed, reason, booked, code_hash = pieces(event["data"])
    assert int(signer,16) == int(proof["operator"],16)
    assert int(reason,16) == signed["expectedCode"] == int(pieces(proof["simulateCheckRaw"])[0],16)
    assert bool(int(allowed,16)) == (signed["expectedCode"] == 0)
    assert int(proof["spentUsdE8After"]) - int(proof["spentUsdE8Before"]) == int(booked,16)
    assert int(booked,16) == (int(pieces(proof["simulateCheckRaw"])[1],16) if int(allowed,16) else 0)
    assert int(proof["nonceAfter"]) == int(signed["nonce"]) + 1
    raw = tx["input"][2:]
    assert raw[:8] == run("cast", "sig", RECORD)[2:]
    n = len(FIELDS)
    end = 8 + (n + 3) * 64
    values = pieces(raw[8:end])
    for k, w in zip((k for k, _ in FIELDS), values):
        assert word(signed[k]) == w[2:]
    sig = values[n+1][2:] + values[n+2][2:] + f"{int(values[n],16):02x}"
    assert "0x" + sig == proof["signature"]
    suffix = bytes.fromhex(raw[end:])
    assert suffix[-16:].hex() == MARKER and suffix[-17] == 0 and suffix[-18] == len(suffix) - 18
    codes = suffix[:-18]
    assert codes.decode("ascii") == proof["builderCode"]
    assert run("cast", "keccak", "0x" + codes.hex()) == signed["builderCodesHash"] == code_hash
    typed_file = WORK / ("verify-decision-" + digest[2:14] + ".json")
    emit(typed_file, typed_data)
    run("cast", "wallet", "verify", "--address", proof["operator"], "--data", "--from-file", typed_file, proof["signature"])
    run("cast", "wallet", "verify", "--address", proof["operator"], "--no-hash", digest, proof["signature"])
    return {"transactionHash": tx["hash"], "blockHash": r["blockHash"], "verdict": "ALLOW" if int(allowed,16) else "BLOCK",
            "reason": REASONS[signed["expectedCode"]], "requestHash": signed["requestHash"], "receiptHash": signed["receiptHash"],
            "gasUsed": int(r["gasUsed"],16), "bookedUsdE8": str(int(booked,16)), "builderCode": codes.decode("ascii")}


def fixture():
    results = []
    with node() as (url, rpc):
        seeded = json.loads(run(os.sys.executable, CONTRACTS / "script" / "local_demo.py", "--rpc", url))
        owner, client, signer = rpc("eth_accounts", [])
        guard, stock = seeded["guard"], seeded["token"]
        assert client == seeded["agent"]
        abi, market = spec("B20AgentGuard"), spec("MarketFixture")
        setup = send(rpc, owner, guard, data(abi, "setDecisionSigner(address)", signer))
        emit(EVIDENCE / "local-deployment.json", {"mode":"local_fixture", "seed":seeded,
             "receipt":rpc("eth_getTransactionReceipt", [seeded["guardDeployTx"]]), "operatorDelegation":setup})
        for i, reason in enumerate((0,7)):
            if i:
                changed = 1_000_537_939_576_369_481
                send(rpc, owner, stock, data(market, "setMultipliers(uint256,uint256)", changed, changed))
            source = rpc("eth_getBlockByNumber", ["latest",False])
            req = {"chainId":31337, "sourceBlockHash":source["hash"], "asset":stock, "quantityE18":str(10**18),
                   "quotePriceE8":str(100 * 10**8), "approvedMultiplier":str(10**18)}
            document = {"mode":"local_fixture", "request":req, "requestHash":sha(req), "reasonCode":REASONS[reason]}
            proof = book(rpc, guard, signer, client, source, sha(req), document,
                         (reason,stock,10**18,100*10**8,10**18), "local_fixture")
            emit(EVIDENCE / f"local-{['allow','block'][i]}.json", proof)
            results.append(check(proof))
    emit(EVIDENCE / "local-verified.json", {"mode":"local_fixture","mainnetTransactions":0,"exitCode":0,"decisions":results})
    return results


def deploy_rehearsal():
    fee = json.loads((EVIDENCE / "mainnet-fee.json").read_text(encoding="utf-8"))
    with node(8453, fee["block"]) as (url, rpc):
        fork = rpc("eth_getBlockByNumber", [hex(fee["block"]), False])
        assert fork["hash"] == fee["blockHash"]
        owner = fee["constructorOwner"]
        # Fund the example sender exclusively on the ephemeral loopback fork.
        rpc("anvil_setBalance", [owner, hex(10**18)])
        rpc("evm_mine", [])
        os.environ["GUARD_OWNER"] = owner
        run("forge", "script", "--color", "never", "--rpc-url", url, "--no-storage-caching",
            "script/DeployMainnetGuard.s.sol:DeployMainnetGuard", cwd=CONTRACTS, dest=EVIDENCE / "mainnet-forge-dry-run.txt")
        plan = json.loads((CONTRACTS / "broadcast" / "DeployMainnetGuard.s.sol" / "8453" / "dry-run" / "run-latest.json").read_text())
        tx, = plan["transactions"]
        assert tx["hash"] is None and tx["transactionType"] == "CREATE"
        create = tx["transaction"]["input"]
        assert hashlib.sha256(bytes.fromhex(create[2:])).hexdigest() == fee["createDataSha256"]
        emit(EVIDENCE / "deploy-rehearsal.json", {"mode":"Base fork, Forge dry-run with locally funded example sender",
             "chainId":8453, "sourceBlock": fee["block"], "sourceHash":fork["hash"], "broadcast":False,
             "transaction":tx, "sameInitcodeAsMainnetRpcFeeQuote":True,"exitCode":0})


def read_base(request):
    if request["method"] not in ("eth_getCode","eth_call","eth_simulateV1","eth_getBlockByNumber","eth_chainId"):
        raise ValueError("Expected a read-only Base RPC method")
    req = Request(BASE_SIMULATION_RPC, json.dumps(request).encode(), {"Content-Type":"application/json"})
    with urlopen(req, timeout=55) as resp:
        response = json.load(resp)
    if "error" in response:
        error = response["error"]
        raise RuntimeError(f"Base {request['method']} returned {error.get('code')}: {error.get('message','')[:180]}")
    return response


def verify_native(repeat=False):
    archive = json.loads((EVIDENCE / "native-base-simulation-rpc.json").read_text(encoding="utf-8"))
    sample, = [s for s in archive["samples"] if s["request"]["method"] == "eth_simulateV1"]
    request = sample["request"]
    expected, = sample["response"]["result"]
    response = read_base(request) if repeat else sample["response"]
    block, = response["result"]
    calls = block["calls"]
    assert len(calls) == 11 and all(int(c["status"],16) == 1 for c in calls)
    assert block["parentHash"] == expected["parentHash"]
    for pos, verdict in ((7,"allow"),(8,"block")):
        p = json.loads((EVIDENCE / f"fork-{verdict}.json").read_text(encoding="utf-8"))
        assert block["parentHash"] == p["evidenceBlock"]["hash"]
        assert int(request["params"][1],16) == p["receiptDocument"]["blockNumber"]
        tx = request["params"][0]["blockStateCalls"][0]["calls"][pos]
        assert tx["input"] == p["transaction"]["input"] and tx["from"] == p["client"] and tx["to"] == p["guard"]
        events = [calls[pos]["logs"][0],expected["calls"][pos]["logs"][0],p["receipt"]["logs"][0]]
        assert all(len({json.dumps(e[key],sort_keys=True) for e in events}) == 1 for key in ("address","topics","data"))
        assert calls[pos]["gasUsed"] == expected["calls"][pos]["gasUsed"]
    assert int(calls[-1]["returnData"],16) == 2
    assert int(calls[-2]["returnData"],16) == int(p["spentUsdE8After"])
    if repeat:
        emit(EVIDENCE / "native-base-replay-rpc.json",{"rpc":BASE_SIMULATION_RPC, "request":request,"response":response})
        emit(EVIDENCE / "native-base-replay.json",{"sourceHash":block["parentHash"],"callsSucceeded":len(calls),
             "signedCallDataIdentical":True,"matchedDecisionEvents":2,"matchedDecisionGas":True,"broadcast":False,"exitCode":0})


def fork_receipts():
    from zoneinfo import ZoneInfo
    paths = [ROOT / "evidence" / "receipts" / f"NVDAc-{qty}.json" for qty in ("0.1","5")]
    docs = [json.loads(p.read_text(encoding="utf-8")) for p in paths]
    for path in paths:
        run("node", ROOT / "verify-receipt.mjs", path)
    allow, block = docs
    assert [d["reasonCode"] for d in docs] == ["PASS","NOTIONAL_LIMIT"]
    assert allow["blockHash"] == block["blockHash"] and allow["policy"] == block["policy"]
    policy = allow["policy"]
    quotes = [d["quote"] for d in docs]
    asset = allow["asset"]
    q = quotes[0]
    abi = spec("B20AgentGuard")
    results = []
    native_samples = []

    def native(method, params):
        request = {"jsonrpc":"2.0","id":len(native_samples)+1,"method":method,"params":params}
        response = read_base(request)
        native_samples.append({"request":request,"response":response})
        return response["result"]

    pin = hex(allow["blockNumber"])
    assert int(native("eth_chainId",[]),16) == 8453
    assert native("eth_getBlockByNumber",[pin,False])["hash"] == allow["blockHash"]
    native_code = native("eth_getCode",[asset,pin])
    native_value = native("eth_call",[{"to":asset,"data":run("cast","sig","uiMultiplier()")},pin])
    native_legacy = native("eth_call",[{"to":asset,"data":run("cast","sig","multiplier()")},pin])
    assert int(native_value,16) == int(q["multiplierWad"])
    with node(8453, allow["blockNumber"], "ethereum") as (_, rpc):
        src = rpc("eth_getBlockByNumber", [hex(allow["blockNumber"]),False])
        assert src["hash"] == allow["blockHash"]
        epoch = int(src["timestamp"],16)
        eastern = ZoneInfo("America/New_York")
        session = json.loads(run("node","--input-type=module","-e",
            "import {marketHours} from './mcp-server/core.mjs'; console.log(JSON.stringify(marketHours(new Date(Number(process.argv[1])*1000))))",
            epoch))
        assert session["open"]
        date = datetime.fromtimestamp(epoch, timezone.utc).astimezone(eastern).date()
        opened = int(datetime.combine(date, clock_time(9,30),eastern).timestamp())
        closed = int(datetime.combine(date, clock_time.fromisoformat(session["scheduledClose"]),eastern).timestamp())
        # Rehearse at the evidence instant. Local mined blocks advance by one second each.
        rpc("anvil_setBlockTimestampInterval", [1])
        owner, client, signer = rpc("eth_accounts",[])
        registry = allow["inputSources"]["oracleRegistry"]
        assert native_code == "0xef" and rpc("eth_getCode",[asset,"latest"]) == native_code
        replay_view = spec("AnvilNativeMultiplierView","MarketFixture")["deployedBytecode"]["object"]
        rpc("anvil_setCode",[asset,replay_view])
        rpc("anvil_setStorageAt",[asset,"0x" + word(0),native_value])
        rpc("anvil_setStorageAt",[asset,"0x" + word(1),native_legacy])
        deployment = send(rpc, owner, None, abi["bytecode"]["object"] + word(owner) + word(registry))
        guard = deployment["contractAddress"]
        native_calls = []
        def append_mined(receipt):
            tx = rpc("eth_getTransactionByHash",[receipt["transactionHash"]])
            call = {"from":tx["from"],"input":tx["input"],"gas":tx["gas"]}
            if tx["to"]:
                call["to"] = tx["to"]
            native_calls.append(call)
        append_mined(deployment)
        setup = []
        for method, args in [
            ("configureToken(address,address,uint32,uint16)", (asset,q["feed"],policy["maxFeedAgeSeconds"],policy["maxNavDeviationBps"])),
            ("updateMultiplierSnapshot(address,uint256)", (asset,policy["baselineMultiplierWad"])),
            ("setTokenAllowed(address,address,bool)", (client,asset,True)),
            ("registerPolicy(address,uint128,uint64,uint128,uint16)",
                (client,1000 * 10**8,closed,int(Decimal(policy["maxNotionalUsdc"]) * 10**8),policy["maxImpactBps"])),
            ("setSession(uint64,uint64)", (opened,closed)), ("setDecisionSigner(address)", (signer,))
        ]:
            try:
                mined = send(rpc, owner, guard, data(abi,method,*args))
                setup.append(mined)
                append_mined(mined)
            except RuntimeError as error:
                raise RuntimeError(f"Fork setup {method}: {error}") from error
        emit(EVIDENCE / "fork-deployment.json", {"mode":"Base fork on loopback Anvil, chain ID 8453", "sourceBlock":src,
             "clientDeclaration":"synthetic policy for a generated local agent", "deployment":deployment,"configuration":setup,
             "nativeB20Adapter":{"asset":asset,"originalCode":native_code,"uiMultiplierRaw":native_value,"multiplierRaw":native_legacy,
             "scope":"Anvil-only uiMultiplier() and multiplier() views. Base eth_simulateV1 uses the native precompile."}})
        record_positions = []
        proofs = []
        for d, reason in zip(docs, (0,12)):
            quote = d["quote"]
            out, cost = int(quote["amountOutRaw"]), int(quote["amountInRaw"])
            qty = int(Decimal(d["quantity"]) * 10**18)
            price = (cost*10**10 + out - 1) // out  # 6 USDC / 8 B20 decimals -> USD E8 per raw B20.
            proof = book(rpc,guard,signer,client,src,d["requestHash"],d,
                         (reason,asset,qty,price,int(policy["baselineMultiplierWad"])), "Base anchor on local Anvil fork")
            proof["policyMapping"] = {
                "offchain": d["reasonCode"], "onchain": REASONS[reason],
                "offchainLimit": "single-order USDC cap; exact raw USDC cost",
                "onchainLimit": "exact signed cost capped per order, plus cumulative daily budget",
                "session": session, "offchainPriceImpact": "computed from raw pool quote, signed in EIP-712 and checked against policy onchain",
                "quotePriceE8": "ceil(raw USDC input * 10^10 / raw B20 output) for this 8-decimal B20",
            }
            proof["localB20Multiplier"] = "Archived native uiMultiplier() return, replayed through an Anvil-only view."
            dest = EVIDENCE / f"fork-{'allow' if reason == 0 else 'block'}.json"
            emit(dest,proof)
            results.append(check(proof))
            proofs.append(proof)
            record_positions.append(len(native_calls))
            append_mined(proof["receipt"])
        native_calls.extend([
            {"from":client,"to":guard,"input":data(abi,"spentUsdE8(address,uint256)",client,epoch//86400)},
            {"from":client,"to":guard,"input":data(abi,"nextNonce(address)",client)}
        ])
        # All calls execute together on Base's native EVM at the child of the pinned block.
        # Only native asset, registry and feed state is read. Balance overrides are for locally generated senders.
        batch = {"blockStateCalls":[{"blockOverrides":{"time":hex(epoch+1)},
                  "stateOverrides":{addr:{"balance":hex(10**19)} for addr in (owner,client)},
                  "calls":native_calls}], "validation":False}
        native_block, = native("eth_simulateV1",[batch,pin])
        assert native_block["parentHash"] == src["hash"]
        assert len(native_block["calls"]) == len(native_calls)
        for i, result in enumerate(native_block["calls"]):
            if int(result["status"],16) != 1:
                raise RuntimeError(f"Base native EVM simulation call {i} reverted: {result.get('error')}")
        for i, proof in zip(record_positions, proofs):
            native_log, = native_block["calls"][i]["logs"]
            local_log, = proof["receipt"]["logs"]
            assert [native_log[k] for k in ("address","topics","data")] == [local_log[k] for k in ("address","topics","data")]
        assert int(native_block["calls"][-2]["returnData"],16) == int(proofs[-1]["spentUsdE8After"])
        assert int(native_block["calls"][-1]["returnData"],16) == 2
        assert native("eth_getBlockByNumber",[pin,False])["hash"] == src["hash"]
        emit(EVIDENCE / "native-base-simulation-rpc.json", {"rpc":BASE_SIMULATION_RPC,"samples":native_samples})
        emit(EVIDENCE / "native-base-simulation.json", {"mode":"read-only Base eth_simulateV1","sourceBlock":allow["blockNumber"],
             "sourceHash":src["hash"],"nativeAssetCode":native_code,"callsSucceeded":len(native_calls),
             "sameEventTopicsAndDataAsLocalMinedTransactions":True,"decisionCallIndexes":record_positions,
             "nativeDecisionGas":[int(native_block["calls"][i]["gasUsed"],16) for i in record_positions],
             "nonceAfter":2,"bookedUsdE8":proofs[-1]["spentUsdE8After"],"broadcast":False,"exitCode":0})
    emit(EVIDENCE / "fork-verified.json", {"mode":"Anvil fork with archived native multiplier plus matching native Base RPC simulation",
         "sourceBlock":allow["blockNumber"],
         "sourceHash":allow["blockHash"], "mainnetTransactions":0,"trades":0,"exitCode":0,"decisions":results})
    print(json.dumps(results,indent=2))


def main():
    if not __debug__:
        raise RuntimeError("Run Python without -O to execute evidence assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["accept","build","local","verify","deployment","fork","replay-native"])
    args = parser.parse_args()
    WORK.mkdir(parents=True, exist_ok=True)
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    for key in ["TEMP","TMP","FOUNDRY_CACHE_DIR","XDG_CACHE_HOME","FOUNDRY_FUZZ_FAILURE_PERSIST_DIR"]:
        os.environ[key] = str(WORK)
    if args.action == "accept":
        steps = [[os.sys.executable,"contracts/script/decision_proof.py","build"],
                 ["node","mcp-server/estimate-fee.mjs","68215748"]]
        steps.extend([os.sys.executable,"contracts/script/decision_proof.py",action]
                     for action in ("deployment","local","fork","verify","replay-native"))
        checks = []
        for command in steps:
            started = time.monotonic()
            p = subprocess.run(command,cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=210)
            checks.append({"command":[Path(command[0]).stem,*command[1:]],"exitCode":p.returncode,
                           "seconds":round(time.monotonic()-started,3),"output":public_output(p.stdout)})
            emit(EVIDENCE / "acceptance.json", {"checks":checks,"complete":len(checks)==len(steps) and p.returncode==0})
            print(f"{command[1]} {command[-1]}: exit {p.returncode}",flush=True)
            if p.returncode:
                raise RuntimeError(f"See evidence/contract/acceptance.json for {command[-1]}")
    elif args.action == "build":
        run("forge","build","--no-cache","--color","never",cwd=CONTRACTS,dest=EVIDENCE / "forge-build.txt")
        logs = run("forge","test","--color","never","-vv",cwd=CONTRACTS,dest=EVIDENCE / "forge-test.txt")
        passed, failed, skipped = map(int,re.findall(r"(\d+) tests passed, (\d+) failed, (\d+) skipped",logs)[-1])
        assert passed and not failed and not skipped
        emit(EVIDENCE / "foundry.json", {"forge":run("forge","--version"),"cast":run("cast","--version"),
             "anvil":run("anvil","--version"),"foundryBuildExit":0,"foundryTestExit":0,
             "passed":passed,"failed":failed,"skipped":skipped})
        print(f"Build succeeded. {passed} Foundry tests passed.")
    elif args.action == "local":
        print(json.dumps(fixture(), indent=2))
    elif args.action == "deployment":
        deploy_rehearsal()
        print("Forge deployment rehearsal and matching mainnet initcode verified.")
    elif args.action == "verify":
        for name in ("local-allow","local-block","fork-allow","fork-block"):
            path = EVIDENCE / (name + ".json")
            print(json.dumps(check(json.loads(path.read_text(encoding="utf-8")))))
        verify_native()
    elif args.action == "replay-native":
        verify_native(repeat=True)
        print("Archived signed calldata reproduced both events on the native Base EVM.")
    else:
        fork_receipts()


if __name__ == "__main__":
    main()
