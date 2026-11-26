// Shared helpers for the evaluation harness (no model calls).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
}

/** Disposable git repo with the task fixture committed. */
function materialize(task, prefix = 'vaw-eval-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  writeFiles(dir, task.fixture);
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-qm', 'fixture');
  return dir;
}

/** Shell-free command run: `node [flags] file.js`. Returns exit status and output. */
function runCommand(command, cwd, timeout = 30000) {
  const parts = command.trim().split(/\s+/);
  if (parts[0] !== 'node') throw new Error('Only node commands are supported: ' + command);
  const r = spawnSync(process.execPath, parts.slice(1), { cwd, encoding: 'utf8', timeout, windowsHide: true });
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-4000) };
}

/** Independent check: hidden files are added to a COPY of the final repo, never to the agent's workspace. */
function independentCheck(task, repoDir) {
  const copy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vaw-eval-check-')));
  try {
    fs.cpSync(repoDir, copy, { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
    writeFiles(copy, task.hidden);
    const hidden = runCommand(task.check, copy);
    const visible = task.commands.map((c) => ({ command: c, ...runCommand(c, copy) }));
    return { passed: hidden.status === 0, hidden, visible };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/** Files changed relative to the fixture commit, and edits outside the task's editable set. */
function changedFiles(task, repoDir) {
  const out = spawnSync('git', ['status', '--porcelain', '-uall'], { cwd: repoDir, encoding: 'utf8' }).stdout;
  const files = out.split('\n').filter(Boolean).map((l) => l.slice(3).trim().replace(/\\/g, '/'));
  return { files, outsideScope: files.filter((f) => !task.editable.includes(f)) };
}

function diff(repoDir) {
  spawnSync('git', ['add', '-A', '-N'], { cwd: repoDir });
  return spawnSync('git', ['diff'], { cwd: repoDir, encoding: 'utf8', maxBuffer: 1 << 24 }).stdout;
}

module.exports = { writeFiles, materialize, runCommand, independentCheck, changedFiles, diff };
