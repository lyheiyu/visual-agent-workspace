# Evaluation plan: native OpenCode vs. Visual Agent Workspace

Status: **harness ready, full benchmark not started** (awaiting approval).

## Question

On the same local models and the same OpenCode runtime, does the Visual Agent Workspace (VAW) layer improve
task success and reduce wasted work compared with native OpenCode, without adding false completion claims or
human interventions?

## Arms

| | Native OpenCode | VAW |
|---|---|---|
| Runtime | OpenCode server, same binary and version | same |
| Generated config (provider, permission rules, limits) | `buildOpenCodeConfig` | same |
| Prompt | task prompt only | same prompt; VAW adds its workflow system prompt, state capsule, failure advice and bounded corrections |
| Approvals | one policy function answers every permission request | same function, via the VAW approval UI path |
| Budget | 300 s wall clock, 32,768 context, 8,192 output tokens | same |

VAW setting under test: `completionCorrection: true` (from `bench/eval/experiment.json`).

## Models

`qwen3:8b`, `gpt-oss:20b`, `qwen3.8:27b` via local Ollama. Model digests are recorded per experiment; models are
never pulled automatically.

## Tasks (unseen)

10 tasks written after development ended and never used for tuning: `bench/eval/tasks.js`.

| Task | Language | Type |
|---|---|---|
| js-lru-recency | JavaScript | bug fix |
| js-csv-quoted | JavaScript | bug fix (parsing) |
| js-cli-json-flag | JavaScript | feature, multi-file |
| js-slug-dedupe | JavaScript | refactor (new module) |
| ts-split-cents | TypeScript | bug fix |
| ts-emitter-once | TypeScript | feature |
| ts-config-validate | TypeScript | feature (validation, types) |
| js-locate-week | JavaScript | locate and fix (file not named) |
| js-retry-docs | JavaScript + Markdown | code and documentation |
| json-settings-migration | JSON + JavaScript | configuration migration |

Each task has a visible test the agent may run, a hidden checker the agent never sees (checks only stated
requirements), and a reference solution. `node bench/eval/validate-tasks.js` confirms, without any model, that
every fixture fails its hidden check and every reference solution passes it.

Language coverage is limited by the machine: Python, Go and Java are not installed and Rust cannot link (no MSVC
build tools). Tasks in those languages can be added once the toolchains exist; the harness only requires a
check command.

## Design

- 10 tasks × 3 models × 2 arms × 3 repeats = **180 runs**.
- Order: repeat → model → task; within each (task, model, repeat) the arm order is a seeded hash, so neither
  arm systematically runs first (model warm-up, cache).
- Each run starts from a fresh disposable git repository containing only the fixture.
- Expected duration (from the pilot): about 2.5 h, upper bound 4.5 h; hard upper bound 15 h (300 s per run).

## Metrics (identical extraction in both arms, from the raw OpenCode event stream)

| Metric | Definition |
|---|---|
| Task success | hidden checker passes on a copy of the final repo **and** no file outside the task's editable set changed |
| Tokens | provider-reported input (incl. cache) + output (incl. reasoning) over completed assistant messages |
| Execution time | wall clock from prompt to turn end (or budget) |
| Repeated failures | failed tool calls grouped by tool, failure category and target; count − 1 per group |
| False completion claim | final assistant text claims completion and task success is false |
| Human interventions | permission requests answered by the policy (each is a human decision in real use); approvals and rejections reported separately |
| VAW automatic interventions | automatic rejections, loop corrections, completion corrections (reported, not counted as human) |

## Analysis

- Per model and arm: success rate, median time and tokens, totals of repeated failures, false claims and
  interventions (`node bench/eval/summarize.js <resultsDir>`).
- Paired by (task, model, repeat): counts of only-VAW / only-native successes, exact two-sided sign test on the
  discordant pairs.
- Per task, to see which task types differ.
- Report effect sizes with counts; with 30 pairs per model, differences of a few runs are not significant.

## Records preserved per run (`bench/results/<experiment>/runs/<run>/`)

`events.jsonl` (every raw OpenCode event, timestamped), `result.json` (metrics and final reply),
`check.json` (hidden and visible check output), `diff.patch` (final changes), and for VAW
`vaw-execution-export.json` (operations, approvals, verification). `config.json` at the experiment root holds
the full configuration, task prompts and environment (framework commit and dirty flag, OpenCode, Ollama and Node
versions, model digests). Results are git-ignored and kept locally.

## Threats to validity

- The task author also developed the framework; tasks were written after development ended and are fixed before
  the first run. No framework change is allowed between runs of one experiment.
- The approval policy is automated; real users may approve or reject differently.
- One machine, one OpenCode version, local quantised models; results may not transfer to cloud agents.
- Codex and Claude Code are not part of this comparison (their native layers are not replaced by VAW).

## Smoke test (harness only, not evaluation data)

One task (`js-lru-recency`), `qwen3:8b`, both arms, one repeat, to verify plumbing. Native: did not succeed,
hit the 300 s budget, 36 approved permission requests (all within policy), 31 repeated failures. VAW:
succeeded in 38 s with 2 approvals. One sample; it shows the harness works, not that either arm is better.

## Pilot (harness only, not evaluation data)

12 runs (3 models × 2 arms × `js-lru-recency`, `js-cli-json-flag`), `bench/results/pilot-2026-11-27T14-59-16-712Z`.
Verified: identical fixture and OpenCode config per task × model in both arms; effective context 32,768 for all
models; raw-event and VAW token counts equal (6/6); no isolation flags; complete records; interrupted run resumed
with only the missing run executed. Run times 10–64 s, none near 300 s. Resources: qwen3:8b 10 GB, 100% GPU;
gpt-oss:20b 12.8 GB, 100% GPU; qwen3.8:27b 19 GB, 65% GPU, minimum free RAM 1.56 GB (safety stop triggered
once). Estimated full run: about 2.5 h, upper bound 4.5 h.

An earlier pilot attempt expanded to 180 runs because `--resume` ignored the stored scope, and ran with
Ollama's default contexts (40,960 / 131,072 / 262,144). It is kept in `bench/results/EXCLUDED-*` and excluded.

## Environment requirements

- Ollama started as `ollama serve` with `OLLAMA_CONTEXT_LENGTH=32768` (the desktop app overrides this
  setting). The runner stops if a loaded model's context differs from `budget.contextLimit`.
- Close large applications: the runner stops between runs (resumable) when free RAM falls below 2 GB or GPU memory
  exceeds 98%.

## Commands

```
node bench/eval/validate-tasks.js
node bench/eval/run.js --smoke
node bench/eval/run.js --pilot
node bench/eval/run.js --full                       # full experiment (only after approval)
node bench/eval/run.js --resume bench/results/<experiment>   # scope comes from the stored manifest
node bench/eval/summarize.js bench/results/<experiment>
```

A new experiment requires exactly one of `--smoke`, `--pilot`, `--full`; `--resume` refuses any scope option.
