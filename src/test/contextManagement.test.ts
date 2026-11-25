import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetReviewMessages, contextCapabilities, contextCapsule, contextOccupancy, contextWindow, messageTokens, requestBudget } from '../agents/contextManagement';
import { contextBudget } from '../reviewer/diffBatches';

test('occupancy is derived only from reported values and never invented', () => {
  assert.deepEqual(contextOccupancy(1000, 250), { contextWindow: 1000, usedTokens: 250, remainingTokens: 750, usedPercent: 25, source: 'derived from provider-reported usage' });
  assert.equal(contextOccupancy(undefined, 250), undefined);
  assert.equal(contextOccupancy(1000, undefined), undefined);
  assert.equal(contextOccupancy(1000, 5000)?.remainingTokens, 0, 'clamped, never negative');
});

test('capabilities distinguish derived, unavailable and not-applicable remaining context; compaction stays native', () => {
  assert.match(contextCapabilities('codex').remainingNativeContext, /^derived/);
  assert.match(contextCapabilities('local').remainingNativeContext, /^derived/);
  assert.match(contextCapabilities('claude-code').remainingNativeContext, /^unavailable/);
  assert.match(contextCapabilities('reviewer').remainingNativeContext, /^not applicable/);
  for (const owner of ['codex', 'local', 'claude-code'] as const) assert.match(contextCapabilities(owner).compaction, /native; not replaced/);
});

test('Explain Diff budget and reviewer guard share one formula across window sizes', () => {
  for (const setting of [2048, 4096, 8192, 32768]) for (const thinking of ['off', 'on'] as const) {
    const b = contextBudget({ setting, modelLength: 40960, thinking, maxChars: 1e7 });
    const guard = requestBudget(contextWindow(setting, 40960), undefined, thinking !== 'off');
    assert.equal(b.responseReserve, guard.output);
    assert.equal(b.safety, guard.safety);
    assert.ok(b.system + b.input + guard.output + guard.safety <= b.window, `${setting}/${thinking} fits`);
  }
});

test('oversized reviewer input is split losslessly into budgeted requests', () => {
  const body = Array.from({ length: 400 }, (_, i) => `line ${i} marker_${i}`).join('\n');
  const batches = budgetReviewMessages([{ role: 'system', content: 'Review.' }, { role: 'user', content: body }], 600);
  assert.ok(batches.length > 1);
  assert.ok(batches.every((b) => messageTokens(b) <= 600));
  const sent = batches.map((b) => b.at(-1)!.content.replace(/^\[Source role[^\n]*\n/, '')).join('');
  assert.equal(sent, body, 'every character is sent exactly once');
});

test('state capsule keeps earlier user instructions and does not present approvals as user decisions', () => {
  const capsule = contextCapsule({ original: 'Do R1-R3', current: 'List the decision id.', instructions: ['Decision D-42: add clamp.', 'List the decision id.'], decisions: ['approved bash: node test.js'] }, 1000);
  assert.match(capsule, /Earlier user instruction[^\n]*Decision D-42: add clamp/);
  assert.doesNotMatch(capsule, /Earlier user instruction[^\n]*List the decision id/, 'the current message is not duplicated');
  assert.match(capsule, /Approval outcome \(not a user instruction\): approved bash/);
  assert.doesNotMatch(capsule, /User decision: approved/);
});

test('state capsule keeps the original request and reports omissions instead of dropping silently', () => {
  const capsule = contextCapsule({ original: 'Build X', current: 'continue', progress: Array.from({ length: 50 }, (_, i) => `requirement ${i} `.repeat(10)) }, 300);
  assert.match(capsule, /Original task[\s\S]*Build X/);
  assert.match(capsule, /did not fit this supplement[\s\S]*incomplete/);
});
