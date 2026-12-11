# sidecoo B20 Guard · Screen demo

Recorded at 1920 × 1080 with English narration, open captions and an English subtitle track. The agent dialogue illustrates two signed mainnet quotes at the same Base block. The downloaded receipt passed offline signature verification.

[Play the MP4](evidence/demo/b20-guard-demo.mp4) · [English captions](evidence/demo/captions.en.srt) · [Captured receipt](evidence/demo/on-screen-receipt.json) · [Capture evidence](evidence/demo/capture.json)

| Time | Recorded screen action | English narration |
| --- | --- | --- |
| 00:00–00:12 | Inspect the agent’s five-token proposal and signed quote | An equities agent proposes buying five Tesla tokens on Base. The quote is 1,791.59 USDC. The 500 USDC cap blocks it. |
| 00:13–00:21 | Resize to one tenth of a token under the same policy | The agent tries a tenth of a token instead. At the same block, 35.82 USDC passes the same check. |
| 00:21–00:28 | Download the revised order’s receipt and verify its signature offline | The receipt binds the quote, block and policy. Download it and verify the signature offline. |
| 00:28–00:41 | Replay the NVDAc cash dividend and inspect the old baseline | Now replay a real NVIDIA dividend. The shares per token increased by five point three eight basis points. Across two adjacent blocks, the same order and old baseline go from allow to block. |
| 00:41–00:52 | Acknowledge the multiplier, then compare all four signed cases | Acknowledge the updated multiplier at that same block, and the order passes again. The three historical checks hold the price fixed. Compare them with a separate market quote. |
| 00:52–01:01 | Open usage analytics, switch windows and export the ledger | Analytics keeps sample receipts separate from external integrations. Switch to the last seventy two hours, then export the rows to recalculate the count. |

## Reproduce the capture

From the project root on Windows, run the following commands with Chrome, Python Playwright, FFmpeg and uv. The recorder tries the Andrew neural voice and falls back to the installed Microsoft Zira English voice if synthesis fails.

```sh
node web/build.mjs
python web/record-demo.py
```

The recording uses a local browser profile and built assets. The ledger shows the packaged benchmark and replay observations. The October dividend transaction and its historical blocks predate the season.
