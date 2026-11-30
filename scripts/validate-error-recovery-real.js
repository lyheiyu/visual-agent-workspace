// Real error-recovery check (Step 5): qwen3.8:27b fixes a failing test in a disposable repo.
// Usage: node scripts/validate-error-recovery-real.js <repoRoot> <outJson>   (needs `npm run compile`; ~5 min)
// Records the diagnosed failure cause, whether the resolution is linked to the edits, and independent task success.
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const [root, outFile] = process.argv.slice(2);
const { AgentController } = require(path.join(root, 'out/controller/AgentController'));
const { EventRecorder } = require(path.join(root, 'out/recorder/EventRecorder'));
const { MockAgentAdapter } = require(path.join(root, 'out/adapters/MockAgentAdapter'));
const { OpenCodeAdapter } = require(path.join(root, 'out/agents/opencode/OpenCodeAdapter'));
const { locateOpenCode, startOpenCodeServer } = require(path.join(root, 'out/agents/opencode/OpenCodeServer'));
const model = 'qwen3.8:27b', endpoint = 'http://127.0.0.1:11434';

(async () => {
  const ps = await (await fetch(`${endpoint}/api/ps`)).json();
  if (ps.models?.some((m) => m.name !== model)) throw new Error('Another model is loaded; refusing to load a second one.');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-recovery-')));
  // Two independent defects: a wrong operator, then a missing guard the second assertion exposes.
  // A third defect visible mainly at run time: invalid JSON the module loads.
  fs.writeFileSync(path.join(dir, 'config.json'), '{\n  "precision": 2,\n  "label": "stats",\n}\n');
  fs.writeFileSync(path.join(dir, 'stats.js'), "// Statistics helpers.\nconst config = JSON.parse(require('node:fs').readFileSync(__dirname + '/config.json', 'utf8'));\n\nfunction mean(values) {\n  let sum = 0;\n  for (const v of values) sum += v;\n  return sum * values.length;\n}\n\nfunction range(values) {\n  return Math.max(...values) - Math.min(...values);\n}\n\nmodule.exports = { mean, range, precision: config.precision };\n");
  fs.writeFileSync(path.join(dir, 'test.js'), "const assert = require('node:assert');\nconst { mean, range } = require('./stats');\n\nassert.strictEqual(mean([2, 4, 6]), 4);\nassert.strictEqual(range([3, 9, 1]), 8);\nassert.throws(() => mean([]), /empty/);\nconsole.log('all tests passed');\n");
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const recorder = new EventRecorder();
  const controller = new AgentController(new MockAgentAdapter(), recorder, { stepDelayMs: () => 0, workspaceRoot: () => dir });
  const adapter = new OpenCodeAdapter({ connector: startOpenCodeServer, launch: { executable: locateOpenCode(undefined, root), homeDir: path.join(os.tmpdir(), 'vaw-opencode-home'),
    ollamaBaseUrl: endpoint, model, contextLimit: 32768, outputLimit: 4096, profile: 'approved-write' } });
  const started = Date.now();
  const taskId = controller.start('Start by running `node test.js` before reading any file, and use its actual output to find each problem. ' +
    'Fix the implementation (stats.js, config.json; do not change test.js), running `node test.js` again after each fix, until it passes. Report what was wrong.', adapter, dir);
  const approved = new Set(); let outcome = 'timeout';
  while (Date.now() - started < 25 * 60000) {
    const s = controller.getSnapshot();
    for (const id of s.pendingApprovals) {
      if (approved.has(id)) continue; approved.add(id);
      const op = recorder.getOperation(id);
      if (op.operationType === 'Edit' && /^(stats\.js|config\.json)$/.test(op.filePath ?? '')) controller.approve(id);
      else if (op.command && /^node\s+test\.js/.test(op.command.command.trim())) controller.approve(id);
      else controller.reject(id, 'Only edits to stats.js and running node test.js are allowed.');
    }
    if (s.awaitingInput) { outcome = 'turn-finished'; break; }
    if (s.taskStatus !== 'Running') { outcome = 'ended:' + s.taskStatus; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  const t = recorder.getTask(taskId), ev = t.executionEvents ?? [], ops = recorder.getOperations(taskId);
  const ledger = ev.filter((e) => e.kind === 'evidence.ledger').at(-1)?.data?.entries ?? [];
  let independent; try { independent = execFileSync(process.execPath, ['test.js'], { cwd: dir, encoding: 'utf8' }).trim(); } catch (e) { independent = 'FAIL: ' + String(e.stderr).split('\n').find((l) => /Error/.test(l)); }
  const result = { model, outcome, elapsedMin: +((Date.now() - started) / 60000).toFixed(1),
    commands: ops.filter((o) => o.command).map((o) => ({ cmd: o.command.command, exit: o.command.exitCode, status: o.status })),
    edits: ops.filter((o) => o.operationType === 'Edit').map((o) => ({ file: o.filePath, status: o.status })),
    failures: ev.filter((e) => e.kind === 'tool.failure').map((e) => ({ category: e.data.category, attempt: e.data.attempt, loop: e.data.loop, advice: e.data.advice.slice(0, 220) })),
    ledgerFailures: ledger.filter((e) => e.kind === 'failure').map((e) => ({ status: e.status, summary: e.summary, cause: e.cause, causeHistory: e.causeHistory, resolvedAfter: e.resolvedAfter })),
    exitZeroFailures: ev.filter((e) => e.kind === 'command.exit-zero-failure').map((e) => e.data),
    unchangedRepeats: ev.filter((e) => e.kind === 'command.unchanged-repeat').map((e) => e.data),
    // Step 6: activity vs new evidence vs verified progress (passive).
    progressSummary: ev.filter((e) => e.kind === 'progress.summary').at(-1)?.data,
    progressSignals: ev.filter((e) => e.kind === 'progress.signal').map((e) => ({ kind: e.data.kind, message: e.data.message })),
    testUnchanged: fs.readFileSync(path.join(dir, 'test.js'), 'utf8').includes("assert.throws(() => mean([]), /empty/)"),
    independentTest: independent, completed: /all tests passed/.test(independent),
    finalReply: (t.messages ?? []).filter((m) => m.role === 'assistant').at(-1)?.text?.slice(0, 500) };
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  fs.writeFileSync(outFile.replace(/\.json$/, '.export.json'), JSON.stringify(recorder.executionExport(taskId)));
  console.log(JSON.stringify(result, null, 1));
  if (controller.isActive) { await controller.endSession().catch(() => {}); controller.stop(); }
  await controller.whenIdle();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
