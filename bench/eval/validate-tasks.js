// Validates every task without any model: the fixture must fail both its visible test and the hidden
// checker, and the reference solution must pass both. Run: node bench/eval/validate-tasks.js
'use strict';
const fs = require('node:fs');
const tasks = require('./tasks');
const { materialize, writeFiles, independentCheck, runCommand } = require('./lib');

let ok = true;
for (const task of tasks) {
  const dir = materialize(task, 'vaw-eval-validate-');
  try {
    const before = independentCheck(task, dir);
    const visibleBefore = task.commands.map((c) => runCommand(c, dir).status);
    writeFiles(dir, task.solution);
    const after = independentCheck(task, dir);
    const visibleAfter = task.commands.map((c) => runCommand(c, dir).status);
    const editableOk = Object.keys(task.solution).every((f) => task.editable.includes(f));
    const valid = !before.passed && (task.visiblePassesOnFixture || visibleBefore.every((s) => s !== 0)) && after.passed && visibleAfter.every((s) => s === 0) && editableOk;
    ok &&= valid;
    console.log(`${valid ? 'ok  ' : 'FAIL'} ${task.id} [${task.language}, ${task.type}] fixture: hidden=${before.hidden.status} visible=${visibleBefore} | solution: hidden=${after.hidden.status} visible=${visibleAfter}${editableOk ? '' : ' | solution edits a non-editable file'}`);
    if (!valid && after.hidden.status !== 0) console.log('     ' + after.hidden.output.split('\n').slice(0, 6).join('\n     '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log(ok ? `\nAll ${tasks.length} tasks valid.` : '\nSome tasks are invalid.');
process.exit(ok ? 0 : 1);
