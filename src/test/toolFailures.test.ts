import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claimedChangedFiles, classifyFailure, currentExcerpt, editStateCheck, failureExcerpt, requestedNewFiles, requiredCommands, RetryTracker, skippedWork } from '../agents/toolFailures';

test('real recorded tool errors are classified with actionable advice', () => {
  const cases: Array<[string, string, number?]> = [
    ['ripgrep execution failed', 'tool-unavailable'],
    ['The todowrite tool was called with invalid arguments: SchemaError(Missing key at ["todos"][0]["priority"]). Please rewrite the input so it satisfies the expected schema.', 'invalid-arguments'],
    ['No changes to apply: oldString and newString are identical.', 'no-op'],
    ['Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.', 'stale-match'],
    ['The user has specified a rule which prevents you from using this specific tool call. [{"permission":"external_directory"}]', 'outside-workspace'],
    ['File not found: C:\\tmp\\repo\\src\\test.js', 'not-found'],
    ['Exit code 1.', 'command-failed', 1],
    ['something odd', 'unknown'],
  ];
  for (const [text, category, exit] of cases) assert.equal(classifyFailure(text, exit).category, category, text);
  assert.match(classifyFailure(cases[1][0]).advice, /"priority"/, 'names the missing field');
  assert.equal(classifyFailure('ripgrep execution failed').retry, 'no');
});

test('command output excerpt prefers error lines and stays short', () => {
  const out = 'line a\nline b\nAssertionError [ERR_ASSERTION]: Missing expected exception (division by zero).\n    at test.js:6\nnode v22';
  assert.match(failureExcerpt(out), /^AssertionError.*division by zero/);
  assert.equal(failureExcerpt(''), '');
  assert.ok(failureExcerpt('x'.repeat(1000)).length <= 300);
});

test('loops are repeated failures without a state change; retries after a re-read or edit are meaningful', () => {
  const t = new RetryTracker();
  assert.deepEqual(t.fail('edit', 'stale-match', 'a.js'), { attempt: 1, loop: false, meaningfulRetry: false });
  t.touch('a.js', false); // re-read
  assert.deepEqual(t.fail('edit', 'stale-match', 'a.js'), { attempt: 1, loop: false, meaningfulRetry: true });
  assert.equal(t.fail('edit', 'stale-match', 'a.js').attempt, 2);
  assert.equal(t.fail('edit', 'stale-match', 'a.js').loop, true, 'third identical-state failure is a loop even with varied arguments');
  t.touch('other.js', false);
  assert.equal(t.fail('edit', 'stale-match', 'a.js').attempt, 4, 'reading an unrelated file is not a state change for a.js');

  const tool = new RetryTracker();
  tool.fail('grep', 'tool-unavailable', 'src');
  assert.equal(tool.fail('grep', 'tool-unavailable', 'lib').loop, true, 'an unavailable tool loops regardless of target');

  const cmd = new RetryTracker();
  cmd.fail('bash', 'command-failed');
  assert.equal(cmd.fail('bash', 'command-failed').attempt, 2, 'rerunning without changes');
  cmd.touch('math.js', true);
  assert.equal(cmd.fail('bash', 'command-failed').meaningfulRetry, true, 'rerun after an edit is meaningful');
  cmd.succeed('bash');
  assert.equal(cmd.fail('bash', 'command-failed').attempt, 1);
});

test('failed-edit advice is based on the current file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-tf-'));
  const file = path.join(dir, 'm.js');
  fs.writeFileSync(file, 'function divide(a, b) {\n  if (b === 0) throw new Error("division by zero");\n  return a / b;\n}\n');
  try {
    assert.match(editStateCheck(file, 'return a / b;', '  if (b === 0) throw new Error("division by zero");')!, /already in the file/);
    assert.match(editStateCheck(file, 'function divide(a,  b) {')!, /whitespace/);
    assert.match(editStateCheck(file, 'function divide(a, b) {\n  return a * b;')!, /line 1/);
    assert.match(editStateCheck(file, 'nothing like this')!, /not in the file[\s\S]*Actual current text[\s\S]*   1\| function divide\(a, b\) \{/);
    const big = Array.from({ length: 300 }, (_, i) => `const filler${i} = ${i};`).join('\n') + '\nfunction capitalize(s) {\n  return s[0].toUpperCase();\n}\n';
    const excerpt = currentExcerpt(big, 'function capitalize(str) {\n  return str.toUpperCase();');
    assert.match(excerpt, /301\| function capitalize\(s\) \{/, 'closest real region, with line numbers');
    assert.ok(excerpt.length <= 1500 + 10);
    assert.match(editStateCheck(path.join(dir, 'missing.js'), 'x')!, /does not exist/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('skipped prerequisites and unsupported change claims come from recorded evidence', () => {
  assert.deepEqual(requiredCommands('Fix it. Then run `node test.js` once. Run npm test afterwards.'), ['node test.js', 'npm test afterwards']);
  assert.deepEqual(requiredCommands('Do not run `rm -rf x`'), []);
  assert.deepEqual(requestedNewFiles('Extract divide into a new divide.js module and create `docs/notes.md`.'), ['docs/notes.md']);
  assert.deepEqual(requestedNewFiles('Create a new file divide.js'), ['divide.js']);
  assert.deepEqual(claimedChangedFiles('Edited files: math.js, strings.js, CHANGELOG.md\nR3: created CHANGELOG.md (per docs/spec.md)\nI did not modify README.md'), ['math.js', 'strings.js', 'CHANGELOG.md']);

  const gaps = skippedWork({
    instructions: ['Fix math.js and run `node test.js`. Create a new file notes.md.'],
    commands: [{ command: 'node test.js', ok: true, seq: 2 }],
    lastChangeSeq: 5,
    changedFiles: new Set(['math.js']),
    exists: (f) => f === 'math.js',
    reply: 'Edited files: math.js, strings.js',
  });
  assert.deepEqual(gaps, [
    'Requested command was not re-run after the last file change: node test.js',
    'Requested file does not exist: notes.md',
    'The reply says strings.js was changed, but no change to it was recorded.',
  ]);
  assert.deepEqual(skippedWork({ instructions: ['run `node test.js`'], commands: [{ command: 'node  test.js', ok: true, seq: 9 }], lastChangeSeq: 5, changedFiles: new Set(), exists: () => true }), []);
});
