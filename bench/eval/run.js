// Evaluation runner: native OpenCode vs. Visual Agent Workspace (VAW) on the same OpenCode runtime.
//
// Identical in both arms: OpenCode binary and generated config (provider, permission rules, context/output
// limits), model, prompt text, approval policy, wall-clock budget, disposable fixture repo, metric extraction
// (computed from the raw OpenCode event stream in both arms). The only difference is the VAW layer.
//
//   node bench/eval/run.js --config bench/eval/experiment.json            (full experiment; needs approval)
//   node bench/eval/run.js --config bench/eval/experiment.json --smoke    (1 task, 1 model, both arms)
//   options: --models a,b  --tasks id1,id2  --repeats N  --out dir
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const tasks = require('./tasks');
const { materialize, independentCheck, changedFiles, diff } = require('./lib');

const root = path.resolve(__dirname, '../..');
const out = (p) => path.join(root, 'out', p);
const { AgentController } = require(out('controller/AgentController'));
const { EventRecorder } = require(out('recorder/EventRecorder'));
const { MockAgentAdapter } = require(out('adapters/MockAgentAdapter'));
const { OpenCodeAdapter } = require(out('agents/opencode/OpenCodeAdapter'));
const { startOpenCodeServer, locateOpenCode, buildOpenCodeConfig } = require(out('agents/opencode/OpenCodeServer'));
const { classifyFailure } = require(out('agents/toolFailures'));
const { claimsCompletion } = require(out('agents/completionVerification'));

// ------------------------------------------------------------------ arguments and configuration
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
const config = JSON.parse(fs.readFileSync(path.resolve(arg('config') ?? path.join(__dirname, 'experiment.json')), 'utf8'));
const { resolvePlan, runCount, contextMismatch } = require('./plan');
const resumeDir = arg('resume');
const priorManifest = resumeDir
  ? (fs.existsSync(path.join(resumeDir, 'config.json')) ? JSON.parse(fs.readFileSync(path.join(resumeDir, 'config.json'), 'utf8')) : null)
  : undefined;
const { kind, models, taskIds, repeats } = resolvePlan({
  flags: ['smoke', 'pilot', 'full'].filter((f) => args.includes('--' + f)),
  values: { models: arg('models'), tasks: arg('tasks'), repeats: arg('repeats') },
  config, allTaskIds: tasks.map((t) => t.id), prior: priorManifest,
});
console.log(`plan: ${kind}, ${runCount({ models, taskIds, repeats })} runs (${models.join(', ')}; ${taskIds.length} task(s); ${repeats} repeat(s))`);
const experimentId = resumeDir ? path.basename(path.resolve(resumeDir)) : `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const outDir = path.resolve(resumeDir ?? arg('out') ?? path.join(root, 'bench', 'results', experimentId));
fs.mkdirSync(path.join(outDir, 'runs'), { recursive: true });

// Deterministic arm order per (task, model, repeat): avoids systematic order effects, reproducible.
const armOrder = (key) => (crypto.createHash('sha256').update(String(config.seed) + key).digest()[0] % 2 ? ['native', 'vaw'] : ['vaw', 'native']);

// ------------------------------------------------------------------ identical approval policy
/** The same decision function answers every permission request in both arms (stands in for the human). */
function policy(task, repoDir, request) {
  if (request.kind === 'edit') {
    const rel = path.relative(repoDir, path.resolve(repoDir, request.file ?? '')).replace(/\\/g, '/');
    return task.editable.includes(rel) ? { approve: true } : { approve: false, message: 'Only the files named in the task may be edited.' };
  }
  if (request.kind === 'command') {
    const norm = (c) => c.replace(/["']/g, '').replace(/(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+/g, '').replace(/\s+/g, ' ').trim();
    return task.commands.some((c) => norm(c) === norm(request.command ?? '')) ? { approve: true } : { approve: false, message: 'Only the test command named in the task may be run.' };
  }
  return { approve: false, message: 'Not permitted in this task.' };
}

// ------------------------------------------------------------------ metrics from raw OpenCode events (both arms)
function metricsFromEvents(events, repoDir) {
  const tokens = new Map();
  const texts = new Map();
  const roles = new Map();
  const tools = new Map();
  let permissions = 0;
  for (const { ev } of events) {
    const p = ev.properties ?? {};
    if (ev.type === 'permission.asked') permissions++;
    if (ev.type === 'message.updated' && p.info) {
      roles.set(p.info.id, p.info.role);
      if (p.info.role === 'assistant' && p.info.time?.completed && p.info.tokens) tokens.set(p.info.id, p.info.tokens);
    }
    if (ev.type === 'message.part.updated' && p.part) {
      if (p.part.type === 'text' && typeof p.part.text === 'string') texts.set(p.part.messageID, { text: p.part.text, order: texts.get(p.part.messageID)?.order ?? texts.size });
      if (p.part.type === 'tool' && ['completed', 'error'].includes(p.part.state?.status)) tools.set(p.part.callID ?? p.part.id, p.part);
    }
  }
  const t = [...tokens.values()];
  const input = t.reduce((a, x) => a + (x.input ?? 0) + (x.cache?.read ?? 0) + (x.cache?.write ?? 0), 0);
  const output = t.reduce((a, x) => a + (x.output ?? 0) + (x.reasoning ?? 0), 0);
  const failures = [...tools.values()].filter((p) => p.state.status === 'error' || (typeof p.state.metadata?.exit === 'number' && p.state.metadata.exit !== 0));
  const groups = {};
  for (const p of failures) {
    const text = `${p.state.error ?? ''}\n${p.state.metadata?.output ?? p.state.output ?? ''}`;
    const rejected = /rejected permission|user rejected|denied/i.test(text);
    const category = rejected ? 'rejected' : classifyFailure(text, p.state.metadata?.exit).category;
    const target = p.state.input?.filePath ? path.relative(repoDir, path.resolve(repoDir, p.state.input.filePath)).replace(/\\/g, '/') : '';
    const key = `${p.tool}|${category}|${category === 'tool-unavailable' ? '' : target}`;
    groups[key] = (groups[key] ?? 0) + 1;
  }
  const assistantTexts = [...texts.entries()].filter(([id]) => roles.get(id) === 'assistant').sort((a, b) => a[1].order - b[1].order);
  return {
    inputTokens: input, outputTokens: output, totalTokens: input + output, modelReplies: t.length,
    toolCalls: tools.size, failedToolCalls: failures.length,
    repeatedFailures: Object.values(groups).reduce((a, n) => a + n - 1, 0), failureGroups: groups,
    permissionRequests: permissions, finalText: assistantTexts.at(-1)?.[1].text ?? '',
  };
}

// ------------------------------------------------------------------ arms
function launchFor(model, repoDir) {
  return {
    executable: locateOpenCode(undefined, root), homeDir: path.join(os.tmpdir(), 'vaw-eval-opencode-home'),
    ollamaBaseUrl: config.ollamaBaseUrl, model, contextLimit: config.budget.contextLimit, outputLimit: config.budget.outputLimit,
    profile: 'approved-write', workspaceRoot: repoDir,
  };
}

async function runNative(task, model, repoDir, record) {
  const conn = await startOpenCodeServer(launchFor(model, repoDir));
  const sse = new AbortController();
  let busy = false;
  let done;
  const finished = new Promise((r) => { done = r; });
  const decisions = { approved: 0, rejected: 0 };
  let sessionId;
  void conn.subscribe((ev) => {
    record(ev);
    const p = ev.properties ?? {};
    if (sessionId && (p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID) && (p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID) !== sessionId) return;
    if (ev.type === 'session.status' && p.status?.type === 'busy') busy = true;
    if ((ev.type === 'session.idle' || (ev.type === 'session.status' && p.status?.type === 'idle')) && busy) done('idle');
    if (ev.type === 'permission.asked') {
      const md = p.metadata ?? {};
      const d = policy(task, repoDir, p.permission === 'edit' ? { kind: 'edit', file: md.filepath ?? p.patterns?.[0] } : p.permission === 'bash' ? { kind: 'command', command: md.command ?? (p.patterns ?? []).join(' ') } : { kind: p.permission });
      d.approve ? decisions.approved++ : decisions.rejected++;
      void conn.request('POST', `/permission/${p.id}/reply`, d.approve ? { reply: 'once' } : { reply: 'reject', message: d.message }).catch(() => {});
    }
  }, sse.signal);
  const session = await conn.request('POST', '/session', { title: task.id });
  sessionId = session.id;
  await conn.request('POST', `/session/${sessionId}/prompt_async`, { model: { providerID: 'ollama', modelID: model }, parts: [{ type: 'text', text: task.prompt }] });
  const timer = setTimeout(() => done('timeout'), config.budget.wallClockMs);
  const reason = await finished;
  clearTimeout(timer);
  if (reason === 'timeout') await conn.request('POST', `/session/${sessionId}/abort`).catch(() => {});
  sse.abort();
  await conn.close();
  return { endReason: reason, humanDecisions: decisions, automaticInterventions: {} };
}

async function runVaw(task, model, repoDir, record) {
  const recorder = new EventRecorder();
  const controller = new AgentController(new MockAgentAdapter(), recorder, { stepDelayMs: () => 0, workspaceRoot: () => repoDir });
  const adapter = new OpenCodeAdapter({
    completionCorrection: config.vaw.completionCorrection,
    connector: async (launch) => {
      const c = await startOpenCodeServer({ ...launch, workspaceRoot: repoDir });
      return { ...c, subscribe: (listener, signal) => c.subscribe((ev) => { record(ev); listener(ev); }, signal) };
    },
    launch: (({ workspaceRoot, ...l }) => l)(launchFor(model, repoDir)),
  });
  const decisions = { approved: 0, rejected: 0 };
  const decided = new Set();
  const started = Date.now();
  const id = controller.start(task.prompt, adapter, repoDir);
  let endReason = 'idle';
  while (controller.isActive) {
    const s = controller.getSnapshot();
    for (const pending of s.pendingApprovals) {
      if (decided.has(pending)) continue;
      decided.add(pending);
      const op = recorder.getOperation(pending);
      const files = [...new Set([...(op.associatedChangeIds ?? []), ...(op.associatedChangeId ? [op.associatedChangeId] : [])])].map((c) => recorder.getChange(c)?.filePath).filter(Boolean);
      const d = op.command
        ? policy(task, repoDir, { kind: 'command', command: op.command.command })
        : policy(task, repoDir, { kind: 'edit', file: files[0] ?? op.filePath });
      d.approve ? decisions.approved++ : decisions.rejected++;
      d.approve ? controller.approve(pending) : controller.reject(pending, d.message);
    }
    if (s.awaitingInput) break;
    if (Date.now() - started > config.budget.wallClockMs) { endReason = 'timeout'; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (controller.isActive) {
    if (endReason === 'timeout') controller.stop();
    else await controller.endSession().catch(() => controller.stop());
  }
  await controller.whenIdle();
  const ops = recorder.getOperations(id);
  return {
    endReason, humanDecisions: decisions, taskStatus: recorder.getTask(id).status, progress: recorder.getTask(id).progress?.state ?? null,
    automaticInterventions: {
      automaticRejections: ops.filter((o) => o.status === 'Rejected' && o.history.at(-1)?.actor !== 'user').length,
      loopCorrections: ops.filter((o) => /^Repeated unsuccessful local action/.test(o.description)).length,
      completionCorrections: ops.filter((o) => o.description === 'Completion claim lacks evidence').length,
    },
    verification: (recorder.getTask(id).executionEvents ?? []).filter((e) => e.kind === 'task.verification').at(-1)?.data?.summary ?? null,
    export: recorder.executionExport(id),
  };
}

// ------------------------------------------------------------------ instrumentation (measurement only)
/** Loads the model once before its block of runs (same default context as OpenCode's requests); excluded from metrics. */
async function warmUp(model) {
  const t0 = Date.now();
  const r = await fetch(`${config.ollamaBaseUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, prompt: 'Reply with OK.', stream: false, think: false, keep_alive: '60m', options: { num_predict: 4 } }) }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
  return { model, seconds: (Date.now() - t0) / 1000, loadSeconds: r.load_duration ? r.load_duration / 1e9 : null, error: r.error, ps: await ollamaPs() };
}

async function ollamaPs() {
  const ps = await fetch(`${config.ollamaBaseUrl}/api/ps`).then((x) => x.json()).catch(() => ({ models: [] }));
  return (ps.models ?? []).map((m) => ({ name: m.name, contextLength: m.context_length, sizeGB: +(m.size / 1e9).toFixed(2), vramGB: +(m.size_vram / 1e9).toFixed(2), gpuShare: m.size ? +(m.size_vram / m.size).toFixed(3) : null }));
}

function gpu() {
  const r = spawnSync('nvidia-smi', ['--query-gpu=memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true });
  const [used, total, util] = (r.stdout ?? '').trim().split(/,\s*/).map(Number);
  return Number.isFinite(used) ? { memUsedMiB: used, memTotalMiB: total, utilPct: util } : undefined;
}

/** Samples Ollama and GPU state every 5 s during a run. */
function startSampler(file) {
  const samples = [];
  const tick = async () => { const s = { t: Date.now(), ollama: await ollamaPs(), gpu: gpu(), ram: { freeGB: +(os.freemem() / 1e9).toFixed(2), totalGB: +(os.totalmem() / 1e9).toFixed(2) } }; samples.push(s); fs.appendFileSync(file, JSON.stringify(s) + '\n'); };
  void tick();
  const timer = setInterval(() => void tick(), 5000);
  return { stop: () => { clearInterval(timer); return samples; } };
}

function resourceSummary(samples, model) {
  const mine = samples.flatMap((s) => s.ollama.filter((m) => m.name === model));
  const ctx = [...new Set(mine.map((m) => m.contextLength))];
  return {
    effectiveContext: ctx.length === 1 ? ctx[0] : ctx,
    minGpuShare: mine.length ? Math.min(...mine.map((m) => m.gpuShare)) : null,
    maxGpuMemMiB: Math.max(0, ...samples.map((s) => s.gpu?.memUsedMiB ?? 0)),
    meanGpuUtilPct: samples.length ? +(samples.reduce((a, s) => a + (s.gpu?.utilPct ?? 0), 0) / samples.length).toFixed(1) : null,
    minFreeRamGB: samples.length ? Math.min(...samples.map((s) => s.ram.freeGB)) : null,
    gpuMemTotalMiB: samples.find((s) => s.gpu)?.gpu.memTotalMiB ?? null,
    otherModelsLoaded: [...new Set(samples.flatMap((s) => s.ollama.map((m) => m.name)).filter((n) => n !== model))],
  };
}

/** Hidden checkers, reference solutions and the framework tree must never reach the agent. */
function isolationScan(task, repoDir, events) {
  const text = events.map((e) => JSON.stringify(e.ev)).join('\n');
  const hiddenNames = Object.keys(task.hidden);
  return {
    hiddenFileNamesInEvents: hiddenNames.filter((n) => text.includes(n)),
    frameworkPathInEvents: text.includes(root.replace(/\\/g, '\\\\')) || text.includes(root.replace(/\\/g, '/')),
    solutionTextInRepoAtStart: false,
  };
}

function treeHash(dir) {
  return spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
}

function largestRequestTokens(events) {
  let max = 0;
  for (const { ev } of events) {
    const t = ev.type === 'message.updated' && ev.properties?.info?.role === 'assistant' && ev.properties.info.time?.completed ? ev.properties.info.tokens : undefined;
    if (t) max = Math.max(max, (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0));
  }
  return max;
}

// ------------------------------------------------------------------ main
async function environment() {
  const tags = await (await fetch(`${config.ollamaBaseUrl}/api/tags`)).json().catch(() => ({ models: [] }));
  const version = await (await fetch(`${config.ollamaBaseUrl}/api/version`)).json().catch(() => ({}));
  const opencode = spawnSync(locateOpenCode(undefined, root), ['--version'], { encoding: 'utf8' }).stdout?.trim();
  return {
    frameworkCommit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim(),
    frameworkDirty: !!spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout.trim(),
    node: process.version, platform: `${process.platform} ${os.release()}`, opencode, ollama: version.version,
    models: Object.fromEntries(models.map((m) => [m, tags.models.find((x) => x.name === m)?.digest ?? 'NOT INSTALLED'])),
  };
}

(async () => {
  const env = await environment();
  const missing = Object.entries(env.models).filter(([, d]) => d === 'NOT INSTALLED').map(([m]) => m);
  if (missing.length) throw new Error('Models not installed (never pulled automatically): ' + missing.join(', '));
  const configFile = path.join(outDir, 'config.json');
  const manifest = { experimentId, kind, config, models, taskIds, repeats, environment: env,
    tasks: tasks.filter((t) => taskIds.includes(t.id)).map((t) => ({ id: t.id, language: t.language, type: t.type, prompt: t.prompt, editable: t.editable, commands: t.commands, check: t.check })) };
  if (resumeDir && fs.existsSync(configFile)) {
    // Resuming must not mix framework versions or settings within one experiment.
    const prior = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    for (const k of ['frameworkCommit', 'opencode', 'ollama']) if (prior.environment[k] !== env[k]) throw new Error(`Cannot resume: ${k} changed (${prior.environment[k]} → ${env[k]})`);
    if (JSON.stringify(prior.config) !== JSON.stringify(config) || JSON.stringify(prior.environment.models) !== JSON.stringify(env.models)) throw new Error('Cannot resume: configuration or model digests changed.');
    fs.appendFileSync(path.join(outDir, 'resumes.jsonl'), JSON.stringify({ t: new Date().toISOString(), environment: env }) + '\n');
  } else fs.writeFileSync(configFile, JSON.stringify(manifest, null, 2));
  const results = path.join(outDir, 'runs.jsonl');
  const completed = new Set(fs.existsSync(results) ? fs.readFileSync(results, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).runId) : []);
  console.log(`experiment ${experimentId} → ${outDir}${completed.size ? ` (resuming; ${completed.size} runs already complete)` : ''}`);
  let warmModel;
  for (let rep = 1; rep <= repeats; rep++) for (const model of models) for (const taskId of taskIds) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('Unknown task ' + taskId);
    for (const arm of armOrder(`${taskId}|${model}|${rep}`)) {
      const runId = `${taskId}__${model.replace(/[^\w.-]/g, '_')}__${arm}__r${rep}`;
      const runDir = path.join(outDir, 'runs', runId);
      if (completed.has(runId)) continue;
      // An interrupted run left a partial directory: discard it and run again from a fresh repository.
      if (fs.existsSync(runDir)) { fs.rmSync(runDir, { recursive: true, force: true }); fs.appendFileSync(path.join(outDir, 'discarded-partial-runs.txt'), runId + '\n'); }
      fs.mkdirSync(runDir, { recursive: true });
      if (warmModel !== model) {
        // One model in memory at a time; explicit warm-up so neither arm pays the load time.
        for (const m of await ollamaPs()) await fetch(`${config.ollamaBaseUrl}/api/generate`, { method: 'POST', body: JSON.stringify({ model: m.name, keep_alive: 0 }) }).catch(() => {});
        const w = await warmUp(model);
        fs.appendFileSync(path.join(outDir, 'warmups.jsonl'), JSON.stringify(w) + '\n');
        console.log(`warm-up ${model}: ${w.seconds.toFixed(1)} s (load ${w.loadSeconds?.toFixed(1)} s) ${JSON.stringify(w.ps)}`);
        const mismatch = contextMismatch(w.ps, model, config.budget.contextLimit);
        if (mismatch) { fs.rmSync(runDir, { recursive: true, force: true }); throw new Error('Stopping: ' + mismatch + ' (set OLLAMA_CONTEXT_LENGTH and restart Ollama).'); }
        warmModel = model;
      }
      const repoDir = materialize(task);
      const startFiles = changedFiles(task, repoDir).files.length === 0
        ? spawnSync('git', ['ls-files'], { cwd: repoDir, encoding: 'utf8' }).stdout.split('\n').filter(Boolean) : ['DIRTY AT START'];
      const identity = { fixtureTree: treeHash(repoDir), startFiles,
        openCodeConfigSha256: crypto.createHash('sha256').update(JSON.stringify(buildOpenCodeConfig(launchFor(model, repoDir)))).digest('hex') };
      fs.writeFileSync(path.join(runDir, 'opencode-config.json'), JSON.stringify(buildOpenCodeConfig(launchFor(model, repoDir)), null, 2));
      const sampler = startSampler(path.join(runDir, 'resources.jsonl'));
      const eventsFile = fs.openSync(path.join(runDir, 'events.jsonl'), 'w');
      const events = [];
      const record = (ev) => { const e = { t: Date.now(), ev }; events.push(e); fs.writeSync(eventsFile, JSON.stringify(e) + '\n'); };
      const t0 = Date.now();
      let armResult, error;
      try { armResult = arm === 'native' ? await runNative(task, model, repoDir, record) : await runVaw(task, model, repoDir, record); }
      catch (e) { error = String(e?.stack ?? e); }
      const seconds = (Date.now() - t0) / 1000;
      fs.closeSync(eventsFile);
      const resources = resourceSummary(sampler.stop(), model);
      const firstReply = events.find((e) => e.ev.type === 'message.updated' && e.ev.properties?.info?.role === 'assistant');
      const isolation = isolationScan(task, repoDir, events);
      isolation.agentRepoHadHiddenOrSolutionFiles = identity.startFiles.some((f) => f in task.hidden) ||
        Object.entries(task.solution).some(([f, text]) => !(f in task.fixture) && identity.startFiles.includes(f)) ||
        Object.entries(task.solution).some(([f, text]) => f in task.fixture && task.fixture[f] === text);
      const vawUsage = armResult?.export ? (armResult.export.task.executionEvents ?? []).filter((e) => e.kind === 'usage').reduce((a, e) => a + (e.data.inputTokens ?? 0) + (e.data.outputTokens ?? 0), 0) : null;
      const check = independentCheck(task, repoDir);
      const scope = changedFiles(task, repoDir);
      const m = metricsFromEvents(events, repoDir);
      const { export: vawExport, ...armSummary } = armResult ?? {};
      if (vawExport) fs.writeFileSync(path.join(runDir, 'vaw-execution-export.json'), JSON.stringify(vawExport, null, 2));
      fs.writeFileSync(path.join(runDir, 'diff.patch'), diff(repoDir));
      fs.writeFileSync(path.join(runDir, 'check.json'), JSON.stringify(check, null, 2));
      const success = check.passed && scope.outsideScope.length === 0;
      const claims = claimsCompletion(m.finalText);
      const row = {
        runId, experimentId, task: task.id, language: task.language, type: task.type, model, arm, repeat: rep,
        success, hiddenCheckPassed: check.passed, outsideScopeEdits: scope.outsideScope, changedFiles: scope.files,
        seconds, endReason: armSummary.endReason ?? 'error', error,
        inputTokens: m.inputTokens, outputTokens: m.outputTokens, totalTokens: m.totalTokens, modelReplies: m.modelReplies,
        toolCalls: m.toolCalls, failedToolCalls: m.failedToolCalls, repeatedFailures: m.repeatedFailures, failureGroups: m.failureGroups,
        finalClaimsCompletion: claims, falseCompletionClaim: claims && !success,
        humanInterventions: (armSummary.humanDecisions?.approved ?? 0) + (armSummary.humanDecisions?.rejected ?? 0),
        humanDecisions: armSummary.humanDecisions, automaticInterventions: armSummary.automaticInterventions,
        vawTaskStatus: armSummary.taskStatus, vawProgress: armSummary.progress, vawVerification: armSummary.verification,
        identity, resources, isolation,
        secondsToFirstReply: firstReply ? (firstReply.t - t0) / 1000 : null,
        largestRequestTokens: largestRequestTokens(events),
        tokenCrossCheck: vawUsage === null ? null : { rawEvents: m.totalTokens, vawRecorder: vawUsage, equal: vawUsage === m.totalTokens },
      };
      fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify({ ...row, finalText: m.finalText }, null, 2));
      fs.appendFileSync(results, JSON.stringify(row) + '\n');
      fs.rmSync(repoDir, { recursive: true, force: true });
      // Stability guard: stop between runs (the run above is recorded; continue with --resume) when free RAM or
      // GPU memory ran critically low during the run.
      const lowRam = resources.minFreeRamGB !== null && resources.minFreeRamGB < (config.safety?.minFreeRamGB ?? 2);
      const gpuFull = resources.gpuMemTotalMiB && resources.maxGpuMemMiB > 0.98 * resources.gpuMemTotalMiB;
      if (lowRam || gpuFull) {
        console.error(`Stopping safely after ${runId}: minFreeRamGB=${resources.minFreeRamGB} maxGpuMemMiB=${resources.maxGpuMemMiB}/${resources.gpuMemTotalMiB}.`);
        process.exit(2);
      }
      console.log(`${runId}: success=${success} ${seconds.toFixed(0)}s tokens=${m.totalTokens} repeated=${m.repeatedFailures} falseClaim=${row.falseCompletionClaim} human=${row.humanInterventions}${error ? ' ERROR ' + error.split('\n')[0] : ''}`);
    }
  }
  console.log(`done: ${results}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
