import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decideRead, estimateReadResult, READ_LIMITS } from '../agents/readGuard';
import { buildOpenCodeConfig } from '../agents/opencode/OpenCodeServer';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { FakeOpenCode } from './support/fakeOpenCode';

/** Same generator as scripts/validate-compaction-recovery-real.js (real qwen3.8:27b measurements below). */
function regionFile(functions: number): string {
  const lines = ['// Region A adjustment tables (generated). Each step keeps the legacy rounding rules.', ''];
  for (let i = 1; i <= functions; i++) {
    lines.push(`/** Computes adjustment step ${i} for region A; preserves two-decimal legacy rounding. */`);
    lines.push(`function regionAStep${i}(value) { const scaled = value * ${(1 + i / 100).toFixed(2)}; return Math.round(scaled * 100) / 100; }`);
  }
  lines.push('', `module.exports = { ${Array.from({ length: functions }, (_, i) => `regionAStep${i + 1}`).join(', ')} };`, '');
  return lines.join('\n');
}

test('read estimate is conservative against real provider-reported growth, within 1.6x', () => {
  // Real runs (docs/validation/step3-compaction-recovery): one read of a 180-function file added ~13.3K
  // provider tokens; a 40-function file ~3.0K.
  for (const [functions, real] of [[180, 13300], [40, 3025]] as const) {
    const e = estimateReadResult(regionFile(functions));
    assert.ok(e.tokens >= real, `${functions}: estimate ${e.tokens} >= real ${real}`);
    assert.ok(e.tokens <= real * 1.6, `${functions}: estimate ${e.tokens} not wildly above ${real}`);
  }
});

test('read estimate follows the runtime limits: line range, long-line cut, 50 KB cap', () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
  const ranged = estimateReadResult(text, 101, 50);
  assert.deepEqual([ranged.startLine, ranged.endLine, ranged.totalLines], [101, 150, 5000]);
  assert.equal(estimateReadResult(text).endLine, READ_LIMITS.lines);
  const wide = estimateReadResult('x'.repeat(100000));
  assert.ok(wide.tokens < 1000, 'a single long line is cut to 2000 characters');
  const big = estimateReadResult(Array.from({ length: 1500 }, () => 'y'.repeat(200)).join('\n'));
  assert.ok(big.endLine < 1500 && big.tokens < READ_LIMITS.bytes / 2, 'byte cap stops the estimate');
});

const base = { file: 'a.js', fingerprint: 'f1', contextLimit: 32768, outputLimit: 4096, prior: [], epoch: 0, pendingTokens: 0, redundantRejectedBefore: false };

test('overflow: rejected only when the next request would pass the window; suggests a range that fits', () => {
  const estimate = estimateReadResult(regionFile(180));
  assert.deepEqual(decideRead({ ...base, estimate, contextTokens: 6800 }), { allow: true });
  const d = decideRead({ ...base, estimate, contextTokens: 20300 });
  assert.equal(d.allow, false);
  assert.ok(!d.allow && d.kind === 'overflow');
  const fit = Number(/limit (\d+)/.exec(!d.allow ? d.message : '')?.[1]);
  assert.ok(fit >= 20 && 20300 + estimate.tokensPerLine * fit <= 32768 - 2048, 'suggested range fits under the ceiling');
  assert.equal(decideRead({ ...base, estimate, contextTokens: undefined }).allow, true, 'unknown size (after compaction): not guessed');
  // Parallel reads in one step add up.
  const small = estimateReadResult(regionFile(40));
  assert.equal(decideRead({ ...base, estimate: small, contextTokens: 20000, pendingTokens: 3 * small.tokens }).allow, false);
  // No deadlock below OpenCode's own compaction threshold (context - output): a read that reaches it is allowed.
  assert.equal(decideRead({ ...base, estimate: small, contextTokens: 32768 - 4096 - small.tokens + 10 }).allow, true);
});

test('redundant: identical unchanged read still in context is declined once, then allowed', () => {
  const estimate = estimateReadResult(regionFile(40));
  const prior = [{ startLine: 1, endLine: estimate.endLine, fingerprint: 'f1', epoch: 0 }];
  const first = decideRead({ ...base, estimate, contextTokens: 9000, prior });
  assert.ok(!first.allow && first.kind === 'redundant');
  assert.equal(decideRead({ ...base, estimate, contextTokens: 9000, prior, redundantRejectedBefore: true }).allow, true, 'insisting is allowed');
  assert.equal(decideRead({ ...base, estimate, contextTokens: 9000, prior, fingerprint: 'f2' }).allow, true, 'file changed');
  assert.equal(decideRead({ ...base, estimate, contextTokens: 9000, prior, epoch: 1 }).allow, true, 'compacted since: content no longer verbatim');
  assert.equal(decideRead({ ...base, estimate: estimateReadResult(regionFile(40), 1, 10), contextTokens: 9000, prior: [{ ...prior[0], startLine: 5 }] }).allow, true, 'range not covered');
});

test('config: reads ask (answered by the adapter), secrets stay denied, edit/bash unchanged', () => {
  const c = buildOpenCodeConfig({ ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'm', contextLimit: 32768, outputLimit: 4096, profile: 'approved-write' }) as any;
  assert.equal(c.permission.read['*'], 'ask');
  assert.equal(c.permission.read['.env'], 'deny');
  assert.equal(c.permission.edit['*'], 'ask');
  assert.equal(c.permission.bash, 'ask');
  const ro = buildOpenCodeConfig({ ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'm', contextLimit: 32768, outputLimit: 4096, profile: 'read-only' }) as any;
  assert.equal(ro.permission.edit, 'deny');
  assert.equal(ro.permission.bash, 'deny');
});

test('recorded order (qwen3.8:27b): a step reports usage after its own reads ran, so those reads stay counted', async () => {
  // Real run: step 1 read a ~13K-token file, then reported 6.9K usage; step 2 read a second one. The next
  // request was ~33K and Ollama failed ("no user query found in messages"). The second read must be declined.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-read-guard-'));
  fs.writeFileSync(path.join(root, 'a.js'), regionFile(180));
  fs.writeFileSync(path.join(root, 'b.js'), regionFile(180));
  const fake = new FakeOpenCode();
  const completed = (s: FakeOpenCode, id: string, input: number) => s.emit({ type: 'message.updated', properties: { sessionID: s.sessionId, info: { id, role: 'assistant', modelID: 'qwen3:8b', providerID: 'ollama', sessionID: s.sessionId, time: { created: Date.now(), completed: Date.now() }, tokens: { input, output: 70, cache: { read: 0, write: 0 } } } } });
  fake.turns = [async (s) => {
    s.assistant('step1');
    s.tool('r1', 'read', 'running', { filePath: path.join(root, 'a.js') });
    await s.permission('p1', 'read', 'r1', {}, ['a.js'], 'step1');
    s.tool('r1', 'read', 'completed', { filePath: path.join(root, 'a.js') }, { output: 'x' });
    completed(s, 'step1', 6814);
    s.assistant('step2');
    s.tool('r2', 'read', 'running', { filePath: path.join(root, 'b.js') });
    await s.permission('p2', 'read', 'r2', {}, ['b.js'], 'step2');
    s.tool('r2', 'read', 'error', { filePath: path.join(root, 'b.js') }, { error: 'rejected' });
    completed(s, 'step2', 19948);
    s.text('t', 'ok', 'step2'); s.idle();
  }];
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  c.start('Follow the chain', new OpenCodeAdapter({ connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 32768, outputLimit: 4096, profile: 'approved-write' } }), root);
  const end = Date.now() + 3000;
  while (!c.getSnapshot().awaitingInput && c.isActive && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(fake.replies.map((x) => x.reply), ['once', 'reject']);
  assert.match(fake.replies[1].message ?? '', /would overflow/);
  await c.endSession(); await c.whenIdle();
  fs.rmSync(root, { recursive: true, force: true });
});

for (const profile of ['approved-write', 'read-only'] as const) test(`adapter (${profile}): reads answered without the user; an overflowing read is declined, task not blocked`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-read-guard-'));
  fs.writeFileSync(path.join(root, 'small.js'), regionFile(40));
  fs.writeFileSync(path.join(root, 'big.js'), regionFile(180));
  const fake = new FakeOpenCode();
  let bigReply = '';
  fake.turns = [async (s) => {
    s.assistant();
    s.tool('r1', 'read', 'running', { filePath: path.join(root, 'small.js') });
    assert.equal(await s.permission('p1', 'read', 'r1', {}, ['small.js']), 'once');
    s.tool('r1', 'read', 'completed', { filePath: path.join(root, 'small.js') }, { output: 'x' });
    s.emit({ type: 'message.updated', properties: { sessionID: s.sessionId, info: { id: 'msg_a1', role: 'assistant', modelID: 'qwen3:8b', providerID: 'ollama', sessionID: s.sessionId, time: { created: Date.now(), completed: Date.now() }, tokens: { input: 21000, output: 100, cache: { read: 0, write: 0 } } } } });
    s.tool('r2', 'read', 'running', { filePath: path.join(root, 'big.js') });
    bigReply = await s.permission('p2', 'read', 'r2', {}, ['big.js']);
    s.tool('r2', 'read', 'error', { filePath: path.join(root, 'big.js') }, { error: 'The user rejected permission to use this specific tool call.' });
    s.tool('r3', 'read', 'running', { filePath: path.join(root, 'small.js') });
    await s.permission('p3', 'read', 'r3', {}, ['small.js']);
    s.tool('r3', 'read', 'error', { filePath: path.join(root, 'small.js') }, { error: 'rejected' });
    s.text('t', 'Done with what fits.'); s.idle();
  }];
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const sawApproval: string[] = [];
  const id = c.start('Inspect the files', new OpenCodeAdapter({ connector: async () => fake, launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 32768, outputLimit: 4096, profile } }), root);
  const end = Date.now() + 3000;
  while (!c.getSnapshot().awaitingInput && c.isActive && Date.now() < end) {
    if (c.getSnapshot().awaitingApprovalFor) sawApproval.push(c.getSnapshot().awaitingApprovalFor!);
    await new Promise((res) => setTimeout(res, 5));
  }
  assert.deepEqual(sawApproval, [], 'the user is never asked about reads');
  assert.equal(bigReply, 'reject');
  const replies = fake.replies.map((x) => x.reply);
  assert.deepEqual(replies, ['once', 'reject', 'reject']);
  assert.match(fake.replies[1].message ?? '', /overflow the 32768-token context window.*limit \d+/s);
  assert.match(fake.replies[2].message ?? '', /already read/);
  const guard = (r.getTask(id)!.executionEvents ?? []).filter((e) => e.kind === 'read.guard').map((e) => (e.data as any).decision);
  assert.deepEqual(guard, ['allow', 'overflow', 'redundant']);
  assert.notEqual(r.getTask(id)?.progress?.state, 'blocked', 'guidance is not a task block');
  await c.endSession(); await c.whenIdle();
  fs.rmSync(root, { recursive: true, force: true });
});
