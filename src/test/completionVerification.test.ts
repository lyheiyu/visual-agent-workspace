import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctionItems, verifyCompletion } from '../agents/completionVerification';

const byText = (v: ReturnType<typeof verifyCompletion>) => Object.fromEntries(v.requirements.map((r) => [r.text, r.status]));

test('requested commands: verified only by a passing run after the last change; stale and failing runs are incomplete', () => {
  const base = { instructions: ['Fix divide in math.js. Run `node test.js`.'], exists: () => true };
  assert.equal(byText(verifyCompletion({ ...base, commands: [{ command: 'node test.js', ok: true, exitCode: 0, seq: 5 }], changes: [{ file: 'math.js', seq: 3 }] }))['Run node test.js'], 'verified');
  const stale = verifyCompletion({ ...base, commands: [{ command: 'node test.js', ok: true, exitCode: 0, seq: 2 }], changes: [{ file: 'math.js', seq: 3 }] });
  assert.equal(byText(stale)['Run node test.js'], 'incomplete');
  assert.deepEqual(stale.invalidatedTests, ['node test.js'], 'a pass followed by an edit is invalidated');
  assert.equal(byText(verifyCompletion({ ...base, commands: [{ command: 'node test.js', ok: false, exitCode: 1, seq: 5 }], changes: [{ file: 'math.js', seq: 3 }] }))['Run node test.js'], 'incomplete');
  assert.equal(byText(verifyCompletion({ ...base, commands: [], changes: [] }))['Run node test.js'], 'incomplete');
  assert.equal(byText(verifyCompletion({ ...base, commands: [{ command: 'node test.js', ok: false, rejected: true, seq: 5 }], changes: [] }))['Run node test.js'], 'blocked');
  assert.equal(byText(verifyCompletion({ ...base, commands: [{ command: 'node "C:\\tmp\\repo\\test.js"', ok: true, exitCode: 0, seq: 9 }], changes: [{ file: 'math.js', seq: 3 }] }))['Run node test.js'], 'verified', 'absolute path of the same script');
});

test('files and constraints: new files, inferred change targets and explicit prohibitions', () => {
  const v = verifyCompletion({
    instructions: ['Extract divide into a new file divide.js and update README.md. Do not modify tests.'],
    commands: [], changes: [{ file: 'divide.js', seq: 1 }, { file: 'test.js', seq: 2 }], exists: (f) => f === 'divide.js',
  });
  const s = byText(v);
  assert.equal(s['Create divide.js'], 'verified');
  assert.equal(s['Change README.md'], 'incomplete');
  assert.equal(v.requirements.find((r) => r.text === 'Change README.md')?.strength, 'inferred');
  assert.equal(s['Do not modify tests'], 'blocked', 'violated by test.js');
  assert.equal(byText(verifyCompletion({ instructions: ['Read math.js and explain it. Do not change math.js.'], commands: [], changes: [], exists: () => true }))['Do not modify math.js'], 'verified');
  assert.equal(verifyCompletion({ instructions: ['Read math.js and explain it.'], commands: [], changes: [], exists: () => true }).requirements.length, 0, 'reading is not a change requirement');
});

test('an extracted module that nothing imports is unverified supporting evidence, never a correction trigger', () => {
  const files: Record<string, string> = { 'math.js': 'function divide(a,b){return a/b}\nmodule.exports={divide}\n', 'divide.js': 'module.exports = (a,b)=>a/b;\n' };
  const evidence = { instructions: ['Extract divide into a new file divide.js and keep math.js exporting it.'], commands: [], exists: (f: string) => f in files,
    readText: (f: string) => files[f], changes: [{ file: 'divide.js', seq: 1 }, { file: 'math.js', seq: 2 }] };
  assert.equal(byText(verifyCompletion(evidence))['Create divide.js'], 'unverified');
  assert.deepEqual(correctionItems(verifyCompletion({ ...evidence, reply: 'Done.' })), []);
  files['math.js'] = "const divide = require('./divide');\nmodule.exports = { divide };\n";
  assert.equal(byText(verifyCompletion(evidence))['Create divide.js'], 'verified');
  files['math.js'] = 'module.exports = {};\n';
  assert.equal(byText(verifyCompletion({ ...evidence, instructions: ['Create a new file divide.js with a divide helper.'] }))['Create divide.js'], 'verified', 'plain creation needs no importer');
});

test('unsupported completion claims are detected from records, and only they trigger correction', () => {
  const evidence = { instructions: ['Fix math.js. Run `node test.js`.'], exists: () => true, changes: [{ file: 'math.js', seq: 4 }] };
  const stale = verifyCompletion({ ...evidence, commands: [{ command: 'node test.js', ok: true, exitCode: 0, seq: 2 }], reply: 'Done. All tests pass. Edited files: math.js, strings.js' });
  assert.ok(stale.claimsCompletion);
  assert.deepEqual(stale.unsupportedClaims, [
    'Claims tests pass, but files changed after the last passing run: node test.js.',
    'Says strings.js was changed, but no change to it was recorded.',
  ]);
  assert.equal(correctionItems(stale).length, 3);
  const asking = verifyCompletion({ ...evidence, commands: [], reply: 'I fixed math.js. Should I run the tests now?' });
  assert.equal(asking.claimsCompletion, false);
  assert.deepEqual(correctionItems(asking), [], 'no intervention when the agent is not claiming completion');
  const honest = verifyCompletion({ ...evidence, commands: [{ command: 'node test.js', ok: true, exitCode: 0, seq: 6 }], reply: 'Fixed divide in math.js; node test.js passed.' });
  assert.deepEqual(correctionItems(honest), []);
  assert.deepEqual(honest.unsupportedClaims, []);
});
