import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lengthStopCause } from '../agents/contextManagement';
import { destructiveReason, shellFileEffects, shellFileNote } from '../agents/toolMapping';
import { detectShellWrites } from '../analysis/shellWrites';
import { EventRecorder } from '../recorder/EventRecorder';
import { AgentController } from '../controller/AgentController';
import { MockAgentAdapter } from '../adapters/MockAgentAdapter';
import { OpenCodeAdapter } from '../agents/opencode/OpenCodeAdapter';
import { FakeOpenCode } from './support/fakeOpenCode';

// Recorded local-agent session (exported execution record): every bash command it requested and the usage of its
// first length stop.
const recorded: { contextLimit: number; outputLimit: number; lengthStopTokens: any; bashCommands: string[] } =
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'recorded-local-session.json'), 'utf8'));

// ------------------------------------------------------------------ length stop cause

test('recorded length stop is reported as a full context window, not the output limit', () => {
  const r = lengthStopCause(recorded.lengthStopTokens, recorded.contextLimit, recorded.outputLimit);
  assert.equal(r.cause, 'context');
  assert.equal(r.contextTokens, 32767);
  assert.equal(r.outputTokens, 3283, 'output was far below the 8192 output limit');
});

test('length stop cause: output limit, unknown without metrics, unknown when neither limit is reached', () => {
  assert.equal(lengthStopCause({ input: 4000, output: 8190 }, 32768, 8192).cause, 'output');
  assert.equal(lengthStopCause({ input: 1000, output: 6000, reasoning: 2192 }, 32768, 8192).cause, 'output', 'reasoning counts as output');
  assert.equal(lengthStopCause(undefined, 32768, 8192).cause, 'unknown');
  assert.equal(lengthStopCause({}, 32768, 8192).cause, 'unknown');
  assert.equal(lengthStopCause({ input: 0, output: 0 }, 32768, 8192).cause, 'unknown');
  assert.equal(lengthStopCause({ input: 9000, output: 3000 }, 32768, 8192).cause, 'unknown');
  assert.equal(lengthStopCause({ input: 30000, output: 3000 }, undefined, undefined).cause, 'unknown', 'no configured limits');
  assert.equal(lengthStopCause({ input: 28000, output: 8190 }, 32768, 8192).cause, 'context', 'both reached: context wins');
});

// ------------------------------------------------------------------ destructive commands

test('recorded commands that were falsely flagged as destructive are no longer flagged', () => {
  for (const c of recorded.bashCommands) assert.equal(destructiveReason(c), undefined, c.slice(0, 80));
  // Old pattern flagged these four (pipe to Format-Table; "=>" read as redirection).
  assert.ok(recorded.bashCommands.some((c) => /\| Format-Table/.test(c)));
  assert.ok(recorded.bashCommands.filter((c) => /=>/.test(c)).length >= 3);
});

test('destructive commands stay flagged (no weakening)', () => {
  for (const c of [
    'rm -rf build', 'rm x.js', 'del a.txt', 'erase a.txt', 'rmdir out', 'rd /s /q out', 'Remove-Item -Recurse dist', 'format C:', 'format',
    'mkfs.ext4 /dev/sdb', 'dd if=a of=b', 'shred secret', 'truncate -s 0 f', 'git reset --hard HEAD~1', 'git push origin main',
    'git clean -fd', 'git checkout -- .', 'git branch -D old', 'git rebase main', 'chmod -R 777 .', 'chown -R me .',
    'echo hi > out.txt', 'cmd >> log.txt', 'node x.js > result.json', 'node -e "console.log(1)" 2> err.txt',
    'ls; rm -rf /tmp/x', 'npm test && rm -rf coverage', 'node -e "a=>b" | rm -f x', '(rm -rf x)',
    'node -e "require(\'fs\'); x" ; del out.json',
  ]) assert.ok(destructiveReason(c), `should be flagged: ${c}`);
});

test('non-destructive commands are not flagged', () => {
  for (const c of [
    'Get-ChildItem | Format-Table -AutoSize', 'Get-Process | Format-List', 'node -e "[1].map(x=>x*2)"', 'node test.js',
    'git status', 'git log --oneline', 'npm test 2>&1', 'node a.js > $null', 'node a.js 2>/dev/null', 'node a.js > nul',
    'Select-String -Pattern "a > b" file.txt', 'node -e "if (a >= 1) console.log(a)"', 'node -e "x -> y"',
    'python -c "print(1 > 0)"', 'grep "=>" src/a.js', 'echo "rmdir is a word"',
  ]) assert.equal(destructiveReason(c), undefined, `should not be flagged: ${c}`);
});

// ------------------------------------------------------------------ shell file changes

test('recorded Move-Item rename is detected with both paths', () => {
  const c = recorded.bashCommands.find((x) => /Move-Item/.test(x))!;
  assert.deepEqual(shellFileEffects(c), { effects: [{ action: 'move', paths: ['_analyze.js', '_analyze.cjs'] }], unverifiable: [] });
  assert.deepEqual(shellFileNote(c), ['Modifies files via shell (move): _analyze.js → _analyze.cjs']);
});

test('shell file effects: detected scopes vs scopes that cannot be verified', () => {
  const fx = (c: string) => shellFileEffects(c);
  assert.deepEqual(fx('rm a.txt b.txt').effects, [{ action: 'delete', paths: ['a.txt', 'b.txt'] }]);
  assert.deepEqual(fx('Copy-Item -Path a.json -Destination b.json -Force').effects, [{ action: 'copy', paths: ['a.json', 'b.json'] }]);
  assert.deepEqual(fx('New-Item -ItemType File "my notes.md"').effects, [{ action: 'create', paths: ['my notes.md'] }]);
  assert.deepEqual(fx('mkdir out; touch out/a.txt').effects, [{ action: 'create', paths: ['out'] }, { action: 'create', paths: ['out/a.txt'] }]);
  assert.deepEqual(fx('mv a.js b.js && node b.js').effects, [{ action: 'move', paths: ['a.js', 'b.js'] }]);
  // Not verifiable from the text: reported as such, never guessed.
  assert.deepEqual(fx('rm *.tmp'), { effects: [], unverifiable: ['rm *.tmp (wildcard or variable)'] });
  assert.deepEqual(fx('Remove-Item $target').unverifiable, ['remove-item $target (wildcard or variable)']);
  assert.deepEqual(fx('node -e "require(\'fs\').rmSync(\'a.txt\')"').unverifiable, ['inline node code moves, copies or deletes files']);
  assert.match(shellFileNote('rm *.tmp')[0], /scope cannot be verified/);
  // Content writes are the existing guard's job (blocked before execution); not reported twice here.
  for (const c of ['Set-Content -Path notes.md -Value "x"', 'echo x > out.txt', "sed -i 's/a/b/' cfg.ini", 'New-Item -Path a.txt -Value "x"', 'node -e "require(\'fs\').writeFileSync(\'a\',\'1\')"']) {
    assert.equal(detectShellWrites(c).blocked, true, `guard still blocks: ${c}`);
    assert.deepEqual(shellFileEffects(c), { effects: [], unverifiable: [] }, c);
  }
  // Reads and plain script runs: nothing claimed.
  for (const c of [...recorded.bashCommands.filter((x) => !/Move-Item/.test(x)), 'node test.js', 'npm test 2>&1', 'cat a.txt | grep x']) {
    assert.deepEqual(shellFileEffects(c), { effects: [], unverifiable: [] }, c.slice(0, 80));
  }
});

// ------------------------------------------------------------------ adapter integration (fake OpenCode, no model)

function session(root: string, turn: (s: FakeOpenCode) => Promise<void>) {
  const fake = new FakeOpenCode();
  fake.turns = [async (s) => { s.assistant(); await turn(s); s.idle(); }];
  const r = new EventRecorder();
  const c = new AgentController(new MockAgentAdapter(), r, { stepDelayMs: () => 0, workspaceRoot: () => root });
  const a = new OpenCodeAdapter({ connector: async () => fake,
    launch: { executable: 'fixture', homeDir: root, ollamaBaseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b', contextLimit: recorded.contextLimit, outputLimit: recorded.outputLimit, profile: 'approved-write' } });
  const id = c.start('Analyse the data files', a, root);
  return { fake, r, c, id };
}
async function settle(c: AgentController, approve = true) {
  const end = Date.now() + 4000;
  while (c.isActive && !c.getSnapshot().awaitingInput && Date.now() < end) {
    const p = c.getSnapshot().awaitingApprovalFor;
    if (p) approve ? c.approve(p) : c.reject(p, 'no');
    await new Promise((res) => setTimeout(res, 5));
  }
  await c.endSession().catch(() => undefined);
  await c.whenIdle();
}

test('adapter reports the recorded length stop as a full context window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-limit-'));
  const t = session(root, async (s) => {
    s.emit({ type: 'message.updated', properties: { sessionID: s.sessionId, info: { id: 'msg_a1', role: 'assistant', modelID: 'qwen3:8b', providerID: 'ollama', finish: 'length', tokens: recorded.lengthStopTokens, time: { created: Date.now(), completed: Date.now() } } } });
  });
  await settle(t.c);
  const op = t.r.getOperations(t.id).find((o) => /context window full/.test(o.description))!;
  assert.ok(op, 'context-full operation recorded');
  assert.match(op.resultSummary!, /32768 tokens configured.*32767 tokens in context, 3283 output/);
  assert.ok(!t.r.getOperations(t.id).some((o) => /output limit reached/.test(o.description)));
});

test('recorded Move-Item rename: approval names the files and the actual change is recorded', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-shell-'));
  fs.writeFileSync(path.join(root, '_analyze.js'), 'console.log(1)\n');
  const command = recorded.bashCommands.find((x) => /Move-Item/.test(x))!;
  const t = session(root, async (s) => {
    s.tool('b1', 'bash', 'running', { command, workdir: root });
    const reply = await s.permission('p1', 'bash', 'b1', { command });
    if (reply === 'once') fs.renameSync(path.join(root, '_analyze.js'), path.join(root, '_analyze.cjs')); // the runtime runs it
    s.tool('b1', 'bash', 'completed', { command, workdir: root }, { metadata: { exit: 0, output: 'ok' }, output: 'ok' });
  });
  await settle(t.c);
  const ops = t.r.getOperations(t.id);
  const bash = ops.find((o) => o.command?.command === command)!;
  assert.match(bash.history.map((h) => h.note ?? '').join('\n'), /Modifies files via shell \(move\): _analyze\.js → _analyze\.cjs/);
  const changed = ops.find((o) => o.description.startsWith('Shell command changed files'))!;
  assert.ok(changed, 'observed change recorded');
  assert.match(changed.description, /_analyze\.js \(deleted\), _analyze\.cjs \(created\)/);
  assert.match(changed.resultSummary!, /Detected on disk/);
  assert.doesNotMatch(changed.resultSummary!, /Scope not verified/);
});

test('shell command with unverifiable scope is reported as unverified, not as detected changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-shell-'));
  fs.writeFileSync(path.join(root, 'a.tmp'), 'a');
  const command = 'rm *.tmp';
  const t = session(root, async (s) => {
    s.tool('b2', 'bash', 'running', { command, workdir: root });
    const reply = await s.permission('p2', 'bash', 'b2', { command });
    if (reply === 'once') fs.rmSync(path.join(root, 'a.tmp'));
    s.tool('b2', 'bash', 'completed', { command, workdir: root }, { metadata: { exit: 0, output: '' }, output: '' });
  });
  await settle(t.c);
  const ops = t.r.getOperations(t.id);
  const notes = ops.find((o) => o.command?.command === command)!.history.map((h) => h.note ?? '').join('\n');
  assert.match(notes, /potentially destructive command \(rm\)/, 'security warning kept');
  assert.match(notes, /scope cannot be verified: rm \*\.tmp \(wildcard or variable\)/);
  const note = ops.find((o) => o.description === 'Shell command: file changes not verifiable')!;
  assert.ok(note, JSON.stringify(ops.map((o) => [o.description, o.status])));
  assert.equal(note.resultSummary, 'Scope not verified: rm *.tmp (wildcard or variable). Other files may have changed. Changed outside the patch review; inspect the files before relying on them.');
  assert.ok(!ops.some((o) => o.description.startsWith('Shell command changed files')), 'no change claimed');
});

test('content-writing shell commands are still blocked before execution (guard unchanged)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-shell-'));
  const command = 'node -e "require(\'fs\').writeFileSync(\'x.txt\',\'1\')"';
  const t = session(root, async (s) => {
    s.tool('b4', 'bash', 'running', { command, workdir: root });
    await s.permission('p4', 'bash', 'b4', { command });
    s.tool('b4', 'bash', 'error', { command, workdir: root }, { error: 'The user rejected permission to use this specific tool call.' });
  });
  await settle(t.c);
  const op = t.r.getOperations(t.id).find((o) => o.command?.command === command)!;
  assert.equal(op.status, 'Rejected');
  assert.match(op.history.at(-1)!.note!, /Blocked before execution: the command writes files through the shell/);
  assert.ok(!fs.existsSync(path.join(root, 'x.txt')));
});

test('rejected shell command records no file changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-shell-'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  const t = session(root, async (s) => {
    s.tool('b3', 'bash', 'running', { command: 'rm a.txt', workdir: root });
    await s.permission('p3', 'bash', 'b3', { command: 'rm a.txt' });
    s.tool('b3', 'bash', 'error', { command: 'rm a.txt', workdir: root }, { error: 'The user rejected permission to use this specific tool call.' });
  });
  await settle(t.c, false);
  const ops = t.r.getOperations(t.id);
  assert.match(ops.find((o) => o.command?.command === 'rm a.txt')!.history.map((h) => h.note ?? '').join('\n'), /potentially destructive command \(rm\)[\s\S]*Modifies files via shell \(delete\): a\.txt/);
  assert.ok(!ops.some((o) => o.description.startsWith('Shell command')), 'nothing recorded for a command that did not run');
  assert.ok(fs.existsSync(path.join(root, 'a.txt')));
});
