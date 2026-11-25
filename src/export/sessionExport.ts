import type { EventRecorder } from '../recorder/EventRecorder';

type Record = ReturnType<EventRecorder['executionExport']>;

/** Formats existing evidence only. No file reads, agent requests or inference. */
export function formatSessionExport(record: Record, format: 'json' | 'markdown'): string {
  if (format === 'json') return JSON.stringify(record, null, 2) + '\n';
  const events = record.task.executionEvents ?? [];
  const block = (data: unknown): string => {
    const text = JSON.stringify(data, null, 2) ?? 'Unavailable';
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${fence}json\n${text}\n${fence}`;
  };
  const task = record.task;
  const calls = new Set<string>();
  let retries = 0;
  const usage: unknown[] = [];
  const approvals: unknown[] = [];
  for (const event of events) {
    const data = event.data as any;
    if (data?.part?.type === 'tool' && typeof data.part.callID === 'string') calls.add(data.part.callID);
    if (event.kind === 'session.status' && data?.status?.type === 'retry') retries++;
    if (event.kind === 'usage') usage.push(data);
    if (event.kind === 'permission.reply.confirmed') approvals.push(data);
  }
  const lines = ['# Session execution record', '',
    `Conversation: ${task.taskId}`, `Native session: ${task.session?.id ?? 'Unavailable'}`,
    `Provider: ${task.session?.provider ?? task.source}`, `Status: ${task.status}`,
    `Started: ${task.startedAt}`, `Finished: ${task.finishedAt ?? 'Unavailable — session still open'}`,
    `Elapsed milliseconds: ${record.coverage.elapsedMs ?? 'Unavailable — session still open'}`, '',
    '## Execution overview', '',
    `Distinct observed tool call IDs: ${calls.size || 'Unavailable'}`,
    `Native retry events observed: ${events.length ? retries : 'Unavailable'} (internal retries may not be reported)`,
    `Runtime events captured: ${events.length}`, '',
    '### Confirmed permission decisions', '', approvals.length ? block(approvals) : 'Unavailable: none captured.', '',
    '### Provider-reported token usage', '', usage.length ? block(usage) : 'Unavailable: provider usage was not captured.', '',
    '## Coverage and limits', '', block({ ...record.coverage, limits: record.limits }), '',
    '## Task, conversation and progress', '', block({ ...task, executionEvents: undefined }), '',
    '## Recorded operations and approval history', '', block(record.operations), '',
    '## Available changes', '', block(record.changes), '',
    '## Observed runtime events', '',
    'The payloads below are recorded observations. Repeated updates are not additional tool calls. Missing events and older native history are not reconstructed.', ''];
  if (!events.length) lines.push('Unavailable: no raw runtime events were captured for this conversation.');
  for (const event of events) {
    lines.push(`### ${event.timestamp} — ${event.kind.replace(/[\r\n]/g, ' ')}`, '', block({ nativeSessionId: event.nativeSessionId ?? 'Unavailable', provider: event.provider ?? 'Unavailable', data: event.data }), '');
  }
  return lines.join('\n') + '\n';
}
