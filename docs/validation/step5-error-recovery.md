# Step 5 validation: error recovery

## Mechanism (deterministic, no model calls; reuses the evidence ledger and failure tracking)
- **Cause-specific feedback** (`diagnoseCommand`, `src/agents/toolFailures.ts`): invalid JSON, syntax, missing
  module, assertion, undefined name, type error, timeout, test summary failures, shell error records, with the
  first project location (runtime internals skipped). Used for the failure advice and the ledger summary
  (e.g. `` `node test.js` exit 1 [assertion at test.js:4] ``), which reaches the model through the context capsule.
- **Command success ≠ task success** (`failureDespiteExitZero`): exit 0 is not success when the output shows an
  uncaught exception with its stack, a test summary with failures, or a PowerShell error record (pipelines such as
  `node test.js | tail`, non-terminating errors). Strict markers only; applied to the local agent and to the
  observation-only ledgers of Codex and Claude Code.
- **Recovery evidence**: a failure is resolved only by an identical re-run; the resolution names the edits in
  between, or says "no recorded change in between (may be intermittent)". The same command failing for a new
  reason keeps it unresolved and records the earlier cause as no longer occurring.
- **Repeated unsuccessful actions**: an identical command whose failure is unchanged (no edit since, named inputs
  unchanged) carries a note on its approval; the reviewer still decides.
- **Fix found in the real run**: JSON validation rejected every edit to an invalid JSON file, so a broken file
  could not be repaired. A repair (invalid original, valid result) is now allowed and labelled; a repair that
  drops property names, or does not produce valid JSON, is still blocked. Valid JSON keeps all protections.
- **Fix found in the real run**: `json_edit` inspection actions were recorded in the ledger as edits.

## Real runs (qwen3.8:27b, 32768 context, 2026-11-30)
Script: `node scripts/validate-error-recovery-real.js <repo> <out.json>`. Disposable repo with three defects
(invalid `config.json`, wrong operator, missing empty-input guard); the task requires running `node test.js` first.

| | run 1 (before the JSON repair fix) | run 2 |
|---|---|---|
| First failure diagnosed | `invalid-json at stats.js:2` (exact parser message) | same |
| `config.json` repair | 4 edits rejected by JSON validation; model worked around it in stats.js (tolerant parser) | repaired, labelled "Repairs invalid JSON" |
| Second failure | — | `assertion at test.js:4`; ledger: earlier cause invalid-json no longer occurs, still failing |
| Resolution | identical re-run passed | identical re-run passed after edits to stats.js |
| test.js unchanged, independent `node test.js` | yes / pass | yes / pass |
| Elapsed | 5.3 min | 1.6 min |

An earlier attempt (task text without "run first") was fixed by reading alone, so no failure occurred.
One run per configuration. `resolvedAfter` lists edits after the latest failure of that command.

Raw data (paths scrubbed): `step5-error-recovery/`.
