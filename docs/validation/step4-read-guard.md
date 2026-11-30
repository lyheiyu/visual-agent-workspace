# Step 4 validation: read guard (redundant reads, oversized results, context overflow)

## What is possible under `--pure` (OpenCode 1.19.6, inspected in the binary)
- Plugins (`tool.execute.before`, `experimental.session.compacting`) are disabled by `--pure`.
- **Permissions work**: with `permission.read: "ask"` OpenCode sends `permission.asked` (patterns = relative path,
  `tool.callID`, `tool.messageID`) before each read; the tool part with `offset`/`limit` arrives first. This is the
  only pre-execution interception point, used here. Secrets stay denied natively (deny rules unchanged).
- Read tool limits: 2000 lines, 2000 chars per line, 51200 bytes per result (~13-15K tokens: half a 32K window).
- `tool_output.max_lines/max_bytes` (config) truncates other tool output and saves the full text outside the
  workspace, where the agent cannot read it (`external_directory: deny`). Not changed.
- Native overflow check: compaction runs only when the previous request's usage reached `context - output`
  (`compaction.reserved` applies only with an input limit). A single step can therefore pass the window;
  Ollama then truncates the prompt and fails with HTTP 500 `no user query found in messages`.

## Mechanism (`src/agents/readGuard.ts`, OpenCodeAdapter `onReadPermission`)
Reads are answered automatically, never shown to the user, no model calls:
- **Overflow**: estimate the read result (runtime limits, conservative estimator, calibrated against real
  qwen3.8:27b growth), add the last reported usage and reads still pending (a step's usage is reported after its
  own reads ran), and decline if the next request would exceed `context - output/2`. The message gives a range
  that fits. Not declining below OpenCode's own compaction threshold avoids deadlock.
- **Redundant**: an identical, unchanged read still in context (no compaction since) is declined once with a
  pointer to the earlier result; asking again is allowed.
- Declines are recorded (`read.guard` events, operation auto-rejected with reason) and do not mark the task blocked.

## Real runs (qwen3.8:27b, 32768 context, 4096 output, 2026-11-30)
Script: `VAW_CHAIN=<n> VAW_FUNCTIONS=<m> node scripts/validate-compaction-recovery-real.js <repo> off <out.json>`.

| Scenario | Before the guard | With the guard |
|---|---|---|
| 5 files x ~13K tokens (chain) | **failed** 3/3 (HTTP 500 after one step passed the window; no compaction) | **completed**: 2 reads declined, model read ranges, max prompt 28.8K, native compaction ran, sum correct, test passed |
| 9 files x ~3K tokens (chain) | completed (9.7 min, 292K input tokens) | completed (8.6 min, 309K input tokens); 1 read declined |

The 3 pre-guard failures are the two Step 3 task variants and the first Step 4 run, which exposed an accounting
bug (usage reported after the step's own reads), fixed with a regression test replaying the recorded order.
One run per configuration; token differences are within run-to-run variation. The redundant-read rule did not
trigger in these runs (re-reads after compaction are allowed by design, and were small targeted ranges).

Raw data (paths scrubbed): `step4-read-guard/result-{large,small}.json`, `export-{large,small}.json`.
