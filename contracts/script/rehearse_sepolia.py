"""Rehearse the Sepolia deployment and re-open a demo session on loopback only."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import time
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
FOUNDRY = Path.home() / ".foundry" / "bin"


def binary(name):
    return shutil.which(name) or str(FOUNDRY / (name + (".exe" if os.name == "nt" else "")))


def rehearse():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    url = f"http://127.0.0.1:{port}"

    def rpc(method, params):
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        with urlopen(Request(url, payload, {"Content-Type": "application/json"}), timeout=8) as response:
            result = json.load(response)
        if "error" in result:
            raise RuntimeError(f"{method}: {result['error']['message']}")
        return result["result"]

    def run(name, *args):
        return subprocess.check_output([binary(name), *args], cwd=ROOT, env=env, text=True, timeout=90)

    cache = ROOT / "cache"
    cache.mkdir(exist_ok=True)
    local_broadcast = cache / "rehearsal-broadcast"
    env = dict(os.environ, FOUNDRY_GLOBAL_CACHE_DIR=str(cache), FOUNDRY_BROADCAST=str(local_broadcast),
               TMP=str(cache), TEMP=str(cache))
    proc = subprocess.Popen([binary("anvil"), "--host", "127.0.0.1", "--port", str(port), "--chain-id", "84532",
                             "--timestamp", "1796826600", "--silent"],
                            cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(20):
            if proc.poll() is not None:
                raise RuntimeError("Loopback Anvil exited at startup")
            try:
                accounts = rpc("eth_accounts", [])
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError("Loopback Anvil unavailable")
        owner = accounts[0]
        env["GUARD_OWNER"] = owner
        target = "script/DeploySepoliaDemo.s.sol:DeploySepoliaDemo"
        output = run("forge", "script", target, "--rpc-url", url, "--unlocked", "--sender", owner, "--broadcast", "--slow")
        for prefix in (str(ROOT.parent), ROOT.parent.as_posix()):
            output = output.replace(prefix + chr(92), "").replace(prefix + "/", "")
        print(output)
        runfile = local_broadcast / "DeploySepoliaDemo.s.sol" / "84532" / "run-latest.json"
        broadcast = json.loads(runfile.read_text())
        deployed = {t["contractName"]: t["contractAddress"] for t in broadcast["transactions"]
                    if t["transactionType"] == "CREATE"}
        guard, fixture = deployed["B20AgentGuard"], deployed["SepoliaDemoFixture"]
        args = [fixture, fixture, str(10**18), str(10**10)]
        sig = "simulateCheck(address,address,uint128,uint128)(uint8,uint256,uint256)"

        def check(expected):
            raw = run("cast", "call", guard, sig, *args, "--json", "--rpc-url", url)
            actual = [int(value) for value in json.loads(raw)]
            if actual != expected:
                raise RuntimeError(f"Expected {expected}, got {actual}")
            print("simulateCheck", actual)

        check([0, 10**10, 10**11])
        run("cast", "send", fixture, "recordDemo(address,uint128)", guard, str(10**18),
            "--rpc-url", url, "--unlocked", "--from", owner)
        check([0, 10**10, 9*10**10])
        rpc("evm_increaseTime", [6*3600])
        rpc("evm_mine", [])
        check([8, 0, 9*10**10])
        now = int(rpc("eth_getBlockByNumber", ["latest",False])["timestamp"],16)
        run("cast", "send", guard, "setSession(uint64,uint64)", str(now), str(now+18000),
            "--rpc-url", url, "--unlocked", "--from", owner)
        run("cast", "send", fixture, "publish(uint128,uint256,bool)", str(10**10), str(10**18), "false",
            "--rpc-url", url, "--unlocked", "--from", owner)
        check([0, 10**10, 9*10**10])
        print("Local Sepolia rehearsal passed; chain 84532, fixture agent only.")
    finally:
        proc.terminate()
        proc.wait(timeout=10)


if __name__ == "__main__":
    rehearse()
