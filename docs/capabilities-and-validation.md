# Capabilities, validation and known limitations

State at the end of the context, reliability and verification development phase (2026-11-26), with the
product improvements of 2026-11-30 (evidence ledger, read guard, error recovery, progress monitor).
"Implemented" means the code exists; "tested" means unit/integration tests cover it; "validated" means real
model runs exercised it. Real runs used local Ollama models in disposable git repositories.

## Implemented capabilities

| Area | What it does | Applies to | Status |
|---|---|---|---|
| Context capabilities | Per-agent labels for session continuity, compaction and remaining context (`derived`, `unavailable`, `not applicable`) | all | tested, validated |
| Context occupancy | Remaining context derived from provider-reported usage (Codex last-turn tokens, OpenCode per-reply tokens); Claude Code reports cumulative usage, so it stays `unavailable` | Codex, local | tested; Codex real run blocked by quota |
| Reviewer budgeting | One budget formula for reviewer requests and Explain Diff batches; lossless splitting; hunk-based Explain Diff with coverage | reviewer | tested, validated |
| State capsule | Small supplement to native history: original task, recent user instructions, progress, approvals (labelled as approvals), tool outcomes with advice | local | tested, validated (decision survived native compaction) |
| Failure classification | Deterministic category + advice from the actual tool result (tool unavailable, invalid arguments, no-op, stale edit text, not found, outside workspace, denied, command failed) | all (local: fed back to the model; others: observed only) | tested, validated |
| Retry vs. loop | Same failure kind on the same target with no state change in between is a loop; retries after a re-read or edit are meaningful | all | tested, validated |
| Edit recovery | On an edit miss, the current file state and the actual text (whole file or closest region, bounded) are given back; one correction per loop | local | tested, validated |
| Reviewable runtime diffs | Edits announced before OpenCode's permission request get the runtime's real diff attached before approval | local | tested, validated |
| Completion verification | Requirements from the user's words (requested commands, new files, change targets, prohibitions) checked against recorded changes and command results: `verified`, `unverified`, `incomplete`, `blocked`; stale test results; unsupported completion claims | all (local: optional correction; others: observed only) | tested, validated |
| Completion correction | One correction when the reply claims completion but explicit requirements lack evidence. Setting `visualAgent.local.completionCorrection` (default on). Verification is always recorded | local | tested, validated |
| Evidence ledger | Compact record of actual tool results (unresolved/resolved failures, checks, results, edits, reads, stale entries, model claims) in the state capsule | local (others: recorded only) | tested, validated |
| Read guard | Reads ask and are answered automatically: declined when the result would overflow the window, or as an unchanged repeat still in context (once) | local | tested, validated ([step 4](validation/step4-read-guard.md)) |
| Command diagnosis | Cause and location of failed commands; exit 0 with a failure in the output is a failure; resolution names the edits in between; note on unchanged repeats | all (approval note: local) | tested, validated ([step 5](validation/step5-error-recovery.md)) |
| JSON repair | Edits that make an invalid JSON file valid are allowed and labelled; content loss stays blocked | local | tested, validated |
| Progress monitor | Activity vs new evidence vs verified progress; passive notices for stalls and repeated investigation | local (others: recorded only) | tested, validated ([step 6](validation/step6-progress.md)) |
| Compaction recovery | Re-send task state after mid-turn native compaction. **Experimental, off by default**: no clear benefit in real runs | local | tested ([step 3](validation/step3-compaction-recovery.md)) |

Not changed: Codex and Claude Code planning, compaction, tool execution and recovery remain native; approvals and
security restrictions are unchanged; no upstream runtime is modified; no extra model calls except the bounded
corrections above.

## Validation results (development benchmarks)

These benchmarks were used **during development**; their tasks are therefore not an unbiased measure. The unseen
benchmark in [evaluation-plan.md](evaluation-plan.md) is the intended measure.

| Experiment | Before | After |
|---|---|---|
| Reviewer: 19.5k-token input, 4,096 window | 0/3 markers (silent truncation) | 3/3 markers, 10 requests |
| Local compaction task: user decision after compaction | lost | kept in 2/2 compacting runs |
| Reliability, 5 tasks × 3 (qwen3:8b) | 7/15 correct, 53 repeated failures, 1.01M tokens | 12/15, 17 repeated failures, 720k tokens |
| Verification, 7 tasks × 3 (qwen3:8b) | 14/21 correct, 2 false completion claims | 14/21 correct, 2 false claims, 1 correction (necessary) |

Test suites at the checkpoint: unit 250/250 (258/258 with the evaluation scope tests), integration 35/35. Real Claude Code continuity checks 4/4.
Real Codex validation is pending: the usage quota was exhausted (confirmed from Codex session logs).

## Known limitations

- **Known reliability issue — OpenCode connection instability (open, not fixed).** In 2 of about 37 local runs
  during evaluation (2026-11-27), the OpenCode event stream was terminated (`ECONNRESET` / "terminated") right
  after a prompt was sent, with free RAM above 6 GB. The Local Agent then reports "OpenCode event stream failed:
  terminated" and the turn fails; no work is lost or misreported, but the turn must be retried by the user. The
  cause is unknown: OpenCode's log had no entries for the affected sessions. No fix is planned until the issue is
  reproduced in real use with enough diagnostics to identify the cause.

- Small samples with an 8B model: differences of one or two tasks are within run-to-run variance.
- Requirement extraction relies on English wording patterns; tasks phrased otherwise may yield no checkable
  requirements (reported as unverified, never as verified).
- Verification checks evidence, not semantics: a passing requested test does not prove requirements it does not cover.
- Import relationships are supporting evidence only (heuristic, JS/TS/Python patterns).
- Stopping a loop can end a run that would have succeeded after many more attempts.
- Claude Code remaining context is unavailable; Codex occupancy is unverified in real runs.
- Token estimates before sending are heuristic (not a tokenizer).
- Python, Go and Java toolchains are not installed on the development machine; multi-language evaluation uses
  JavaScript, TypeScript (Node type stripping), JSON and Markdown (Rust cannot link without MSVC build tools).
- Local models depend on the Ollama server configuration: the Ollama desktop app overrides
  `OLLAMA_CONTEXT_LENGTH` with its own setting, so a configured context budget only holds when the server is
  started with an explicit context length (the evaluation harness checks this and stops on a mismatch).
- qwen3.8:27b at 32,768 context runs 65% on a 16 GB GPU and leaves about 2–3 GB of free system RAM (32 GB machine).

## Development tracks

| Track | Branch | Purpose |
|---|---|---|
| Research (frozen) | `research/eval-v1` (tag `eval-v1-frozen`) | The framework and harness exactly as evaluated. No framework changes; only harness defect fixes, each reported. |
| Product | `dev/product` | Improvements driven by problems found in real coding projects: general-purpose solutions, minimal token overhead, native agent capabilities, human control. |

- Benchmark tasks in `bench/eval/` are never used to tune product changes. A product change is evaluated by a
  new experiment on a new frozen branch, never by re-running against tasks it was developed on.
- Raw execution records live only in `bench/results/` (git-ignored, local). Product branches never commit them.
- Excluded data stays in `bench/results/EXCLUDED-*` with an `EXCLUDED.md` stating why.
