import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as os from 'node:os';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { FakeOpenCode } from './support/fakeOpenCode';

const root = path.join(os.tmpdir(), 'vaw-compaction-recovery');
const prompts = (fake: FakeOpenCode) => fake.requests.filter((q) => q.route.endsWith('/prompt_async'));
const RECOVERY = 'Context compacted mid-turn: task state re-sent / 上下文已压缩：已重新提供任务状态';

test('mid-turn compaction re-sends the capsule and ledger in the same session, once', async () => {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    s.tool('r1', 'read', 'completed', { filePath: 'notes.md' }, { output: 'line one\nline two' });
    s.compacted();
  }, async (s) => {
    s.assistant('msg_a2'); s.text('t2', 'Finished from the recorded state.', 'msg_a2'); s.idle();
  }];
  const r = new EventRecorder(); const c = controller(r);
  const id = c.start('Summarize notes.md', adapter(fake), root);
  await ready(c);
  const sent = prompts(fake);
  assert.equal(sent.length, 2, 'exactly one recovery prompt');
  assert.ok(fake.aborted, 'the synthetic continuation (no system text) is aborted');
  assert.match(sent[1].body.system, /Summarize notes\.md/, 'original task survives');
  assert.match(sent[1].body.system, /notes\.md/);
  assert.match(sent[1].body.parts[0].text, /compacted/);
  assert.equal(r.getTask(id)?.session?.id, fake.sessionId, 'native session continues');
  assert.equal(r.getOperations(id).filter((op) => op.description === RECOVERY).length, 1);
  assert.equal(r.getTask(id)?.turns?.at(-1)?.status, 'Completed');
  await c.endSession(); await c.whenIdle();
});

test('recorded race: the synthetic continuation goes busy and is aborted; its idle does not end the turn', async () => {
  // Order observed with OpenCode 1.19.6 + qwen3.8:27b: summary message, compacted, synthetic busy, abort, idle.
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    s.tool('r1', 'read', 'completed', { filePath: 'notes.md' }, { output: 'x' });
    s.emit({ type: 'message.updated', properties: { sessionID: s.sessionId, info: { id: 'msg_sum', role: 'assistant', summary: true, mode: 'compaction', modelID: 'qwen3:8b', providerID: 'ollama', sessionID: s.sessionId } } });
    s.text('sum-text', '## Objective\n- native summary of the conversation', 'msg_sum');
    s.compacted();
    s.emit({ type: 'session.status', properties: { sessionID: s.sessionId, status: { type: 'busy' } } });
    s.assistant('msg_continue');
  }, async (s) => {
    s.assistant('msg_a2'); s.text('t2', 'Real final answer.', 'msg_a2'); s.idle();
  }];
  const r = new EventRecorder(); const c = controller(r);
  const id = c.start('Summarize notes.md', adapter(fake), root);
  await ready(c);
  assert.equal(prompts(fake).length, 2);
  const turn = r.getTask(id)!.turns!.at(-1)!;
  assert.equal(turn.status, 'Completed');
  const replies = (r.getTask(id)!.messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.text);
  assert.match(replies.at(-1) ?? '', /Real final answer/, 'turn ends after the recovery reply, not at the abort idle');
  assert.ok(!replies.some((text) => /native summary/.test(text)));
  assert.ok(!r.getOperations(id).some((op) => /native summary/.test(op.description + (op.resultSummary ?? ''))), 'compaction summary is not reported as the agent reply');
  await c.endSession(); await c.whenIdle();
});

test('compaction during a pending approval waits: no abort before the decision and the tool result', async () => {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => {
    s.assistant();
    s.tool('cmd', 'bash', 'running', { command: 'node --version' });
    const decided = s.permission('perm1', 'bash', 'cmd', { command: 'node --version' });
    s.compacted();
    await decided;
    s.tool('cmd', 'bash', 'completed', { command: 'node --version' }, { output: 'v20.0.0', metadata: { exit: 0 } });
  }, async (s) => {
    s.assistant('msg_a2'); s.text('t2', 'Node version recorded.', 'msg_a2'); s.idle();
  }];
  const r = new EventRecorder(); const c = controller(r);
  const id = c.start('Report the node version', adapter(fake), root);
  while (!c.getSnapshot().awaitingApprovalFor) await new Promise((res) => setTimeout(res, 5));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(fake.aborted, false, 'pending approval is not dropped by recovery');
  assert.equal(prompts(fake).length, 1);
  c.approve(c.getSnapshot().awaitingApprovalFor!);
  await ready(c);
  const routes = fake.requests.map((q) => q.route);
  assert.ok(routes.indexOf('/permission/perm1/reply') < routes.findIndex((q) => q.endsWith('/abort')), 'decision delivered before abort');
  assert.equal(prompts(fake).length, 2);
  assert.match(prompts(fake)[1].body.system, /node --version/, 'completed command is in the ledger, so it need not be re-run');
  assert.equal(fake.replies.length, 1, 'one approval, no duplicate command request');
  assert.equal(r.getOperations(id).filter((op) => op.description === RECOVERY).length, 1);
  await c.endSession(); await c.whenIdle();
});

test('recovery is bounded per instruction and never runs after the user stops', async () => {
  const fake = new FakeOpenCode();
  const compacting = async (s: FakeOpenCode) => { s.assistant(); s.compacted(); };
  fake.turns = [compacting, compacting, compacting, compacting, async (s) => { s.idle(); }];
  const r = new EventRecorder(); const c = controller(r);
  const id = c.start('Long task', adapter(fake), root);
  const end = Date.now() + 3000;
  while (prompts(fake).length < 4 && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(prompts(fake).length, 4, 'original prompt + 3 recoveries, then native behaviour');
  assert.equal(r.getOperations(id).filter((op) => op.description === RECOVERY).length, 3);
  c.stop(); await c.whenIdle();

  const stopped = new FakeOpenCode();
  stopped.turns = [async (s) => {
    s.assistant();
    s.tool('cmd', 'bash', 'running', { command: 'node --version' });
    void s.permission('perm1', 'bash', 'cmd', { command: 'node --version' });
    s.compacted();
  }];
  const r2 = new EventRecorder(); const c2 = controller(r2);
  c2.start('Report the node version', adapter(stopped), root);
  while (!c2.getSnapshot().awaitingApprovalFor) await new Promise((res) => setTimeout(res, 5));
  c2.stop(); await c2.whenIdle();
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(prompts(stopped).length, 1, 'no recovery prompt after the user stopped');
});

test('recovery is off by default: native compaction behaviour is unchanged', async () => {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => { s.assistant(); s.compacted(); s.assistant('msg_continue'); s.text('t', 'Native continuation.', 'msg_continue'); s.idle(); }];
  const r = new EventRecorder(); const c = controller(r);
  const id = c.start('Long task', new OpenCodeAdapter({ connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 8192, outputLimit: 2048, profile: 'approved-write' } }), root);
  await ready(c);
  assert.equal(prompts(fake).length, 1);
  assert.equal(fake.aborted, false);
  assert.equal(r.getOperations(id).filter((op) => op.description === RECOVERY).length, 0);
  await c.endSession(); await c.whenIdle();
});

function adapter(fake: FakeOpenCode) {
  return new OpenCodeAdapter({ compactionRecovery: true, connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 8192, outputLimit: 2048, profile: 'approved-write' } });
}
function controller(r: EventRecorder) { return new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root }); }
async function ready(c: AgentController) {
  const end = Date.now() + 3000;
  while (!c.getSnapshot().awaitingInput && c.isActive && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
  assert.equal(c.getSnapshot().awaitingInput, true);
}
