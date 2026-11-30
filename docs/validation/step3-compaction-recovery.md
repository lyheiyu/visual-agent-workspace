# Step 3 validation: mid-turn compaction recovery (experimental, off by default)

## Mechanism
When OpenCode emits `session.compacted` during a turn, its synthetic "Continue if you have next steps" message
carries no system text, so the workspace's task state (capsule + evidence ledger) is lost. With
`compactionRecovery: true` the adapter waits until no tool is running and no approval is pending, aborts the
synthetic continuation, and re-prompts the same session with the capsule. At most 3 recoveries per instruction;
never after the user stops. `--pure` stays enabled.

## Real run (2026-11-30)
Script: `scripts/validate-compaction-recovery-real.js <repoRoot> <on|off> <out.json>`.
qwen3.8:27b via Ollama, context 32768, output 4096, profile approved-write. Disposable repo: a chain of 9 files
(each ~3K tokens, each naming the next), then add `totalQuota()` to `math.js`, assert in `test.js`, run `node test.js`.
Approval policy: edits to math.js/test.js and `node test.js` approved; everything else rejected.

| | recovery on | recovery off (native) |
|---|---|---|
| Compactions | 1 | 1 |
| Task completed (sum 29755, independent `node test.js` pass) | yes | yes |
| Region files re-read after compaction | 2 of 9 | 1 of 9 |
| Provider-reported input / output tokens | 272K / 4.9K | 292K / 4.5K |
| Elapsed | 9.1 min | 9.7 min |
| Recovery overhead | ~1.4K-token prompt + 1 aborted call | — |
| Duplicate commands or edits | none | none |

One run per mode; differences are within run-to-run variation. **No clear benefit was demonstrated**, so the
feature is disabled by default.

## Findings from the runs
- Race (fixed, regression test): the synthetic continuation's `busy` arrives after `session.compacted`; the abort
  then emits `idle`. Recovery now stays in an `aborting` state until the abort returns, so that idle cannot end the turn.
- Compaction summaries (`summary: true`) are no longer reported as the agent's reply.
- Native compaction never ran when one step pushed the request past the window: two earlier task variants
  (large files read in one step) failed with Ollama HTTP 500 `no user query found in messages` after the
  prompt was truncated. OpenCode checks overflow only between steps. Addressed in Step 4.

Raw data (paths scrubbed): `step3-compaction-recovery/result-{on,off}.json`, `export-{on,off}.json`.
