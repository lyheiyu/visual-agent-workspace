# Step 6 validation: activity, evidence and verified progress

## Mechanism (`src/agents/progressMonitor.ts`; passive, deterministic, no model calls)
- **Activity**: every finished tool call.
- **New evidence**: the evidence ledger gained an entry or an entry's content changed (new read, changed command
  result, new failure cause, edit). An unchanged repeat only raises a count.
- **Verified progress**: a failure resolved by an identical re-run, or a check passing after the latest edit;
  at most one per action. Edits are evidence, not progress. No requirements are inferred here; unsupported
  completion claims come from the existing completion verification and are counted in the summary.
- **Signals**, once per streak, shown as one Analyze step and recorded (`progress.signal`), never interrupting:
  8 actions without new evidence; 30 actions without verified progress; the same unchanged read or the same
  search 3 times. The next prompt's context capsule carries one `PROGRESS (...)` line. Codex and Claude Code get
  the same summary replayed from recorded operations (`progress.summary`, recorded only).
- Also fixed: the Codex/Claude Code completion check now applies the Step 5 exit-0 failure rule.

## Validation
| Data | Result |
|---|---|
| Recorded 100-minute qwen3.8:27b session (replay, no model calls) | 30 actions, 23 with new evidence, **0 verified progress**; "no verified progress" at action 30; 2 repeated-read signals (each file read 3x unchanged) |
| Real run, qwen3.8:27b, error-recovery task (`scripts/validate-error-recovery-real.js`, 2026-11-30) | completed in 1.5 min; 8 actions, 8 with new evidence, verified progress on the passing re-run, **no signals** |

Not yet observed live: the stall and repeated-search signals on a real unproductive run (covered by unit tests
and the recorded-session replay). One real run. Raw data (paths scrubbed): `step6-progress/`.
