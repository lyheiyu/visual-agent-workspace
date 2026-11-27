import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';

// The benchmark harness is plain JS outside src; load it at runtime from the compiled test location.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolvePlan, runCount, contextMismatch } = require(path.join(__dirname, '..', '..', 'bench', 'eval', 'plan.js'));

const config = { models: ['a', 'b', 'c'], repeats: 3, pilot: { tasks: ['t1', 't3'] } };
const allTaskIds = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'];
const pilotManifest = { kind: 'pilot', models: ['a', 'b', 'c'], taskIds: ['t1', 't3'], repeats: 1 };

test('no scope flag never defaults to the full evaluation', () => {
  assert.throws(() => resolvePlan({ flags: [], values: {}, config, allTaskIds }), /exactly one of --smoke, --pilot or --full/);
});

test('conflicting scope flags are refused', () => {
  assert.throws(() => resolvePlan({ flags: ['pilot', 'full'], values: {}, config, allTaskIds }), /exactly one/);
});

test('pilot plan is 12 runs and full plan 180 runs', () => {
  const pilot = resolvePlan({ flags: ['pilot'], values: {}, config, allTaskIds });
  assert.deepEqual(pilot, { kind: 'pilot', models: ['a', 'b', 'c'], taskIds: ['t1', 't3'], repeats: 1 });
  assert.equal(runCount(pilot), 12);
  const full = resolvePlan({ flags: ['full'], values: {}, config, allTaskIds });
  assert.equal(full.kind, 'eval');
  assert.equal(runCount(full), 180);
});

test('resume without flags keeps the stored pilot scope (regression: resume expanded a pilot to 180 runs)', () => {
  const plan = resolvePlan({ flags: [], values: {}, config, allTaskIds, prior: pilotManifest });
  assert.deepEqual(plan, { kind: 'pilot', models: ['a', 'b', 'c'], taskIds: ['t1', 't3'], repeats: 1 });
  assert.equal(runCount(plan), 12);
});

test('resume refuses any scope option, including widening ones', () => {
  for (const input of [
    { flags: ['full'], values: {} },
    { flags: ['pilot'], values: {} },
    { flags: [], values: { tasks: 't1,t2' } },
    { flags: [], values: { repeats: '3' } },
    { flags: [], values: { models: 'a' } },
  ]) assert.throws(() => resolvePlan({ ...input, config, allTaskIds, prior: pilotManifest }), /Cannot resume with scope options/);
});

test('resume without a manifest or with an incomplete one is refused', () => {
  assert.throws(() => resolvePlan({ flags: [], values: {}, config, allTaskIds, prior: null }), /no config.json/);
  assert.throws(() => resolvePlan({ flags: [], values: {}, config, allTaskIds, prior: { kind: 'pilot', models: ['a'] } }), /lacks "taskIds"/);
});

test('unknown tasks and invalid repeats are refused', () => {
  assert.throws(() => resolvePlan({ flags: ['pilot'], values: { tasks: 'nope' }, config, allTaskIds }), /Unknown task/);
  assert.throws(() => resolvePlan({ flags: ['pilot'], values: { repeats: '0' }, config, allTaskIds }), /positive integer/);
});

test('context mismatch is detected per model', () => {
  assert.equal(contextMismatch([{ name: 'a', contextLength: 32768 }], 'a', 32768), undefined);
  assert.match(contextMismatch([{ name: 'a', contextLength: 40960 }], 'a', 32768), /40960, expected 32768/);
  assert.match(contextMismatch([], 'a', 32768), /not loaded/);
});
