import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyFailure, diagnoseCommand, failureDespiteExitZero } from '../agents/toolFailures';
import { EvidenceLedger, observationsFromOperations } from '../agents/evidenceLedger';
import { validateJsonCandidate } from '../analysis/jsonEditing';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { FakeOpenCode } from './support/fakeOpenCode';

// Output shapes as printed by Node 20, Python 3.12, pytest and Windows PowerShell 5.1.
const NODE_SYNTAX = `C:\\work\\demo\\math.js:7\n  return a / b\n         ^\n\nSyntaxError: Unexpected token '}'\n    at internalCompileFunction (node:internal/vm:76:18)\n\nNode.js v20.11.0`;
const NODE_MODULE = `node:internal/modules/cjs/loader:1147\n  throw err;\n  ^\n\nError: Cannot find module './utils/math'\nRequire stack:\n- C:\\work\\demo\\test.js\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1144:15)`;
const NODE_ASSERT = `node:assert:399\n    throw err;\n    ^\n\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n3 !== 2\n\n    at Object.<anonymous> (C:\\work\\demo\\test.js:5:8)\n    at Module._compile (node:internal/modules/cjs/loader:1376:14)`;
const PY_NAME = `Traceback (most recent call last):\n  File "/work/demo/app.py", line 12, in <module>\n    main()\n  File "/work/demo/app.py", line 9, in main\n    print(totl)\nNameError: name 'totl' is not defined`;
const PYTEST = `============ test session starts ============\ncollected 3 items\n\ntest_math.py ..F\n\n=========== 1 failed, 2 passed in 0.12s ===========`;
const PS_RECORD = `Get-Content : Cannot find path 'C:\\work\\demo\\data.json' because it does not exist.\nAt line:1 char:1\n+ Get-Content data.json | ConvertFrom-Json\n    + CategoryInfo          : ObjectNotFound: (C:\\work\\demo\\data.json:String) [Get-Content], ItemNotFoundException\n    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand`;
const JSON_BAD = `undefined:147\n    "id": "Q01",\n    ^\n\nSyntaxError: Expected double-quoted property name in JSON at position 3133\n    at JSON.parse (<anonymous>)\n    at Object.<anonymous> (C:\\work\\demo\\check.js:3:19)`;

test('cause-specific diagnosis with the first project location (runtime internals skipped)', () => {
  const cases: Array<[string, string, string | undefined, RegExp]> = [
    [NODE_SYNTAX, 'syntax', 'math.js:7', /Unexpected token/],
    [NODE_MODULE, 'missing-module', 'test.js', /\.\/utils\/math/],
    [NODE_ASSERT, 'assertion', 'test.js:5', /strictly equal/],
    [PY_NAME, 'undefined-name', 'app.py:12', /totl/],
    [PYTEST, 'tests-failed', undefined, /1 failed/],
    [PS_RECORD, 'shell-error', undefined, /CategoryInfo|FullyQualifiedErrorId/],
  ];
  for (const [output, cause, location, detail] of cases) {
    const d = diagnoseCommand(output)!;
    assert.equal(d.cause, cause, output.slice(0, 60));
    if (location?.includes(':')) assert.equal(d.location, location);
    assert.match(d.detail ?? '', detail);
  }
  assert.match(diagnoseCommand(NODE_ASSERT)!.advice, /do not weaken the test/);
  assert.equal(diagnoseCommand(JSON_BAD)!.location, 'check.js:3');
  assert.equal(diagnoseCommand('all good'), undefined);
  // classifyFailure keeps its category but gives the specific advice.
  const c = classifyFailure(NODE_ASSERT, 1);
  assert.equal(c.category, 'command-failed');
  assert.match(c.advice, /A check failed at test\.js:5/);
});

test('exit 0 is not success when the output shows a failure; strict markers only', () => {
  assert.ok(failureDespiteExitZero(NODE_ASSERT), 'piped uncaught exception (`node test.js | tail`)');
  assert.ok(failureDespiteExitZero(PY_NAME), 'traceback');
  assert.ok(failureDespiteExitZero(PYTEST), 'test summary with failures');
  assert.ok(failureDespiteExitZero(PS_RECORD), 'non-terminating PowerShell error');
  for (const fine of [
    'all tests passed',
    'Error: division by zero',                       // handled error message printed by the program
    'PARSE ERR: Expected double-quoted property name in JSON at position 3133', // recorded: script reports a finding
    '=========== 3 passed, 0 failed in 0.1s ===========',
    'Tests:       12 passed, 12 total',
  ]) assert.equal(failureDespiteExitZero(fine), undefined, fine);
});

test('recovery evidence: resolution names the edits in between; no edit means possibly intermittent', () => {
  const ledger = new EvidenceLedger(() => 'v');
  const run = (seq: number, ok: boolean, output = '') => ledger.observe({ kind: 'command', ok, seq, operationId: `op-run${seq}`, command: 'node test.js', signature: 'cmd:node test.js', exitCode: ok ? 0 : 1, output, error: ok ? undefined : output, validation: true });
  run(1, false, NODE_ASSERT);
  ledger.observe({ kind: 'edit', ok: true, seq: 2, operationId: 'op-edit2', file: 'math.js' });
  ledger.observe({ kind: 'command', ok: true, seq: 3, operationId: 'op-other', command: 'node -e "1"', signature: 'cmd:node -e 1', exitCode: 0 });
  let lines = ledger.render(800).join('\n');
  assert.match(lines, /UNRESOLVED `node test\.js` exit 1 \[assertion at test\.js:5\]/, 'a different successful command is not a resolution');
  run(4, true, 'all tests passed');
  lines = ledger.render(800).join('\n');
  assert.match(lines, /RESOLVED `node test\.js` exit 1 \[assertion at test\.js:5\] — the identical action later succeeded \[op run4\] after edits to math\.js/);

  const flaky = new EvidenceLedger(() => 'v');
  flaky.observe({ kind: 'command', ok: false, seq: 1, command: 'npm test', signature: 's', exitCode: 1, error: 'timed out after 30000ms' });
  flaky.observe({ kind: 'command', ok: true, seq: 2, command: 'npm test', signature: 's', exitCode: 0 });
  assert.match(flaky.render(800).join('\n'), /with no recorded change in between \(may be intermittent\)/);
});

test('a changed cause is partial progress, not resolution', () => {
  const ledger = new EvidenceLedger(() => 'v');
  const fail = (seq: number, output: string) => ledger.observe({ kind: 'command', ok: false, seq, command: 'node test.js', signature: 's', exitCode: 1, error: output });
  fail(1, NODE_SYNTAX);
  ledger.observe({ kind: 'edit', ok: true, seq: 2, file: 'math.js' });
  fail(3, NODE_ASSERT);
  const lines = ledger.render(800).join('\n');
  assert.match(lines, /UNRESOLVED `node test\.js` exit 1 \[assertion at test\.js:5\].*earlier cause syntax at math\.js:7 no longer occurs; the command still fails/);
  assert.doesNotMatch(lines, /^RESOLVED/m);
});

test('unchanged repeat of a failed command is recognised until something changes', () => {
  let version = 'v1';
  const ledger = new EvidenceLedger(() => version);
  ledger.observe({ kind: 'read', ok: true, seq: 1, file: 'data.json' });
  ledger.observe({ kind: 'command', ok: false, seq: 2, command: 'node check.js data.json', signature: 's', exitCode: 1, error: JSON_BAD });
  assert.equal(ledger.unchangedFailure('node  check.js data.json')?.cause, 'invalid-json at check.js:3');
  assert.equal(ledger.unchangedFailure('node other.js'), undefined);
  version = 'v2';
  assert.equal(ledger.unchangedFailure('node check.js data.json'), undefined, 'a named input changed');
  version = 'v1';
  ledger.observe({ kind: 'edit', ok: true, seq: 3, file: 'check.js' });
  assert.equal(ledger.unchangedFailure('node check.js data.json'), undefined, 'an edit since the failure');
});

test('observation-only ledgers (Codex, Claude Code) also treat an exit-0 failure as a failure', () => {
  const obs = observationsFromOperations([{ operationId: 'op-1', sequenceNumber: 1, operationType: 'Test', status: 'Completed', command: { command: 'node test.js | tail -5', exitCode: 0, stdout: NODE_ASSERT } }]);
  assert.equal(obs[0].ok, false);
});

test('invalid JSON can be repaired; a repair that drops content or stays invalid is still blocked', () => {
  const broken = '{\n  "precision": 2,\n  "label": "stats",\n}\n';
  const repaired = validateJsonCandidate('config.json', broken, '{\n  "precision": 2,\n  "label": "stats"\n}\n');
  assert.equal(repaired.length, 1);
  assert.match(repaired[0], /^Repairs invalid JSON/, 'allowed, labelled for the reviewer');
  assert.match(validateJsonCandidate('config.json', broken, '{\n  "precision": 2\n}\n')[0], /JSON repair lost 1 property/);
  assert.match(validateJsonCandidate('config.json', broken, '{ "precision": 2, }')[0], /^Original JSON is invalid and the edit does not make it valid/);
  // Valid JSON keeps the established protections.
  assert.match(validateJsonCandidate('a.json', '{"a":1,"b":2}', '{"a":1}')[0], /removed unexpectedly: b/);
  assert.match(validateJsonCandidate('a.json', '{"a":1}', '{"a":')[0], /^New JSON is invalid/);
});

const root = path.join(os.tmpdir(), 'vaw-error-recovery');
function start(fake: FakeOpenCode, task: string) {
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const id = c.start(task, new OpenCodeAdapter({ completionCorrection: false, connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 8192, outputLimit: 2048, profile: 'approved-write' } }), root);
  return { r, c, id };
}
async function approveAll(c: AgentController, until: () => boolean) {
  const end = Date.now() + 3000;
  const seen = new Set<string>();
  while (!until() && Date.now() < end) {
    for (const id of c.getSnapshot().pendingApprovals) if (!seen.has(id)) { seen.add(id); c.approve(id); }
    await new Promise((res) => setTimeout(res, 5));
  }
}

test('adapter: a piped test run that exits 0 but fails is not counted as a passing test', async () => {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    s.tool('t1', 'bash', 'running', { command: 'node test.js | tail -5' });
    await s.permission('p1', 'bash', 't1', { command: 'node test.js | tail -5' });
    s.tool('t1', 'bash', 'completed', { command: 'node test.js | tail -5' }, { output: NODE_ASSERT, metadata: { exit: 0, output: NODE_ASSERT } });
    s.text('t', 'All tests passed.'); s.idle();
  }, async (s) => { s.assistant('msg_a2'); s.text('t2', 'All tests passed.', 'msg_a2'); s.idle(); }];
  const { r, c, id } = start(fake, 'Fix math.js and run node test.js');
  await approveAll(c, () => c.getSnapshot().awaitingInput);
  const events = r.getTask(id)!.executionEvents ?? [];
  assert.ok(events.some((e) => e.kind === 'command.exit-zero-failure' && (e.data as any).cause === 'assertion'));
  const correction = fake.requests.filter((q) => q.route.endsWith('/prompt_async'))[1]?.body.parts[0].text ?? '';
  assert.match(correction, /Recorded failing test: node test\.js \| tail -5/, 'treated as a failing test: one bounded correction');
  const verification = events.filter((e) => e.kind === 'task.verification').at(-1)?.data as any;
  assert.ok(verification.unsupportedClaims.some((x: string) => /latest recorded test run failed/.test(x)), 'the "all tests passed" claim is not supported');
  assert.notEqual(r.getTask(id)?.progress?.state, 'completed');
  await c.endSession(); await c.whenIdle();
});

test('adapter: an unchanged repeat of a failed command carries a note to the reviewer, who still decides', async () => {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    for (const n of [1, 2]) {
      s.tool(`c${n}`, 'bash', 'running', { command: 'node test.js' });
      await s.permission(`p${n}`, 'bash', `c${n}`, { command: 'node test.js' });
      s.tool(`c${n}`, 'bash', 'completed', { command: 'node test.js' }, { output: NODE_ASSERT, metadata: { exit: 1, output: NODE_ASSERT } });
    }
    s.idle();
  }, async (s) => { s.assistant('msg_a2'); s.text('t2', 'Still failing.', 'msg_a2'); s.idle(); }];
  const { r, c, id } = start(fake, 'Run node test.js');
  await approveAll(c, () => c.getSnapshot().awaitingInput);
  const ops = r.getOperations(id).filter((op) => op.command?.command === 'node test.js');
  assert.equal(ops.length, 2);
  assert.doesNotMatch(JSON.stringify(ops[0]), /already failed/);
  assert.match(JSON.stringify(ops[1]), /This exact command already failed \(assertion at test\.js:5\) and no files changed since/);
  assert.deepEqual(fake.replies.map((x) => x.reply), ['once', 'once'], 'approval stays with the user');
  await c.endSession(); await c.whenIdle();
});
