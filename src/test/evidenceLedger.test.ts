import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EvidenceLedger, commandFiles, observationsFromOperations, outputExcerpt } from '../agents/evidenceLedger';
import { contextCapsule } from '../agents/contextManagement';
import { estimateTokens } from '../analysis/estimateTokens';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { CodexAppServerAdapter } from '../adapters/codex/CodexAppServerAdapter';
import { CodexRpcClient } from '../adapters/codex/CodexRpcClient';
import { getProfile } from '../adapters/codex/profiles';
import { FakeOpenCode } from './support/fakeOpenCode';
import { FakeCodexServer, commandItem } from './support/fakeCodex';

// Recorded local-agent session: the exported operation list (project root replaced by <root>).
const recorded: { operations: any[] } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'recorded-local-session.json'), 'utf8'));
const opBySeq = (seq: number) => recorded.operations.find((o) => o.sequenceNumber === seq);

function recordedLedger(upToSeq = Infinity) {
  const ledger = new EvidenceLedger(() => 'unchanged');
  for (const o of observationsFromOperations(recorded.operations.filter((op) => op.sequenceNumber <= upToSeq))) ledger.observe(o);
  return ledger;
}

// ------------------------------------------------------------------ recorded session

test('recorded session: every successful command, read and edit, and every failure is in the ledger with its operation id', () => {
  const ledger = recordedLedger();
  const entries = ledger.snapshot();
  const finished = recorded.operations.filter((o) => ['Completed', 'Failed'].includes(o.status));
  const commands = finished.filter((o) => o.command);
  const okCommands = commands.filter((o) => o.status === 'Completed' && (o.command.exitCode ?? 0) === 0);
  const failedCommands = commands.filter((o) => !okCommands.includes(o));
  const reads = finished.filter((o) => o.operationType === 'Read' && o.filePath);
  for (const op of [...commands, ...reads]) {
    assert.ok(entries.some((e) => e.operationIds.includes(op.operationId)), `op ${op.sequenceNumber} (${op.description.slice(0, 50)}) covered`);
  }
  assert.equal(entries.filter((e) => e.kind === 'command').length, okCommands.length);
  assert.equal(entries.filter((e) => e.kind === 'failure').length, failedCommands.length);
  // Repeated reads are merged per file and range, not listed again.
  const readEntries = entries.filter((e) => e.kind === 'read');
  assert.ok(readEntries.length < reads.length, `${reads.length} reads → ${readEntries.length} entries`);
  assert.equal(readEntries.reduce((n, e) => n + e.count, 0), reads.length);
  assert.equal(readEntries.find((e) => e.key === 'read:data/world_story.json:all')!.count, 2, 'world_story.json read in full twice (ops #8, #12)');
});

test('recorded session: the findings later lost to compaction are preserved, failures stay unresolved', () => {
  const ledger = recordedLedger();
  const lines = ledger.render(500).join('\n');
  // Op 51 (#51): located the JSON error; op 29 (#29): established the inline DB structure.
  assert.match(lines, /PARSE ERR: Expected double-quoted property name in JSON at position 3133 \(line 147 column 5\)/);
  assert.match(lines, /regions 9 npcs 24 quests 12 endings 4/);
  assert.match(lines, new RegExp(`op ${opBySeq(51).operationId.slice(3, 11)}`));
  // Different later commands succeeded, but none re-ran a failed command: no failure is counted as resolved.
  assert.equal(ledger.snapshot().filter((e) => e.status === 'resolved').length, 0);
  assert.ok(ledger.snapshot().filter((e) => e.status === 'unresolved').length >= 7);
  // Cause diagnosed from the real output, with its location.
  assert.match(lines, /UNRESOLVED `node _analyze\.js` exit 1 \[undefined-name at _analyze\.js:1\]: require is not defined in ES module scope/);
  assert.match(lines, /READ \(unchanged since read; re-read only if needed\): data\/world_story\.json/);
  assert.ok(estimateTokens(lines) <= 500);
});

test('recorded session: capsule with the ledger is smaller than the capsule actually sent at the same point', () => {
  // The recorded turn-2 capsule: original task, three full approval commands and three failure lines (805 tokens measured).
  const decisions = recorded.operations.filter((o) => o.command && o.sequenceNumber >= 44 && o.sequenceNumber <= 46).map((o) => 'approved bash: ' + o.command.command);
  const before = contextCapsule({ original: '请继续帮我开发 故事线吧', current: 'x', decisions,
    evidence: ['bash: error — command-failed: The command failed. Fix the cause shown in its output, then run it once more. SyntaxError: missing ) after argument list',
      "bash: error — command-failed: The command failed. Fix the cause shown in its output, then run it once more. SyntaxError: Unexpected token 'const'",
      'bash: error — command-failed: The command failed. Fix the cause shown in its output, then run it once more. SyntaxError: Unexpected end of input'] }, 2500);
  const after = contextCapsule({ original: '请继续帮我开发 故事线吧', current: 'x', decisions: decisions.map((d) => d.slice(0, 109) + '…'), ledger: recordedLedger(46).render(500) }, 2500);
  assert.ok(estimateTokens(after) < estimateTokens(before), `${estimateTokens(after)} < ${estimateTokens(before)}`);
  assert.match(after, /regions 9 npcs 24/, 'with the finding the old capsule did not carry');
  assert.doesNotMatch(before, /regions 9 npcs 24/);
});

// ------------------------------------------------------------------ semantics

test('only an identical successful re-run verifies a resolution', () => {
  const l = new EvidenceLedger();
  l.observe({ kind: 'command', ok: false, seq: 1, operationId: 'op-a1', command: 'node check.js', exitCode: 1, error: 'Error: boom', signature: 'cmd:node check.js' });
  l.observe({ kind: 'command', ok: false, seq: 2, operationId: 'op-b2', command: 'node other.js', exitCode: 1, error: 'Error: x', signature: 'cmd:node other.js' });
  l.observe({ kind: 'command', ok: true, seq: 3, operationId: 'op-c3', command: 'node different.js', exitCode: 0, output: 'ok', signature: 'cmd:node different.js' });
  assert.deepEqual(l.snapshot().filter((e) => e.kind === 'failure').map((e) => e.status), ['unresolved', 'unresolved'], 'a different success resolves nothing');
  l.observe({ kind: 'command', ok: true, seq: 4, operationId: 'op-d4', command: 'node check.js', exitCode: 0, output: 'ok', signature: 'cmd:node check.js' });
  const check = l.snapshot().find((e) => e.key === 'failure:cmd:node check.js')!;
  assert.equal(check.status, 'resolved');
  assert.equal(check.resolvedBy, 'op-d4');
  assert.match(l.render(400).join('\n'), /RESOLVED `node check\.js` exit 1 — the identical action later succeeded \[op d4\]/);
});

test('a later different edit of the same file is noted but not counted as the fix', () => {
  const l = new EvidenceLedger();
  l.observe({ kind: 'edit', ok: false, seq: 1, operationId: 'op-e1', tool: 'edit', file: 'a.js', error: 'Could not find oldString', signature: 'edit:{"x":1}' });
  l.observe({ kind: 'edit', ok: true, seq: 2, operationId: 'op-e2', tool: 'edit', file: 'a.js', signature: 'edit:{"x":2}' });
  const failure = l.snapshot().find((e) => e.kind === 'failure')!;
  assert.equal(failure.status, 'unresolved');
  assert.equal(failure.laterSuccess, 'op-e2');
  assert.match(l.render(400).join('\n'), /a later different edit of this file succeeded \[op e2\]; not verified as the fix/);
});

test('stale evidence is marked, kept in history, and kept out of current facts', () => {
  const versions: Record<string, string | undefined> = { 'data.json': 'v1', 'b.js': 'b1' };
  const l = new EvidenceLedger((f) => versions[f]);
  l.observe({ kind: 'read', ok: true, seq: 1, operationId: 'op-r1', file: 'data.json' });
  l.observe({ kind: 'command', ok: true, seq: 2, operationId: 'op-c2', command: 'node -e "JSON.parse(require(\'fs\').readFileSync(\'data.json\'))"', exitCode: 0, output: 'valid', files: ['data.json'] });
  l.observe({ kind: 'command', ok: true, seq: 3, operationId: 'op-t3', command: 'node test.js', exitCode: 0, output: 'all passed', validation: true });
  l.observe({ kind: 'read', ok: true, seq: 4, operationId: 'op-r4', file: 'b.js' });
  assert.ok(l.snapshot().every((e) => e.status === 'observed'));
  // The file changes on disk (any cause), and a later edit of b.js is recorded.
  versions['data.json'] = 'v2';
  l.observe({ kind: 'edit', ok: true, seq: 5, operationId: 'op-e5', file: 'b.js' });
  const byOp = (id: string) => l.snapshot().find((e) => e.operationIds.includes(id))!;
  assert.equal(byOp('op-r1').status, 'stale');
  assert.equal(byOp('op-r1').staleReason, 'data.json changed after it was read');
  assert.equal(byOp('op-c2').status, 'stale', 'command result depends on the changed file');
  assert.equal(byOp('op-t3').staleReason, 'result predates a later edit', 'validation is invalidated by any later edit');
  assert.equal(byOp('op-r4').status, 'stale', 'a recorded edit after the read');
  assert.equal(l.snapshot().length, 5, 'history kept');
  const lines = l.render(400).join('\n');
  assert.match(lines, /STALE \(inputs changed; do not rely on\):.*data\.json changed after it was read/);
  assert.doesNotMatch(lines, /READ \(unchanged/, 'stale reads are not presented as current');
  assert.doesNotMatch(lines, /CHECK /, 'stale test results are not presented as current');
  assert.match(lines, /EDITED \(current\): b\.js \[op e5\]/);
  // Re-reading the changed file gives a fresh observation again.
  l.observe({ kind: 'read', ok: true, seq: 6, operationId: 'op-r6', file: 'data.json' });
  assert.equal(byOp('op-r6').status, 'observed');
});

test('model claims are recorded separately and never as observed evidence', () => {
  const l = new EvidenceLedger();
  l.observe({ kind: 'claim', ok: true, seq: 1, text: 'Done. All tests pass and the JSON is fixed.' });
  const claim = l.snapshot()[0];
  assert.equal(claim.status, 'claimed');
  assert.match(l.render(300).join('\n'), /MODEL CLAIM \(not evidence\): Done\. All tests pass/);
});

test('deduplication, bounded operation ids, and priority under a small budget', () => {
  const l = new EvidenceLedger();
  for (let i = 1; i <= 9; i++) l.observe({ kind: 'read', ok: true, seq: i, operationId: `op-r${i}`, file: 'big.json' });
  const read = l.snapshot().find((e) => e.kind === 'read')!;
  assert.equal(read.count, 9);
  assert.equal(read.operationIds.length, 6, 'operation ids bounded');
  for (let i = 0; i < 30; i++) l.observe({ kind: 'command', ok: true, seq: 20 + i, operationId: `op-c${i}`, command: `node step${i}.js`, exitCode: 0, output: 'x'.repeat(300) });
  l.observe({ kind: 'command', ok: false, seq: 99, operationId: 'op-f', command: 'node broken.js', exitCode: 1, error: 'TypeError: x is undefined' });
  const lines = l.render(120);
  assert.ok(estimateTokens(lines.join('\n')) <= 120);
  assert.match(lines[1], /^UNRESOLVED `node broken\.js` exit 1 \[type\]: x is undefined/, 'unresolved failures first');
});

test('excerpts prefer error lines and drop runtime noise; command file detection', () => {
  assert.equal(outputExcerpt('[eval]:1\nconst x\n      ^\n\nSyntaxError: Unexpected end of input\n    at foo (x.js:1)\n\nNode.js v22.15.0\n'), 'SyntaxError: Unexpected end of input');
  assert.deepEqual(commandFiles('node -e "JSON.parse(require(\'fs\').readFileSync(\'data/world_story.json\'))" && node ./a.cjs'), ['data/world_story.json', 'a.cjs']);
});

// ------------------------------------------------------------------ integration (no model)

test('local agent: ledger is built from tool results, injected into the next prompt and recorded', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-ledger-'));
  fs.writeFileSync(path.join(root, 'data.json'), '{"a":1}');
  const fake = new FakeOpenCode();
  fake.turns = [
    async (s) => {
      s.assistant();
      s.tool('r1', 'read', 'completed', { filePath: path.join(root, 'data.json') }, { output: '{"a":1}', title: 'data.json' });
      s.tool('b1', 'bash', 'running', { command: 'node check.js', workdir: root });
      await s.permission('p1', 'bash', 'b1', { command: 'node check.js' });
      s.tool('b1', 'bash', 'completed', { command: 'node check.js', workdir: root }, { metadata: { exit: 0, output: 'regions 9 npcs 24' }, output: 'regions 9 npcs 24' });
      s.idle();
    },
    async (s) => { s.assistant('msg_a2'); s.text('t2', 'ok', 'msg_a2'); s.idle(); },
  ];
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const a = new OpenCodeAdapter({ completionCorrection: false, connector: async () => fake,
    launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 32768, outputLimit: 8192, profile: 'approved-write' } });
  const id = c.start('Check the data', a, root);
  const until = async (p: () => boolean) => { const end = Date.now() + 4000; while (!p() && Date.now() < end) { const q = c.getSnapshot().awaitingApprovalFor; if (q) c.approve(q); await new Promise((res) => setTimeout(res, 5)); } };
  await until(() => c.getSnapshot().awaitingInput);
  await c.steer('Continue');
  await until(() => c.getSnapshot().awaitingInput && fake.requests.filter((q) => q.route.endsWith('/prompt_async')).length === 2);
  const second = fake.requests.filter((q) => q.route.endsWith('/prompt_async'))[1].body.system as string;
  const bashOp = r.getOperations(id).find((o) => o.command?.command === 'node check.js')!;
  assert.match(second, /Evidence ledger \(recorded tool results; model claims are not evidence\):/);
  assert.match(second, new RegExp(`RESULT \`node check\\.js\` exit 0: regions 9 npcs 24 \\[op ${bashOp.operationId.slice(3, 11)}\\]`));
  assert.match(second, /READ \(unchanged since read; re-read only if needed\): data\.json all/);
  const recordedLedgerEvent = (r.getTask(id)?.executionEvents ?? []).filter((e) => e.kind === 'evidence.ledger').at(-1)!;
  assert.ok(recordedLedgerEvent, 'ledger snapshot in the execution record');
  assert.ok((recordedLedgerEvent.data as any).entries.some((e: any) => e.kind === 'command' && e.operationIds.includes(bashOp.operationId)));
  await c.endSession(); await c.whenIdle();
});

test('Codex: the same ledger is recorded from operations, observation only (nothing injected)', async () => {
  const ROOT = path.resolve(__dirname, '..', '..', 'demo-workspace');
  const server = new FakeCodexServer();
  server.onTurnStarted = async (s) => {
    s.itemStarted(commandItem(ROOT));
    s.itemCompleted(commandItem(ROOT, { status: 'completed', exitCode: 0, aggregatedOutput: 'def validate_samples', durationMs: 5 }));
    s.itemCompleted({ type: 'agentMessage', id: 'msg-1', text: 'validate_samples only checks sample_id.' });
    s.completeTurn('completed');
  };
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(undefined, { durationScale: 0 }), r, { stepDelayMs: () => 0, workspaceRoot: () => ROOT });
  const adapter = new CodexAppServerAdapter({ connector: () => new CodexRpcClient(server), profile: getProfile('observe') });
  const id = c.start('Inspect validation', adapter);
  const end = Date.now() + 4000;
  while (!c.getSnapshot().awaitingInput && c.isActive && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
  const ev = (r.getTask(id)?.executionEvents ?? []).find((e) => e.kind === 'evidence.ledger');
  assert.ok(ev, 'ledger recorded for Codex');
  assert.match((ev!.data as any).source, /observed only; not injected/);
  assert.ok((ev!.data as any).entries.some((e: any) => e.kind === 'command' && /def validate_samples/.test(e.detail ?? '')));
  assert.ok(!server.received.some((m) => JSON.stringify(m.params ?? {}).includes('Evidence ledger')), 'nothing sent to Codex');
  if (c.isActive) await c.endSession();
  await c.whenIdle();
});
