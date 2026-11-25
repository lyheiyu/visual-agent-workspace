import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyJsonEdits, validateJsonCandidate } from '../analysis/jsonEditing';

test('structured JSON edits address objects by path and ID without string replacement', () => {
  const before = JSON.stringify({ npcs: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] });
  const result = applyJsonEdits(before, [{ objectId: 2, field: 'persona', value: 'wise' }, { path: '/npcs/0/persona', value: 'brave' }]);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(JSON.parse(result.text!), { npcs: [{ id: 1, name: 'A', persona: 'brave' }, { id: 2, name: 'B', persona: 'wise' }] });
});

test('JSON validation catches syntax, removed data and duplicate IDs', () => {
  const before = JSON.stringify({ npcs: [{ id: 1 }, { id: 2 }] });
  assert.ok(validateJsonCandidate('npcs.json', before, '{').some((x) => x.includes('New JSON is invalid')));
  assert.ok(validateJsonCandidate('npcs.json', before, JSON.stringify({ npcs: [{ id: 1 }, { id: 1 }] })).some((x) => x.includes('duplicate')));
  assert.ok(validateJsonCandidate('npcs.json', before, JSON.stringify({ npcs: [{ id: 1 }] })).some((x) => x.includes('lost')));
});
