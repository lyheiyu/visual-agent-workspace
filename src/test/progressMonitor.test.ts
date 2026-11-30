import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProgressMonitor } from '../agents/progressMonitor';
import { EvidenceLedger, Observation, observationsFromOperations } from '../agents/evidenceLedger';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { FakeOpenCode } from './support/fakeOpenCode';
import * as fs from 'node:fs';

const fixture: { operations: any[] } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'recorded-local-session.json'), 'utf8'));

function run(steps: Array<Observation | { search: string }>, version = () => 'v') {
  const ledger = new EvidenceLedger(version);
  const monitor = new ProgressMonitor({ stallActions: 4, noProgressActions: 6, repeats: 3 });
  const signals: string[] = [];
  for (const s of steps) {
    if ('kind' in s) ledger.observe(s);
    for (const x of monitor.step(ledger.snapshot(), 'search' in s ? s.search : undefined)) signals.push(x.kind);
  }
  return { monitor, signals };
}
const read = (seq: number, file = 'a.js'): Observation => ({ kind: 'read', ok: true, seq, file });
const edit = (seq: number, file = 'a.js'): Observation => ({ kind: 'edit', ok: true, seq, file });
const test_ = (seq: number, ok: boolean, output = ''): Observation => ({ kind: 'command', ok, seq, command: 'node test.js', signature: 'cmd:t', exitCode: ok ? 0 : 1, output, error: ok ? undefined : output, validation: true });

test('activity, new evidence and verified progress are separate; edits are not progress', () => {
  const { monitor } = run([read(1), read(2, 'b.js'), edit(3), edit(4, 'b.js')]);
  const s = monitor.summary();
  assert.deepEqual([s.actions, s.evidenceActions, s.verifiedProgress], [4, 4, 0], 'reads and edits are evidence, not progress');
  const fixed = run([test_(1, false, 'AssertionError: x'), edit(2), test_(3, true, 'all tests passed')]).monitor.summary();
  assert.equal(fixed.verifiedProgress, 1, 'the identical re-run passing is one verified step (resolution and check together)');
  assert.match(fixed.lastProgress ?? '', /resolved `node test\.js`/);
  const stale = run([test_(1, true, 'ok'), edit(2)]).monitor.summary();
  assert.equal(stale.verifiedProgress, 1, 'a passing check counts once; a later edit does not add progress');
});

test('repeating unchanged reads or searches is activity, not evidence; signals once per streak', () => {
  const { signals, monitor } = run([read(1), read(2), read(3), read(4), read(5), { search: 'grep {"pattern":"foo"}' }, { search: 'grep {"pattern":"foo"}' }, { search: 'grep {"pattern":"foo"}' }]);
  assert.deepEqual(monitor.summary().evidenceActions, 1);
  assert.equal(signals.filter((k) => k === 'repeated-investigation').length, 2, 'one for the read, one for the search');
  assert.equal(signals.filter((k) => k === 'no-new-evidence').length, 1, 'reported once per streak');
  assert.match(monitor.line()!, /the last 7 actions added no new evidence/);
});

test('a changed file makes a re-read new evidence again (no false repeated-investigation)', () => {
  let v = 'v1';
  const ledger = new EvidenceLedger(() => v);
  const monitor = new ProgressMonitor({ stallActions: 4, noProgressActions: 99, repeats: 3 });
  const kinds: string[] = [];
  for (const [i, change] of [[1, false], [2, true], [3, false], [4, true], [5, false]] as const) {
    if (change) v = 'v' + i;
    ledger.observe(read(i));
    kinds.push(...monitor.step(ledger.snapshot()).map((s) => s.kind));
  }
  assert.ok(!kinds.includes('repeated-investigation'));
});

test('no verified progress: reported after the threshold, reset by progress', () => {
  const steps: Observation[] = [];
  for (let i = 1; i <= 6; i++) steps.push(i % 2 ? read(i, `f${i}.js`) : edit(i, `f${i}.js`));
  assert.ok(run(steps).signals.includes('no-verified-progress'));
  const withProgress = [...steps.slice(0, 4), test_(5, true, 'ok'), read(6, 'x.js')];
  assert.ok(!run(withProgress).signals.includes('no-verified-progress'));
});

test('recorded 100-minute local session: activity with no verified progress, repeated reads flagged', () => {
  const ledger = new EvidenceLedger(() => 'v');
  const monitor = new ProgressMonitor();
  const signals: Array<{ kind: string; seq: number }> = [];
  for (const o of observationsFromOperations(fixture.operations as any)) {
    ledger.observe(o);
    signals.push(...monitor.step(ledger.snapshot()).map((s) => ({ kind: s.kind, seq: o.seq })));
  }
  const s = monitor.summary();
  assert.equal(s.verifiedProgress, 0, 'no failure was resolved and no check passed after the last edit');
  assert.ok(s.evidenceActions > s.actions / 2, 'most actions did add evidence: activity was not idle');
  assert.ok(signals.some((x) => x.kind === 'no-verified-progress'));
  assert.equal(signals.filter((x) => x.kind === 'repeated-investigation').length, 2);
});

test('adapter: signals are passive (no abort, no extra prompt) and the next prompt carries the progress line', async () => {
  const root = path.join(os.tmpdir(), 'vaw-progress');
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    for (let i = 1; i <= 9; i++) s.tool(`g${i}`, 'grep', 'completed', { pattern: 'needle' }, { output: 'no matches' });
    s.text('t', 'Still looking.'); s.idle();
  }, async (s) => { s.assistant('msg_a2'); s.text('t2', 'ok', 'msg_a2'); s.idle(); }];
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const id = c.start('Find the needle', new OpenCodeAdapter({ connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 8192, outputLimit: 2048, profile: 'approved-write' } }), root);
  const wait = async () => { const end = Date.now() + 3000; while (!c.getSnapshot().awaitingInput && Date.now() < end) await new Promise((res) => setTimeout(res, 5)); };
  await wait();
  assert.equal(fake.aborted, false);
  assert.equal(fake.requests.filter((q) => q.route.endsWith('/prompt_async')).length, 1, 'no automatic correction prompt');
  const ops = r.getOperations(id).map((o) => o.description);
  assert.ok(ops.includes('Repeated investigation / 重复调查'));
  assert.ok(ops.includes('No new evidence / 没有新的证据'));
  const summary = (r.getTask(id)!.executionEvents ?? []).find((e) => e.kind === 'progress.summary')?.data as any;
  assert.equal(summary.actions, 9);
  await c.steer('Try another way');
  await wait();
  assert.match(fake.requests.filter((q) => q.route.endsWith('/prompt_async'))[1].body.system, /PROGRESS \(recorded, not a completion judgement\): 9 actions/);
  await c.endSession(); await c.whenIdle();
});
