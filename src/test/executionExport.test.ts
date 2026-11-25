import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventRecorder, MemoryHistoryStorage } from '../recorder/EventRecorder';

test('execution export persists actual evidence and isolates conversations', () => {
  const store = new MemoryHistoryStorage();
  const r = new EventRecorder(store);
  const a = r.startTask({ description: 'A', source: 'local', adapterName: 'local', simulated: false });
  const b = r.startTask({ description: 'B', source: 'local', adapterName: 'local', simulated: false });
  r.recordExecution(a.taskId, 'tool', { arguments: { path: 'a.txt', password: 'private-value' }, result: 'actual result', error: null });
  r.recordExecution(b.taskId, 'tool', { result: 'other conversation' });
  const result = r.executionExport(a.taskId) as any;
  assert.equal(result.task.executionEvents.length, 1);
  assert.equal(result.task.executionEvents[0].data.result, 'actual result');
  assert.equal(result.task.executionEvents[0].data.arguments.password, '[REDACTED]');
  assert.ok(!JSON.stringify(result).includes('private-value'));
  assert.ok(!JSON.stringify(result).includes('other conversation'));
  assert.equal(result.coverage.droppedEvents, 0);
  assert.match(result.coverage.nativeHistoryBeforeCapture, /Unavailable/);
});
