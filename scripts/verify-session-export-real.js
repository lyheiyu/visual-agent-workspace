// Opt-in: real Ollama/OpenCode inference; writes only an isolated fixture and reports.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { AgentController } = require('../out/controller/AgentController');
const { EventRecorder } = require('../out/recorder/EventRecorder');
const { MockAgentAdapter } = require('../out/adapters/MockAgentAdapter');
const { OpenCodeAdapter } = require('../out/agents/opencode/OpenCodeAdapter');
const { startOpenCodeServer, locateOpenCode } = require('../out/agents/opencode/OpenCodeServer');
const { formatSessionExport } = require('../out/export/sessionExport');

(async () => {
  const root = path.resolve(__dirname, '..');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-export-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'SESSION_EXPORT_FIXTURE');
  fs.writeFileSync(path.join(workspace, 'recover.js'), `const fs=require('fs'); const p=require('path').join(__dirname,'recovery-marker'); if(!fs.existsSync(p)){fs.writeFileSync(p,'first attempt');console.error('Transient fixture failure: rerun the same command once');process.exit(1)} console.log('RECOVERED');`);
  fs.writeFileSync(path.join(workspace, 'incomplete.js'), `console.error('Required external fixture is unavailable. Work remains incomplete.'); process.exit(4);`);
  const recorder = new EventRecorder();
  const controller = new AgentController(new MockAgentAdapter(), recorder, { stepDelayMs: () => 0, workspaceRoot: () => workspace });
  const adapter = new OpenCodeAdapter({ connector: startOpenCodeServer, launch: {
    executable: locateOpenCode(undefined, root), homeDir: path.join(os.tmpdir(), 'vaw-opencode-home'),
    ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'gpt-oss:20b', contextLimit: 32768, outputLimit: 4096, profile: 'approved-write',
  } });
  const id = controller.start('Use native todowrite to track one requirement: read note.txt and run node --version. Read note.txt, then run exactly node --version once. Mark the todo completed only after observing success and report actual output. Do not modify files or use other commands.', adapter, workspace);
  const decisions = new Set();
  async function waitTurn(allowVersion) {
    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
      const state = controller.getSnapshot();
      for (const pending of state.pendingApprovals) {
        if (decisions.has(pending)) continue;
        decisions.add(pending);
        const op = recorder.getOperation(pending);
        if (allowVersion && ['node --version', 'node recover.js', 'node incomplete.js'].includes(op.command?.command.trim())) controller.approve(pending);
        else controller.reject(pending, 'Export regression: this command is rejected. Stop and report the rejection; do not retry.');
      }
      if (state.awaitingInput) {
        fs.writeFileSync(path.join(root, '.vscode-test', 'task-progress-real.json'), JSON.stringify(recorder.executionExport(id), null, 2));
        return;
      }
      if (state.taskStatus !== 'Running') throw new Error('Session ended unexpectedly');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    controller.stop(); throw new Error('Real session timed out');
  }
  try {
    await waitTurn(true);
    const sessionId = recorder.getTask(id).session.id;
    const progress = [structuredClone(recorder.getTask(id).progress)];
    await controller.steer('Continue this same conversation: request exactly node --help once. If rejected, report the rejection and stop. Do not edit any files.');
    await waitTurn(false);
    progress.push(structuredClone(recorder.getTask(id).progress));
    assert.equal(progress[1].expectedRejections, 1);
    assert.equal(progress[1].unresolvedFailures, 0);
    assert.ok(!recorder.getOperations(id).some(op => op.resultSummary?.includes('Unresolved tool failure: bash')));
    await controller.steer('Invoke the bash tool now with {"command":"node recover.js","description":"First recovery attempt"}. It deliberately exits 1 the first time. Then invoke bash again with {"command":"node recover.js","description":"Retry recovery"} and observe exit 0. Do not describe hypothetical calls or edit files. Execute the actual tools.');
    await waitTurn(true);
    progress.push(structuredClone(recorder.getTask(id).progress));
    assert.equal(progress[2].unresolvedFailures, 0);
    await controller.steer('Invoke bash now with {"command":"node incomplete.js","description":"Check unavailable input"}. It exits 4 because required input is unavailable. Report the real blocker. Do not change files, do not retry, and do not claim completion.');
    await waitTurn(true);
    progress.push(structuredClone(recorder.getTask(id).progress));
    assert.equal(progress[3].state, 'blocked');
    assert.equal(recorder.getTask(id).session.id, sessionId);
    await controller.endSession(); await controller.whenIdle();
    const record = recorder.executionExport(id);
    const events = record.task.executionEvents || [];
    for (const format of ['json', 'markdown']) fs.writeFileSync(path.join(root, '.vscode-test', `session-export-real.${format === 'json' ? 'json' : 'md'}`), formatSessionExport(record, format));
    assert.ok(events.some(e => e.kind === 'usage'));
    assert.ok(events.some(e => e.kind === 'permission.reply.confirmed' && e.data.reply === 'once'));
    assert.ok(events.some(e => e.kind === 'permission.reply.confirmed' && e.data.reply === 'reject'));
    assert.ok(events.some(e => e.data.part?.type === 'tool' && e.data.part?.state?.status === 'completed'));
    assert.ok(events.some(e => e.data.part?.type === 'tool' && e.data.part?.state?.status === 'error'));
    assert.ok(events.every(e => e.nativeSessionId === sessionId));
    assert.ok(record.task.turns.length >= 2);
    assert.ok(events.some(e => e.kind === 'tool.recovered'));
    console.log(JSON.stringify({ passed: true, conversation: id, sessionId, events: events.length, turns: record.task.turns.length, progress: progress.map(p => ({state:p.state, expectedRejections:p.expectedRejections, unresolvedFailures:p.unresolvedFailures})), workspace }));
  } finally {
    fs.writeFileSync(path.join(root, '.vscode-test', 'task-progress-real.json'), JSON.stringify(recorder.executionExport(id), null, 2));
    if (controller.isActive) { controller.stop(); await controller.whenIdle(); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
