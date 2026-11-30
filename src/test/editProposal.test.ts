import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as os from 'node:os';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { mapToolCall } from '../agents/toolMapping';
import { textOccurs } from '../agents/toolFailures';
import { applyAgentDiff, applyUnifiedDiff, createUnifiedDiff, parseHunks } from '../review/unifiedDiff';
import { FakeOpenCode } from './support/fakeOpenCode';

const root = path.join(os.tmpdir(), 'vaw-edit-proposal');
const file = path.join(root, 'src', 'cart.js');

/** OpenCode 1.19.6 `trimDiff` (copied from the runtime): removes the common indentation from every diff line. */
function openCodeTrimDiff(diff: string): string {
  const lines = diff.split('\n');
  const content = lines.filter((l) => (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ')) && !l.startsWith('---') && !l.startsWith('+++'));
  if (!content.length) return diff;
  let min = Infinity;
  for (const l of content) { const t = l.slice(1); if (t.trim().length > 0) min = Math.min(min, /^(\s*)/.exec(t)![1].length); }
  if (min === Infinity || min === 0) return diff;
  return lines.map((l) => ((l.startsWith('+') || l.startsWith('-') || l.startsWith(' ')) && !l.startsWith('---') && !l.startsWith('+++') ? l[0] + l.slice(1).slice(min) : l)).join('\n');
}
/** The permission metadata OpenCode sends: header + trimmed hunks of the real change. */
function permissionDiff(before: string, after: string): string {
  return openCodeTrimDiff(`Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n` + createUnifiedDiff(before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'))!);
}

const BEFORE = [
  'class Cart {',
  '  total(items) {',
  '    let sum = 0;',
  '    for (const item of items) {',
  '      sum += item.price;',
  '    }',
  '    return sum;',
  '  }',
  '}',
  '',
].join('\n');
const AFTER = BEFORE.replace('      sum += item.price;\n', '      sum += item.price * item.qty;\n\n      if (item.discount) sum -= item.discount;\n');

// ------------------------------------------------------------------ diff reconstruction (pure)

test('root cause: OpenCode\'s display-trimmed permission diff is not a patch of the file', () => {
  const trimmed = permissionDiff(BEFORE, AFTER);
  assert.ok(!/^ {4}let sum/m.test(trimmed), 'indentation was removed from the diff lines');
  assert.equal(applyUnifiedDiff(BEFORE, trimmed), undefined, 'the old preview path could not apply it and fell back to the raw patch');
});

test('applyAgentDiff reconstructs the exact result from a trimmed diff (spaces, tabs, CRLF, several hunks)', () => {
  assert.equal(applyAgentDiff(BEFORE, permissionDiff(BEFORE, AFTER))?.text, AFTER);
  const tabs = BEFORE.replace(/^( {2})+/gm, (m) => '\t'.repeat(m.length / 2));
  const tabsAfter = tabs.replace('\t\t\tsum += item.price;\n', '\t\t\tsum += item.price * 2;\n');
  assert.equal(applyAgentDiff(tabs, permissionDiff(tabs, tabsAfter))?.text, tabsAfter);
  const crlf = BEFORE.replace(/\n/g, '\r\n');
  assert.equal(applyAgentDiff(crlf, permissionDiff(crlf, AFTER))?.text, AFTER.replace(/\n/g, '\r\n'), 'line endings preserved');
  const long = Array.from({ length: 30 }, (_, i) => `    line${i}();`).join('\n') + '\n';
  const longAfter = long.replace('    line2();', '    line2(true);').replace('    line25();', '    line25(true);');
  assert.equal(applyAgentDiff(long, permissionDiff(long, longAfter))?.text, longAfter);
});

test('applyAgentDiff applies untrimmed diffs exactly and refuses diffs that do not match the file', () => {
  const exact = createUnifiedDiff(BEFORE, AFTER)!;
  assert.deepEqual(applyAgentDiff(BEFORE, exact), { text: AFTER });
  assert.equal(applyAgentDiff(BEFORE.replace('let sum = 0', 'let sum = 1'), permissionDiff(BEFORE, AFTER)), undefined, 'stale file: no guessed result');
});

test('diff lines whose content starts with "--" or "++" are content, not headers', () => {
  const md = '# Title\n---\ntext\n';
  const diff = createUnifiedDiff(md, '# Title\ntext\n')!;
  assert.match(diff, /^----$/m);
  assert.equal(parseHunks(diff)[0].lines.filter((l) => l[0] === '-').length, 1);
  assert.equal(applyUnifiedDiff(md, diff), '# Title\ntext\n');
  const inc = 'let i = 0;\n';
  assert.equal(applyUnifiedDiff(inc, createUnifiedDiff(inc, 'let i = 0;\n++i;\n')!), 'let i = 0;\n++i;\n');
});

test('textOccurs tolerates line endings, whitespace and literal escapes, not different text', () => {
  assert.ok(textOccurs(BEFORE.replace(/\n/g, '\r\n'), '    let sum = 0;\n    for (const item of items) {'));
  assert.ok(textOccurs(BEFORE, 'let sum = 0;\nfor (const item of items) {'), 'indentation differs');
  assert.ok(textOccurs(BEFORE, 'let sum = 0;\\n    for (const item of items) {'), 'literal \\n');
  assert.ok(!textOccurs(BEFORE, 'let sum = 0;\n    for (const product of products) {'), 'different middle line');
});

test('proposal mapping on a CRLF file rebuilds the diff instead of reporting the text as missing', () => {
  const crlf = BEFORE.replace(/\n/g, '\r\n');
  const op = mapToolCall({ tool: 'edit', input: { filePath: file, oldString: '      sum += item.price;\n    }', newString: '      sum += item.price * 2;\n    }' }, workspaceRoot: root, readText: () => crlf });
  assert.ok(op.changes?.length, 'diff available');
  assert.equal(applyUnifiedDiff(crlf, op.changes![0].unifiedDiff!), crlf.replace('item.price;', 'item.price * 2;'));
  assert.doesNotMatch(op.rationale ?? '', /not in the current file/);
});

// ------------------------------------------------------------------ approval flow (fake OpenCode, no model)

function run(before: string, script: (s: FakeOpenCode) => Promise<string>) {
  const fake = new FakeOpenCode();
  let reply = '';
  fake.turns = [async (s) => { s.assistant(); reply = await script(s); s.idle(); }];
  const r = new EventRecorder();
  const decisions: string[] = [];
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const a = new OpenCodeAdapter({ readText: (p) => (path.resolve(p) === path.resolve(file) ? before : undefined), connector: async () => fake,
    launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: 8192, outputLimit: 2048, profile: 'approved-write' } });
  const id = c.start('Update cart.js', a, root);
  return { fake, r, c, id, decisions, reply: () => reply };
}
async function settle(c: AgentController, onApproval?: (opId: string) => void) {
  const end = Date.now() + 4000;
  while (c.isActive && !c.getSnapshot().awaitingInput && Date.now() < end) {
    const pending = c.getSnapshot().awaitingApprovalFor;
    if (pending) onApproval?.(pending);
    await new Promise((res) => setTimeout(res, 5));
  }
  await c.endSession().catch(() => undefined);
  await c.whenIdle();
}

test('a native tolerant match is reviewable with the real before/after and is not blocked', async () => {
  // The agent's oldString has 2-space instead of 6-space indentation: OpenCode's matcher accepts it.
  const input = { filePath: file, oldString: 'sum += item.price;', newString: 'sum += item.price * item.qty;\n\n      if (item.discount) sum -= item.discount;' };
  const t = run(BEFORE, async (s) => {
    s.tool('e1', 'edit', 'running', { ...input, oldString: 'sum += item.price;\n  }' });
    const reply = await s.permission('p1', 'edit', 'e1', { filepath: file, diff: permissionDiff(BEFORE, AFTER) });
    s.tool('e1', 'edit', 'completed', input, { title: 'cart.js' });
    return reply;
  });
  let seen: { diff?: string } = {};
  await settle(t.c, (opId) => {
    const op = t.r.getOperation(opId)!;
    seen = { diff: op.associatedChangeId ? t.r.getChange(op.associatedChangeId)?.filePath : undefined };
    const change = t.r.getOperations(t.id).find((o) => o.operationId === opId);
    assert.ok(change?.associatedChangeId, 'a reviewable change exists before approval');
    t.c.approve(opId);
  });
  assert.equal(t.reply(), 'once', 'approved by the human, not auto-rejected');
  assert.equal(seen.diff, 'src/cart.js');
});

test('the proposed change sent to the preview is an exact patch of the file (real before/after)', async () => {
  for (const announcedFirst of [false, true]) {
    const proposed: Array<{ filePath: string; unifiedDiff?: string }> = [];
    const t = run(BEFORE, async (s) => {
      // Announced from raw arguments that do not match exactly (no own diff), or first seen at the permission.
      if (announcedFirst) s.tool('e2', 'edit', 'running', { filePath: file, oldString: 'sum += item.price;\n  }', newString: 'sum += item.price * item.qty;\n\n      if (item.discount) sum -= item.discount;\n  }' });
      return s.permission('p2', 'edit', 'e2', { filepath: file, diff: permissionDiff(BEFORE, AFTER) });
    });
    t.c.onDidProposeChange((ch) => proposed.push(ch));
    await settle(t.c, (opId) => t.c.approve(opId));
    assert.equal(proposed.length, 1, `one change (announcedFirst=${announcedFirst})`);
    assert.equal(applyUnifiedDiff(BEFORE, proposed[0].unifiedDiff!), AFTER, 'preview reconstructs the real proposed file, not the raw patch');
    const op = t.r.getOperations(t.id).find((o) => o.operationType === 'Edit')!;
    if (!announcedFirst) assert.match(op.description, /\(\+3 −1\)/, 'line counts of the real change');
  }
});

test('an approximate match of different text is rejected before approval with the actual file text', async () => {
  const wrong = { filePath: file, oldString: 'let sum = 0;\n    for (const product of products) {', newString: 'let sum = 1;\n    for (const product of products) {' };
  const t = run(BEFORE, async (s) => {
    s.tool('e3', 'edit', 'running', wrong);
    // OpenCode's block-anchor matcher accepted the block anyway and asks with its diff.
    const reply = await s.permission('p3', 'edit', 'e3', { filepath: file, diff: permissionDiff(BEFORE, BEFORE.replace('let sum = 0;', 'let sum = 1;')) });
    s.tool('e3', 'edit', 'error', wrong, { error: 'The user rejected permission to use this specific tool call.' });
    return reply;
  });
  let asked = false;
  await settle(t.c, () => { asked = true; });
  assert.equal(asked, false, 'the human was not asked');
  assert.equal(t.reply(), 'reject');
  const sent = t.fake.replies.find((x) => x.id === 'p3')!;
  assert.match(sent.message ?? '', /does not occur in src\/cart\.js/);
  assert.match(sent.message ?? '', /for \(const item of items\)/, 'actionable: the real current text');
});

test('an edit OpenCode reports with an exact diff is unchanged by the new checks', async () => {
  const input = { filePath: file, oldString: '      sum += item.price;', newString: '      sum += item.price * 2;' };
  const after = BEFORE.replace('item.price;', 'item.price * 2;');
  const t = run(BEFORE, async (s) => {
    s.tool('e4', 'edit', 'running', input);
    return s.permission('p4', 'edit', 'e4', { filepath: file, diff: permissionDiff(BEFORE, after) });
  });
  let asked = 0;
  await settle(t.c, (opId) => { asked++; t.c.approve(opId); });
  assert.equal(asked > 0, true);
  assert.equal(t.reply(), 'once');
});
