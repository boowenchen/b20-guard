"""Capture the real browser at 1080p, synchronize local English TTS and export captions."""
import hashlib
import json
import subprocess
import textwrap
import time
import wave
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from browser_run import DIST, ROOT, SCRATCH, launch, serve
from playwright.sync_api import expect, sync_playwright

OUT = ROOT.parent / "evidence" / "demo"
CLIPS = SCRATCH / "narration"
RATE = 22050
SCENES = json.loads((ROOT / "demo-scenes.json").read_text(encoding="utf-8"))


def command(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, encoding="utf-8", **kwargs)


def inspect(path):
    report = command(["ffprobe","-v","error","-show_format","-show_streams","-of","json",path.name],cwd=path.parent)
    return json.loads(report.stdout)

def narrate(script_file):
    voice = "en-US-AndrewNeural"
    try:
        for i, scene in enumerate(SCENES):
            for j, line in enumerate(scene["captions"]):
                stem = f"clip-{i}-{j}"
                spoken = line.replace("USDC", "U S D C")
                command(["uv", "run", "--with", "edge-tts", "edge-tts", "--voice", voice,
                         "--text", spoken, "--write-media", stem+".mp3"], cwd=CLIPS, timeout=55)
                command(["ffmpeg", "-y", "-v", "error", "-i", stem+".mp3", "-ac", "1", "-ar", str(RATE),
                         "-c:a", "pcm_s16le", stem+".wav"], cwd=CLIPS)
        return {"voice":voice}
    except (subprocess.SubprocessError, OSError) as error:
        reason = type(error).__name__
        if isinstance(error, subprocess.CalledProcessError):
            reason += " (exit " + str(error.returncode) + ")"
            if "403" in (error.stderr or ""): reason += ", synthesis service returned HTTP 403"
            if "NoAudioReceived" in (error.stderr or ""): reason += ", synthesis service returned no audio"
        command(["powershell","-NoProfile","-ExecutionPolicy","RemoteSigned","-File",str(ROOT / "narrate.ps1"),
                 "-OutputDirectory",str(CLIPS),"-SceneFile",str(script_file)])
        return {"voice":"Microsoft Zira Desktop (en-US)","neuralFallback":voice+" · "+reason}


def click(page, selector):
    control = page.locator(selector)
    control.scroll_into_view_if_needed()
    control.hover()
    page.wait_for_timeout(150)
    control.click()


def act(page, action, cue, log):
    if action == "proposal":
        expect(page.locator("#receipt-reason")).to_have_text("NOTIONAL_LIMIT")
        if cue == 1:
            click(page, "#proposed")
    elif action == "resize":
        if cue == 0:
            click(page, "#revised")
            expect(page.locator("#receipt-order")).to_have_text("0.1 TSLAc")
            expect(page.locator("#receipt-verdict")).to_have_text("ALLOW")
        else:
            page.locator("#receipt-cost").hover()
    elif action == "verify":
        if cue == 0:
            expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
            click(page, ".verify summary")
        else:
            with page.expect_download() as kit_info:
                click(page, "#verify-kit")
            kit_path = SCRATCH / "downloaded-verification-kit.zip"
            kit_info.value.save_as(kit_path)
            verifier = SCRATCH / "viewer-verifier.mjs"
            with zipfile.ZipFile(kit_path) as kit:
                scripts = [name for name in kit.namelist() if name.rsplit("/",1)[-1] == "verify-receipt.mjs"]
                assert len(scripts) == 1
                verifier.write_bytes(kit.read(scripts[0]))
            log["verificationKitSha256"] = hashlib.sha256(kit_path.read_bytes()).hexdigest()
            with page.expect_download() as info:
                click(page, "#receipt-download")
            receipt = OUT / "on-screen-receipt.json"
            info.value.save_as(receipt)
            key = page.request.get(page.locator("#key-link").evaluate("a => a.href"))
            assert key.ok
            downloaded_key = SCRATCH / "viewer-public-key.json"
            downloaded_key.write_bytes(key.body())
            command(["node",str(verifier),str(receipt),"--key",str(downloaded_key)],cwd=SCRATCH)
            page.evaluate("() => window.__markDemo(13)")
            log["offlineVerifierExit"] = 0
            log["requestHash"] = json.loads(receipt.read_text(encoding="utf-8"))["requestHash"]
    elif action == "dividend":
        if cue == 0:
            click(page, ".feature-actions a[href='#dividend']")
            expect(page.locator("#delta")).to_have_text("+5.3794 bp")
        else:
            click(page, "#run-replay")
            expect(page.locator("#receipt-reason")).to_have_text("MULTIPLIER_CHANGED")
            expect(page.locator("#case-list .case")).to_have_count(4)
    elif action == "acknowledge":
        if cue == 0:
            click(page, '[data-case="afterAcknowledged"]')
            expect(page.locator("#receipt-verdict")).to_have_text("ALLOW")
        else:
            page.locator("#replay-results").scroll_into_view_if_needed()
    elif action == "analytics":
        if cue == 0:
            page.get_by_role("navigation",name="Main").get_by_role("link",name="Analytics").click()
            expect(page.locator("#source")).to_have_text("Packaged demo & replay ledger")
        else:
            click(page, "#last72h")
            with page.expect_download() as info:
                click(page, "#export-csv")
            log["exportedCsv"] = info.value.suggested_filename


def make_captions(entries):
    def stamp(sec):
        ms = round(sec*1000)
        return f"{ms//3600000:02}:{ms//60000%60:02}:{ms//1000%60:02},{ms%1000:03}"
    def lines(caption):
        first, stop, last = caption.partition(". ")
        if len(caption) > 56 and stop and max(len(first),len(last)) <= 66:
            return first + ".\n" + last
        return textwrap.fill(caption, width=60)
    return "\n\n".join(f"{i}\n{stamp(row['start'])} --> {stamp(row['end'])}\n{lines(row['caption'])}" for i,row in enumerate(entries,1))+"\n"


def read_cue_times(raw, centers):
    # Six monochrome cells in the source-only strip encode a guard pattern and the cue.
    # The MP4 crops this strip. Read actual encoded frames to align captions under CPU load.
    width, fps = 144, 25
    frames = subprocess.run(["ffmpeg","-v","error","-i",str(raw),"-vf",
        "fps=25,crop=144:6:0:1095,scale=144:1:flags=area,format=gray","-f","rawvideo","-pix_fmt","gray","pipe:1"],
        check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE).stdout
    found = {}
    previous = None
    for n in range(len(frames)//width):
        bits = [int(frames[n*width+x] > 128) for x in centers]
        value = sum(bit << (3-i) for i,bit in enumerate(bits[2:])) if bits[:2] == [0,1] else 0
        if value == previous and 1 <= value <= 13:
            found.setdefault(value, (n-1)/fps)
        previous = value
    # The opening shot is a held lossless capture of the fully loaded desk.
    assert set(range(2,14)) <= set(found), ("Missing video synchronization cue", sorted(found))
    return found


def run():
    OUT.mkdir(exist_ok=True, parents=True)
    CLIPS.mkdir(exist_ok=True, parents=True)
    benchmark = json.loads((DIST/"data/benchmark.json").read_text(encoding="utf-8"))
    tesla = next(row["receipt"] for row in benchmark["rows"] if row["symbol"] == "TSLAc" and row["quantity"] == "5")
    assert tesla["reasonCode"] == "NOTIONAL_LIMIT"
    revised = next(row["receipt"] for row in benchmark["rows"] if row["symbol"] == "TSLAc" and row["quantity"] == "0.1")
    assert revised["verdict"] == "ALLOW" and revised["blockHash"] == tesla["blockHash"] and revised["policy"] == tesla["policy"]
    for scene in SCENES:
        scene["captions"] = [line.format(teslaCost=f'{float(tesla["quote"]["amountInUsdc"]):,.2f}',
            revisedCost=f'{float(revised["quote"]["amountInUsdc"]):,.2f}', cap=tesla["policy"]["maxNotionalUsdc"]) for line in scene["captions"]]
    script_file = CLIPS / "spoken-scenes.json"
    script_file.write_text(json.dumps(SCENES),encoding="utf-8")
    capture = {"observedAt":datetime.now(timezone.utc).isoformat(),"source":"Playwright recording of packaged mainnet evidence",
               **narrate(script_file),"viewport":[1920,1080],"sourceViewport":[1920,1104],"consoleErrors":[]}
    timed = []
    with serve() as url, sync_playwright() as pw:
        browser = launch(pw)
        context = browser.new_context(viewport={"width":1920,"height":1104},device_scale_factor=1,accept_downloads=True,
            reduced_motion="reduce",record_video_dir=SCRATCH,record_video_size={"width":1920,"height":1104})
        # Enlarge the real interface. The pointer ring follows actual clicks in the recording.
        context.add_init_script("""
            addEventListener('DOMContentLoaded', () => {
              document.documentElement.style.zoom='1.22';
              const slate=document.createElement('canvas');
              slate.width=96;slate.height=13;slate.id='demo-sync';slate.setAttribute('aria-hidden','true');
              slate.style.cssText='position:fixed;z-index:700;pointer-events:none;bottom:0;left:0;width:96px;height:13px';
              document.body.append(slate);
              window.__markDemo = cue => {
                const ctx=slate.getContext('2d');
                [0,1,(cue>>3)&1,(cue>>2)&1,(cue>>1)&1,cue&1].forEach((bit,i)=>{
                  ctx.fillStyle=bit?'white':'black';ctx.fillRect(i*16,0,16,13);
                });
                sessionStorage.setItem('filmCue',String(cue));
              };
              window.__markDemo(Number(sessionStorage.getItem('filmCue') || 0));
              const ring=document.createElement('i');
              ring.setAttribute('aria-hidden','true');
              ring.style.cssText='position:fixed;pointer-events:none;z-index:99;width:24px;height:24px;border-radius:100%;border:2px solid #638459;box-shadow:0 0 0 3px #fff9;opacity:0;transform:translate(-50%,-50%)';
              document.body.append(ring);
              addEventListener('pointerdown', e => {
                const zoom=Number(document.documentElement.style.zoom)||1;
                ring.style.left=e.clientX/zoom+'px';ring.style.top=e.clientY/zoom+'px';ring.style.opacity='1';
                setTimeout(()=>ring.style.opacity='0',370);
              },true);
            });
        """)
        try:
            capture["clock"] = time.monotonic()
            page = context.new_page()
            video = page.video
            page.on("pageerror", lambda err: capture["consoleErrors"].append(str(err)))
            page.on("console", lambda msg: capture["consoleErrors"].append(msg.text) if msg.type == "error" else None)
            page.goto(url, wait_until="networkidle")
            expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
            page.screenshot(path=OUT / "opening.png")
            bounds = page.locator("#demo-sync").bounding_box()
            centers = [round(bounds["x"]+bounds["width"]*(i+.5)/6) for i in range(6)]
            for i,scene in enumerate(SCENES):
                for j,caption in enumerate(scene["captions"]):
                    clip = CLIPS / f"clip-{i}-{j}.wav"
                    with wave.open(str(clip),"rb") as wav:
                        assert (wav.getframerate(),wav.getnchannels(),wav.getsampwidth()) == (RATE,1,2)
                        seconds = wav.getnframes()/RATE
                    start = time.monotonic() - capture["clock"]
                    timed.append({"scene":i, "caption":caption, "clip":clip.name, "start":start, "end":start+seconds})
                    page.evaluate("cue => window.__markDemo(cue)", len(timed))
                    act(page,scene["action"],j,capture)
                    left = start+seconds+.29 - (time.monotonic() - capture["clock"])
                    if left > 0:
                        page.wait_for_timeout(round(left*1000))
            page.wait_for_timeout(700)
            capture.pop("clock")
            page.close()
            video.save_as(OUT / "screen.webm")
        finally:
            context.close()
            browser.close()
    assert not capture["consoleErrors"], capture["consoleErrors"]
    duration = float(inspect(OUT / "screen.webm")["format"]["duration"])
    cues = read_cue_times(OUT / "screen.webm", centers)
    cursor = 0.0
    cuts = []
    for index,row in enumerate(timed,1):
        seconds = row["end"] - row["start"]
        row["start"] = cursor + .10
        row["end"] = row["start"] + seconds
        end = row["end"] + (.70 if index == len(timed) else .28)
        if index > 1:
            raw_start = cues[index]
            raw_end = cues[index+1] if index < len(timed) else duration
            assert raw_end > raw_start
            cuts.append({"cue":index,"sourceStart":raw_start,"sourceEnd":raw_end,"start":cursor,"end":end})
        cursor = end
    confirm = next(cut for cut in cuts if cut["cue"] == 6)
    assert confirm["sourceStart"] <= cues[13] < confirm["sourceEnd"]
    position = (cues[13] - confirm["sourceStart"])/(confirm["sourceEnd"] - confirm["sourceStart"])
    capture["receiptVerifiedAtSeconds"] = round(confirm["start"] + position*(confirm["end"] - confirm["start"]), 2)
    capture["sourceVideoReceiptVerifiedAtSeconds"] = cues[13]
    capture["recordedCuts"] = cuts
    output = bytearray((round(cursor*RATE)+1)*2)
    for row in timed:
        with wave.open(str(CLIPS / row["clip"]), "rb") as wav:
            data = wav.readframes(wav.getnframes())
        pos = round(row["start"]*RATE)*2
        output[pos:pos+len(data)] = data
    with wave.open(str(OUT / "narration.wav"),"wb") as wav:
        wav.setparams((1,2,RATE,0,"NONE","not compressed"))
        wav.writeframes(output)
    (OUT / "captions.en.srt").write_text(make_captions(timed),encoding="utf-8",newline="\n")
    style = "FontName=Segoe UI,FontSize=13,PrimaryColour=&H00FFFFFF,OutlineColour=&H27131C20,BorderStyle=3,Outline=3,Shadow=0,Alignment=2,MarginV=12"
    intro_duration = cuts[0]["start"]
    expression = None
    for cut in reversed(cuts):
        speed = (cut["end"]-cut["start"])/(cut["sourceEnd"]-cut["sourceStart"])
        mapped = f"{cut['start']-intro_duration:.6f}+(T-{cut['sourceStart']:.6f})*{speed:.8f}"
        expression = f"if(lt(T,{cut['sourceEnd']:.6f}),{mapped},{expression})" if expression else mapped
    graph = (
        f"[3:v]crop=1920:1080:0:0,format=yuv420p,setsar=1[intro];"
        f"[0:v]crop=1920:1080:0:0,trim=start={cuts[0]['sourceStart']},settb=AVTB,setpts='({expression})/TB',fps=30,setsar=1[body];"
        f"[intro][body]concat=n=2:v=1:a=0,subtitles=captions.en.srt:force_style='{style}'[movie]"
    )
    command(["ffmpeg","-hide_banner","-loglevel","error","-y","-i","screen.webm","-i","narration.wav","-i","captions.en.srt",
        "-loop","1","-framerate","30","-t",f"{intro_duration:.6f}","-i","opening.png","-filter_complex",graph,
        "-map","[movie]","-map","1:a","-map","2:s","-r","30",
        "-c:v","libx264","-preset","fast","-crf","16","-pix_fmt","yuv420p","-c:a","aac","-b:a","128k",
        "-c:s","mov_text","-metadata:s:s:0","language=eng","-disposition:s:0","0","-movflags","+faststart","b20-guard-demo.mp4"],cwd=OUT)
    # Decode the entire delivered A/V program to check media integrity.
    command(["ffmpeg","-v","error","-xerror","-i","b20-guard-demo.mp4","-map","0:v","-map","0:a","-f","null","-"],cwd=OUT)
    probe = inspect(OUT / "b20-guard-demo.mp4")
    (OUT / "ffprobe.json").write_text(json.dumps(probe,indent=2)+"\n",encoding="utf-8")
    streams = probe["streams"]
    assert [(stream["codec_type"],stream["codec_name"]) for stream in streams] == [("video","h264"),("audio","aac"),("subtitle","mov_text")]
    assert streams[0]["width"] == 1920 and streams[0]["height"] == 1080 and streams[0]["avg_frame_rate"] == "30/1"
    assert capture["receiptVerifiedAtSeconds"] < 30
    capture.update(durationSeconds=round(float(probe["format"]["duration"]),3), alignment="Lossless opening shot; subsequent recorded actions synchronized to English speech using source frame timecodes at 25 fps",
                   decodedExit=0,sha256=hashlib.sha256((OUT/"b20-guard-demo.mp4").read_bytes()).hexdigest(),sceneCaptions=timed)
    (OUT / "capture.json").write_text(json.dumps(capture,indent=2)+"\n",encoding="utf-8")
    script = ["# sidecoo B20 Guard · Screen demo","",
              "Recorded at 1920 × 1080 with English narration, open captions and an English subtitle track. The agent dialogue illustrates two signed mainnet quotes at the same Base block. The downloaded receipt passed offline signature verification.",
              "","[Play the MP4](evidence/demo/b20-guard-demo.mp4) · [English captions](evidence/demo/captions.en.srt) · [Captured receipt](evidence/demo/on-screen-receipt.json) · [Capture evidence](evidence/demo/capture.json)","",
              "| Time | Recorded screen action | English narration |","| --- | --- | --- |"]
    def clock(seconds):
        return f"{int(seconds)//60:02}:{int(seconds)%60:02}"
    for i,scene in enumerate(SCENES):
        group = [row for row in timed if row["scene"] == i]
        script.append(f"| {clock(group[0]['start'])}–{clock(group[-1]['end'])} | {scene['screen']} | {' '.join(scene['captions'])} |")
    script.extend(["","## Reproduce the capture","",
                   "From the project root on Windows, run the following commands with Chrome, Python Playwright, FFmpeg and uv. The recorder tries the Andrew neural voice and falls back to the installed Microsoft Zira English voice if synthesis fails.","",
                   "```sh","node web/build.mjs","python web/record-demo.py","```","",
                   "The recording uses a local browser profile and built assets. The ledger shows the packaged benchmark and replay observations. The October dividend transaction and its historical blocks predate the season."])
    (ROOT.parent/"DEMO-SCRIPT.md").write_text("\n".join(script)+"\n",encoding="utf-8",newline="\n")
    print(f"1080p30 H.264 + English AAC + captions, {capture['durationSeconds']}s; downloaded and verified by {capture['receiptVerifiedAtSeconds']}s.")


if __name__ == "__main__":
    run()
