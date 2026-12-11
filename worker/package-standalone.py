"""Build and dry-run the self-contained distribution using only local files and tools."""
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
from shutil import copy2, copytree
import subprocess
from tempfile import mkdtemp
from zipfile import ZipFile, ZIP_DEFLATED


WORKER = Path(__file__).resolve().parent
ROOT = WORKER.parent
EVIDENCE = ROOT / "evidence" / "worker"
EVIDENCE.mkdir(parents=True, exist_ok=True)
local = WORKER / ".local"
local.mkdir(exist_ok=True)
stage = Path(mkdtemp(prefix="standalone-", dir=local))
package = stage / "package"
unpacked = stage / "unpacked"
package.mkdir()


def run(command, log_name):
    result = subprocess.run(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    (EVIDENCE / (log_name + ".log")).write_bytes(result.stdout)
    (EVIDENCE / (log_name + "-exit.txt")).write_text(str(result.returncode), encoding="utf8")
    if result.returncode:
        raise SystemExit(f"{log_name} failed. See evidence/worker/{log_name}.log.")


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


run(["node", str(WORKER / "release.mjs"), "--dry-run"], "wrangler-dry-run")
assets = ROOT / "web" / "dist"
html = (assets / "index.html").read_text(encoding="utf8")
desk = (assets / "desk.mjs").read_text(encoding="utf8")
if "block time" not in (html + desk).lower():
    raise SystemExit("Missing block-time label in compiled decision desk.")
kit = [p for p in assets.rglob("replay-kit.zip") if p.is_file()]
if len(kit) != 1 or digest(kit[0]) != digest(ROOT / "evidence" / "replay-kit.zip"):
    raise SystemExit("The public replay kit must match the accepted artifact.")
if digest(assets / "data" / "public-key.json") != digest(ROOT / "evidence" / "apex-public-key.json"):
    raise SystemExit("The static verification key must match the issued evidence.")

config = json.loads((WORKER / "wrangler.jsonc").read_text(encoding="utf8"))
config.pop("build")
config.pop("$schema")
config.update(main="index.mjs", no_bundle=True, find_additional_modules=False)
config["assets"]["directory"] = "./assets"
(package / "wrangler.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf8")
copy2(WORKER / ".wrangler" / "bundle" / "index.js", package / "index.mjs")
copytree(assets, package / "assets")
(package / "README.md").write_text("""# sidecoo B20 Guard

Unzip this directory. Install Node 24 and use an authenticated Cloudflare account to publish.
The archive includes the compiled Worker, static site, signed stock evidence and offline replay kit.

~~~sh
npx --yes wrangler@4.172.1 deploy --dry-run
npx --yes wrangler@4.172.1 deploy
~~~

Wrangler provisions the SQLite Durable Object from the included migration. The Worker creates its receipt signing key on first use.
Open the HTTPS origin printed by the deployment command. The decision desk is at `/`, the public usage report is at `/analytics`, and the Ed25519 public key is at `/api/key`.

In Bankr Console, open **Connections → Custom MCPs → Connect**. Enter the deployed origin followed by `/mcp`, use **HTTP** and choose **None** for authentication.
Ask for `b20_preflight` with `{"symbol":"NVDAc","quantity":"0.1"}`.
The 256-block Base window spans about eight minutes at two seconds per block, or 51 seconds at the sampled cadence.
Check head height before submission. A finalized research receipt can already be expired.
The returned `receiptUrl` opens the signed document. Download the offline kit under **Verify independently** on the homepage.
""", encoding="utf8")

files = sorted(p.relative_to(package).as_posix() for p in package.rglob("*") if p.is_file())
archive = WORKER / "sidecoo-b20-worker.zip"
with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9) as out:
    for name in files:
        out.write(package / name, name)
with ZipFile(archive) as inp:
    if inp.testzip() is not None or sorted(inp.namelist()) != files:
        raise SystemExit("Archive member validation failed.")
    inp.extractall(unpacked)
for name in files:
    if digest(package / name) != digest(unpacked / name):
        raise SystemExit(f"Extracted file changed: {name}")
run(["node", str(WORKER / "local-tools.mjs"), "deploy", "--dry-run", "--cwd", str(unpacked),
     "--config", "wrangler.json", "--outdir", str(stage / "verified-deploy")], "standalone-extracted-dry-run")

manifest = {
    "observedAt": datetime.now(timezone.utc).isoformat(), "archive": "worker/" + archive.name,
    "sizeBytes": archive.stat().st_size, "sha256": digest(archive),
    "compiledEntrySha256": digest(unpacked / "index.mjs"), "independentDryRunExitCode": 0,
    "assetCount": sum(n.startswith("assets/") for n in files), "memberCount": len(files),
    "replayKit": (Path("assets") / kit[0].relative_to(assets)).as_posix(),
    "replayKitSha256": digest(kit[0]), "evidencePublicKeyFileSha256": digest(assets / "data" / "public-key.json"),
    "compiler": "Wrangler 4.172.1", "mainnetBroadcast": False, "cloudDeployment": False,
    "dryRunLog": "standalone-extracted-dry-run.log",
    "files": [{"path": name, "sha256": digest(unpacked / name)} for name in files]
}
(EVIDENCE / "standalone-package.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
print(f"{archive.name} verified with {len(files)} files, {manifest['sizeBytes']} bytes, SHA-256 {manifest['sha256']}.")
