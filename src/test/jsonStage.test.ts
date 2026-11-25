import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeJsonEdit, guardStagedTools } from '../agents/opencode/jsonTool';

test('real tool stages sequential edits, exposes candidate, and preserves external changes during approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-stage-test-'));
  const file = path.join(root, 'x.json');
  const original = '[{"id":"a","name":"old"}]';
  fs.writeFileSync(file, original);
  let approvals = 0;
  const context = { experimentalStaging: true, directory: root, sessionID: root, abort: new AbortController().signal, ask: async () => { approvals++; fs.writeFileSync(file, '[]'); } };
  try {
    await executeJsonEdit({ filePath: file, action: 'stage', edits: [{ objectId: 'a', field: 'name', value: 'new' }] }, context);
    await executeJsonEdit({ filePath: file, action: 'stage', edits: [{ path: '/0/persona', value: 'brave' }] }, context);
    assert.throws(() => guardStagedTools({ sessionID: root, tool: 'read' }), /stale reads/);
    assert.throws(() => guardStagedTools({ sessionID: root, tool: 'write' }), /stale reads/);
    assert.doesNotThrow(() => guardStagedTools({ sessionID: root, tool: 'read' }, { args: { filePath: path.join(root, 'unrelated.txt') } }));
    assert.doesNotThrow(() => guardStagedTools({ sessionID: root, tool: 'edit' }, { args: { filePath: 'unrelated.txt' } }));
    assert.throws(() => guardStagedTools({ sessionID: root, tool: 'read' }, { args: { filePath: file } }), /stale reads/);
    await assert.rejects(executeJsonEdit({ filePath: undefined as any, action: 'read' }, context), /requires filePath/);
    await assert.rejects(executeJsonEdit({ filePath: file, edits: [{ path: '/0/name', value: 'lost' }] }, context), /Staged candidate exists/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(JSON.parse(await executeJsonEdit({ filePath: file, action: 'read' }, context)), [{ id: 'a', name: 'new', persona: 'brave' }]);
    await assert.rejects(executeJsonEdit({ filePath: file, action: 'apply' }, context), /File changed/);
    assert.equal(approvals, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), '[]');
    await executeJsonEdit({ filePath: file, action: 'discard' }, context);
    assert.doesNotThrow(() => guardStagedTools({ sessionID: root, tool: 'read' }));
  } finally { fs.unlinkSync(file); fs.rmdirSync(root); }
});
