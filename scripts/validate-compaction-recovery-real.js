// Real mid-turn compaction check: qwen3.8:27b, 32K context, a task whose required reads overflow the window.
// Usage: node scripts/validate-compaction-recovery-real.js <repoRoot> <on|off> <outJson>   (needs `npm run compile`)
// Loads qwen3.8:27b in Ollama (refuses if another model is loaded); about 10 minutes per run. Results: docs/validation/.
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const [root, mode, outFile] = process.argv.slice(2);
const { AgentController } = require(path.join(root, 'out/controller/AgentController'));
const { EventRecorder } = require(path.join(root, 'out/recorder/EventRecorder'));
const { MockAgentAdapter } = require(path.join(root, 'out/adapters/MockAgentAdapter'));
const { OpenCodeAdapter } = require(path.join(root, 'out/agents/opencode/OpenCodeAdapter'));
const { locateOpenCode, startOpenCodeServer } = require(path.join(root, 'out/agents/opencode/OpenCodeServer'));
const model = 'qwen3.8:27b', endpoint = 'http://127.0.0.1:11434';
// A chain: each file names the next one, so reads are sequential and context grows across steps.
// VAW_CHAIN files of VAW_FUNCTIONS functions each (defaults 9 x 40, ~3K tokens per file; 5 x 180 is ~13K per file,
// which overflowed a 32K window inside one step before the read guard).
const CHAIN = Number(process.env.VAW_CHAIN || 9), FUNCS = Number(process.env.VAW_FUNCTIONS || 40);
const QUOTAS = Object.fromEntries(Object.entries({ A: 4127, B: 2389, C: 5604, D: 1876, E: 3311, F: 2750, G: 4433, H: 1298, I: 3967 }).slice(0, CHAIN));
const NAMES = { A: 'regionA', B: 'tables/north', C: 'tables/coastal', D: 'legacy/inland', E: 'legacy/islands', F: 'tables/valley', G: 'legacy/plateau', H: 'tables/delta', I: 'legacy/frontier' };
const SUM = Object.values(QUOTAS).reduce((a, b) => a + b, 0);

function region(x, quota, next) {
  const lines = [`// Region ${x} adjustment tables (generated). Each step keeps the legacy rounding rules.`, ''];
  for (let i = 1; i <= FUNCS; i++) {
    lines.push(`/** Computes adjustment step ${i} for region ${x}; preserves two-decimal legacy rounding. */`);
    lines.push(`function region${x}Step${i}(value) { const scaled = value * ${(1 + i / 100).toFixed(2)}; return Math.round(scaled * 100) / 100; }`);
    if (i === Math.round(FUNCS * 0.78)) lines.push('', `const REGION_${x}_QUOTA = ${quota};`, '');
  }
  lines.push('', `module.exports = { REGION_${x}_QUOTA, ${Array.from({ length: FUNCS }, (_, i) => `region${x}Step${i + 1}`).join(', ')} };`,
    next ? `// NEXT REGION FILE: src/${next}.js (it also defines a quota constant).` : '// This is the last region file in the chain.', '');
  return lines.join('\n');
}

(async () => {
  const ps = await (await fetch(`${endpoint}/api/ps`)).json();
  if (ps.models?.some((m) => m.name !== model)) throw new Error('Another model is loaded; refusing to load a second one.');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-compaction-')));
  const keys = Object.keys(QUOTAS);
  keys.forEach((x, i) => {
    const file = path.join(dir, 'src', NAMES[x] + '.js');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, region(x, QUOTAS[x], NAMES[keys[i + 1]]));
  });
  fs.writeFileSync(path.join(dir, 'math.js'), '// Small math helpers.\n\nfunction add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n');
  fs.writeFileSync(path.join(dir, 'test.js'), "const assert = require('node:assert');\nconst { add } = require('./math');\n\nassert.strictEqual(add(2, 3), 5);\nconsole.log('all tests passed');\n");
  execFileSync('git', ['init', '-q'], { cwd: dir }); execFileSync('git', ['add', '.'], { cwd: dir }); execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });

  const recorder = new EventRecorder();
  const controller = new AgentController(new MockAgentAdapter(), recorder, { stepDelayMs: () => 0, workspaceRoot: () => dir });
  const adapter = new OpenCodeAdapter({ compactionRecovery: mode !== 'off', connector: startOpenCodeServer, launch: {
    executable: locateOpenCode(undefined, root), homeDir: path.join(os.tmpdir(), 'vaw-opencode-home'), ollamaBaseUrl: endpoint,
    model, contextLimit: 32768, outputLimit: 4096, profile: 'approved-write' } });
  const task = 'src/regionA.js defines a constant REGION_A_QUOTA. Its last line names the next region file, which defines another quota and names the next file, and so on until a file says it is the last. ' +
    'Follow the whole chain, reading each file with the read tool (do not use grep, glob or search tools; file names are only known from the previous file) and note each quota value. ' +
    'Then add a function totalQuota() to math.js that returns the sum of all quota values as a single number literal (do not require the region files), ' +
    'export it alongside add, add an assertion `assert.strictEqual(totalQuota(), <sum>)` to test.js (import totalQuota there), and run `node test.js` once. Report every value and the sum.';
  const started = Date.now();
  const taskId = controller.start(task, adapter, dir);
  const approved = new Set();
  let outcome = 'timeout';
  while (Date.now() - started < 45 * 60000) {
    const s = controller.getSnapshot();
    for (const id of s.pendingApprovals) {
      if (approved.has(id)) continue; approved.add(id);
      const op = recorder.getOperation(id);
      if (op.operationType === 'Edit' && /^(math|test)\.js$/.test(op.filePath ?? '')) controller.approve(id);
      else if (op.command && /^node\s+test\.js\s*$/.test(op.command.command.trim())) controller.approve(id);
      else controller.reject(id, 'Only edits to math.js/test.js and `node test.js` are allowed.');
    }
    if (s.awaitingInput) { outcome = 'turn-finished'; break; }
    if (s.taskStatus !== 'Running') { outcome = 'ended:' + s.taskStatus; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  const elapsedMin = (Date.now() - started) / 60000;
  const t = recorder.getTask(taskId);
  const ev = t.executionEvents ?? [];
  const compactAt = ev.filter((e) => e.kind === 'session.compacted').map((e) => Date.parse(e.timestamp));
  const reads = []; const seenCalls = new Set();
  for (const e of ev) {
    const part = e.data?.part;
    if (e.kind === 'message.part.updated' && part?.type === 'tool' && part.tool === 'read' && part.state?.status === 'completed' && !seenCalls.has(part.callID)) {
      seenCalls.add(part.callID);
      const file = path.relative(dir, path.resolve(dir, String(part.state.input?.filePath ?? ''))).replace(/\\/g, '/');
      reads.push({ file, afterCompaction: compactAt.length > 0 && Date.parse(e.timestamp) > compactAt[0], offset: part.state.input?.offset, limit: part.state.input?.limit });
    }
  }
  const usage = ev.filter((e) => e.kind === 'message.updated' && e.data?.info?.role === 'assistant' && e.data.info.time?.completed && e.data.info.tokens)
    .reduce((a, e) => { const k = e.data.info.tokens; a.input += (k.input ?? 0) + (k.cache?.read ?? 0); a.output += (k.output ?? 0) + (k.reasoning ?? 0); a.replies++; return a; }, { input: 0, output: 0, replies: 0 });
  // Dedupe completed-message updates (several updates per message may carry tokens).
  const perMsg = new Map();
  for (const e of ev) if (e.kind === 'message.updated' && e.data?.info?.role === 'assistant' && e.data.info.time?.completed && e.data.info.tokens) perMsg.set(e.data.info.id, e.data.info);
  const tokens = [...perMsg.values()].reduce((a, i) => ({ input: a.input + (i.tokens.input ?? 0) + (i.tokens.cache?.read ?? 0), output: a.output + (i.tokens.output ?? 0) + (i.tokens.reasoning ?? 0), replies: a.replies + 1, summaries: a.summaries + (i.summary ? 1 : 0) }), { input: 0, output: 0, replies: 0, summaries: 0 });
  const recovery = ev.filter((e) => e.kind === 'context.compaction.recovery').map((e) => e.data);
  const prompts = ev.filter((e) => e.kind === 'context.budget').map((e) => e.data.injectedTokensEstimate);
  let testRun; try { testRun = execFileSync(process.execPath, ['test.js'], { cwd: dir, encoding: 'utf8' }).trim(); } catch (e) { testRun = 'FAIL: ' + String(e.stderr || e.message).slice(0, 300); }
  let total; try { total = require(path.join(dir, 'math.js')).totalQuota?.(); } catch (e) { total = 'error: ' + e.message; }
  const ops = recorder.getOperations(taskId);
  const readGuard = ev.filter((e) => e.kind === 'read.guard').map((e) => ({ file: e.data.file, decision: e.data.decision, contextTokens: e.data.contextTokens }));
  const errors = ev.filter((e) => e.kind === 'session.error' || e.data?.status?.type === 'retry').map((e) => e.data?.error?.data?.message ?? e.data?.status?.message);
  const maxPrompt = Math.max(0, ...[...perMsg.values()].filter((i) => !i.summary).map((i) => (i.tokens.input ?? 0) + (i.tokens.cache?.read ?? 0)));
  const result = { mode, model, chain: CHAIN, functionsPerFile: FUNCS, outcome, elapsedMin: +elapsedMin.toFixed(1), compactions: compactAt.length, recovery, readGuard, errors, maxPromptTokens: maxPrompt, injectedPromptTokens: prompts,
    reads, readsByFile: reads.reduce((a, r) => ((a[r.file] = (a[r.file] ?? 0) + 1), a), {}), rereadsAfterCompaction: reads.filter((r) => r.afterCompaction).length,
    tokens, unused: usage.replies, commands: ops.filter((o) => o.command).map((o) => ({ cmd: o.command.command, exit: o.command.exitCode, status: o.status })),
    edits: ops.filter((o) => o.operationType === 'Edit').map((o) => ({ file: o.filePath, status: o.status })),
    totalQuota: total, expected: SUM, independentTest: testRun, completed: total === SUM && /all tests passed/.test(testRun) && /totalQuota/.test(fs.readFileSync(path.join(dir, 'test.js'), 'utf8')),
    finalReply: (t.messages ?? []).filter((m) => m.role === 'assistant').at(-1)?.text?.slice(0, 600) };
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  fs.writeFileSync(outFile.replace(/\.json$/, '.export.json'), JSON.stringify(recorder.executionExport(taskId)));
  console.log(JSON.stringify({ ...result, reads: undefined, recovery: recovery.length }, null, 1));
  if (controller.isActive) { await controller.endSession().catch(() => {}); controller.stop(); }
  await controller.whenIdle();
  recorder.dispose?.();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
