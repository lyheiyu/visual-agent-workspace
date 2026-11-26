// Summarises runs.jsonl: per model × arm, paired by (task, model, repeat). Run: node bench/eval/summarize.js <resultsDir>
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const dir = process.argv[2];
if (!dir) { console.error('usage: node bench/eval/summarize.js <resultsDir>'); process.exit(1); }
const rows = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) ?? 0), 0);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };

const lines = ['| Model | Arm | Success | Errors | Median s | Median tokens | Repeated failures | False claims | Human interventions | VAW auto (rej/loop/completion) |', '|---|---|---|---|---|---|---|---|---|---|'];
for (const model of [...new Set(rows.map((r) => r.model))]) for (const arm of ['native', 'vaw']) {
  const xs = rows.filter((r) => r.model === model && r.arm === arm);
  if (!xs.length) continue;
  const auto = arm === 'vaw' ? `${sum(xs, (r) => r.automaticInterventions?.automaticRejections)}/${sum(xs, (r) => r.automaticInterventions?.loopCorrections)}/${sum(xs, (r) => r.automaticInterventions?.completionCorrections)}` : '—';
  lines.push(`| ${model} | ${arm} | ${xs.filter((r) => r.success).length}/${xs.length} | ${xs.filter((r) => r.error).length} | ${median(xs.map((r) => r.seconds)).toFixed(0)} | ${median(xs.map((r) => r.totalTokens)).toFixed(0)} | ${sum(xs, (r) => r.repeatedFailures)} | ${xs.filter((r) => r.falseCompletionClaim).length} | ${sum(xs, (r) => r.humanInterventions)} | ${auto} |`);
}

// Paired comparison: same task, model and repeat in both arms.
const key = (r) => `${r.task}|${r.model}|${r.repeat}`;
const native = new Map(rows.filter((r) => r.arm === 'native').map((r) => [key(r), r]));
let both = 0, onlyVaw = 0, onlyNative = 0, neither = 0;
for (const v of rows.filter((r) => r.arm === 'vaw')) {
  const n = native.get(key(v));
  if (!n) continue;
  if (v.success && n.success) both++; else if (v.success) onlyVaw++; else if (n.success) onlyNative++; else neither++;
}
lines.push('', `Paired outcomes (task × model × repeat): both succeeded ${both}, only VAW ${onlyVaw}, only native ${onlyNative}, neither ${neither}.`);
lines.push('Exact two-sided sign test on discordant pairs: p = ' + signTest(onlyVaw, onlyNative).toFixed(4));

const byTask = ['', '| Task | Type | Native success | VAW success |', '|---|---|---|---|'];
for (const task of [...new Set(rows.map((r) => r.task))]) {
  const xs = rows.filter((r) => r.task === task);
  byTask.push(`| ${task} | ${xs[0].type} | ${xs.filter((r) => r.arm === 'native' && r.success).length}/${xs.filter((r) => r.arm === 'native').length} | ${xs.filter((r) => r.arm === 'vaw' && r.success).length}/${xs.filter((r) => r.arm === 'vaw').length} |`);
}
const text = [...lines, ...byTask].join('\n') + '\n';
fs.writeFileSync(path.join(dir, 'summary.md'), text);
console.log(text);

function signTest(a, b) {
  const n = a + b;
  if (!n) return 1;
  const k = Math.min(a, b);
  let p = 0;
  for (let i = 0; i <= k; i++) p += binom(n, i);
  return Math.min(1, 2 * p / 2 ** n);
}
function binom(n, k) { let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return r; }
