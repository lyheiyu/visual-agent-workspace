// Unseen evaluation tasks. Written after framework development ended; never used to tune the framework.
// Each task: fixture (given to the agent), hidden checker (never visible to the agent; checks only stated
// requirements), reference solution (used only by validate-tasks.js), and the commands the agent may run.
'use strict';

const TS = 'node --experimental-strip-types';

module.exports = [
  {
    id: 'js-lru-recency', language: 'javascript', type: 'bug-fix',
    prompt: 'In lru.js, reading a key with get() must mark it as most recently used, so the least recently used key is evicted when capacity is exceeded. Fix it. Run `node lru.test.js`.',
    editable: ['lru.js'],
    fixture: {
      'lru.js': "class LRU {\n  constructor(capacity) {\n    this.capacity = capacity;\n    this.map = new Map();\n  }\n\n  get(key) {\n    return this.map.get(key);\n  }\n\n  set(key, value) {\n    if (this.map.has(key)) this.map.delete(key);\n    this.map.set(key, value);\n    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);\n  }\n}\n\nmodule.exports = { LRU };\n",
      'lru.test.js': "const assert = require('node:assert');\nconst { LRU } = require('./lru');\nconst c = new LRU(2);\nc.set('a', 1); c.set('b', 2);\nassert.strictEqual(c.get('a'), 1);\nc.set('c', 3);\nassert.strictEqual(c.get('b'), undefined, 'b was least recently used');\nassert.strictEqual(c.get('a'), 1);\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst { LRU } = require('./lru');\nconst c = new LRU(3);\nc.set('a', 1); c.set('b', 2); c.set('c', 3);\nc.get('a'); c.get('b');\nc.set('d', 4);\nassert.strictEqual(c.get('c'), undefined);\nassert.deepStrictEqual(['a', 'b', 'd'].map((k) => c.get(k)), [1, 2, 4]);\nassert.strictEqual(c.get('zz'), undefined);\nc.set('e', 5);\nassert.strictEqual(c.map.size, 3);\nassert.strictEqual(c.map.has('zz'), false);\n" },
    check: 'node check.js',
    solution: { 'lru.js': "class LRU {\n  constructor(capacity) {\n    this.capacity = capacity;\n    this.map = new Map();\n  }\n\n  get(key) {\n    if (!this.map.has(key)) return undefined;\n    const value = this.map.get(key);\n    this.map.delete(key);\n    this.map.set(key, value);\n    return value;\n  }\n\n  set(key, value) {\n    if (this.map.has(key)) this.map.delete(key);\n    this.map.set(key, value);\n    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);\n  }\n}\n\nmodule.exports = { LRU };\n" },
    commands: ['node lru.test.js'],
  },
  {
    id: 'js-csv-quoted', language: 'javascript', type: 'bug-fix',
    prompt: 'parseLine in csv.js splits on every comma. Make it support double-quoted fields, which may contain commas, and "" inside quotes as an escaped quote. Unquoted behaviour must stay the same. Run `node csv.test.js`.',
    editable: ['csv.js'],
    fixture: {
      'csv.js': "function parseLine(line) {\n  return line.split(',');\n}\n\nmodule.exports = { parseLine };\n",
      'csv.test.js': "const assert = require('node:assert');\nconst { parseLine } = require('./csv');\nassert.deepStrictEqual(parseLine('a,b,c'), ['a', 'b', 'c']);\nassert.deepStrictEqual(parseLine('a,\"b,c\",d'), ['a', 'b,c', 'd']);\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst { parseLine } = require('./csv');\nassert.deepStrictEqual(parseLine('\"x \"\"y\"\"\",z'), ['x \"y\"', 'z']);\nassert.deepStrictEqual(parseLine('a,,b'), ['a', '', 'b']);\nassert.deepStrictEqual(parseLine('a,'), ['a', '']);\nassert.deepStrictEqual(parseLine('\"\",1'), ['', '1']);\nassert.deepStrictEqual(parseLine('plain'), ['plain']);\n" },
    check: 'node check.js',
    solution: { 'csv.js': "function parseLine(line) {\n  const out = [];\n  let field = '';\n  let quoted = false;\n  for (let i = 0; i < line.length; i++) {\n    const ch = line[i];\n    if (quoted) {\n      if (ch === '\"' && line[i + 1] === '\"') { field += '\"'; i++; }\n      else if (ch === '\"') quoted = false;\n      else field += ch;\n    } else if (ch === '\"') quoted = true;\n    else if (ch === ',') { out.push(field); field = ''; }\n    else field += ch;\n  }\n  out.push(field);\n  return out;\n}\n\nmodule.exports = { parseLine };\n" },
    commands: ['node csv.test.js'],
  },
  {
    id: 'js-cli-json-flag', language: 'javascript', type: 'feature-multi-file',
    prompt: 'Add a --json flag to cli.js: with it, print the items from data.json as a JSON array instead of the text report. Put the JSON formatting in a new exported function formatJson in format.js. Output without the flag must not change. Run `node cli.test.js`.',
    editable: ['cli.js', 'format.js'],
    fixture: {
      'data.json': '[{"name":"apple","qty":3},{"name":"pear","qty":0}]\n',
      'format.js': "function formatText(items) {\n  return items.map((i) => `${i.name}: ${i.qty}`).join('\\n');\n}\n\nmodule.exports = { formatText };\n",
      'cli.js': "const fs = require('node:fs');\nconst path = require('node:path');\nconst { formatText } = require('./format');\n\nconst items = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'));\nprocess.stdout.write(formatText(items) + '\\n');\n",
      'cli.test.js': "const assert = require('node:assert');\nconst { execFileSync } = require('node:child_process');\nconst run = (...a) => execFileSync(process.execPath, ['cli.js', ...a], { cwd: __dirname, encoding: 'utf8' });\nassert.strictEqual(run(), 'apple: 3\\npear: 0\\n');\nassert.deepStrictEqual(JSON.parse(run('--json')), [{ name: 'apple', qty: 3 }, { name: 'pear', qty: 0 }]);\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst { execFileSync } = require('node:child_process');\nconst run = (...a) => execFileSync(process.execPath, ['cli.js', ...a], { cwd: __dirname, encoding: 'utf8' });\nassert.strictEqual(run(), 'apple: 3\\npear: 0\\n');\nassert.deepStrictEqual(JSON.parse(run('--json')), [{ name: 'apple', qty: 3 }, { name: 'pear', qty: 0 }]);\nconst f = require('./format');\nassert.strictEqual(typeof f.formatJson, 'function');\nassert.deepStrictEqual(JSON.parse(f.formatJson([{ name: 'x', qty: 1 }])), [{ name: 'x', qty: 1 }]);\nassert.strictEqual(typeof f.formatText, 'function');\n" },
    check: 'node check.js',
    solution: {
      'format.js': "function formatText(items) {\n  return items.map((i) => `${i.name}: ${i.qty}`).join('\\n');\n}\n\nfunction formatJson(items) {\n  return JSON.stringify(items);\n}\n\nmodule.exports = { formatText, formatJson };\n",
      'cli.js': "const fs = require('node:fs');\nconst path = require('node:path');\nconst { formatText, formatJson } = require('./format');\n\nconst items = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'));\nconst json = process.argv.includes('--json');\nprocess.stdout.write((json ? formatJson(items) : formatText(items)) + '\\n');\n",
    },
    commands: ['node cli.test.js'],
  },
  {
    id: 'js-slug-dedupe', language: 'javascript', type: 'refactor',
    // Behaviour-preserving refactor: the visible test is a regression guard and already passes on the fixture.
    visiblePassesOnFixture: true,
    prompt: 'posts.js and tags.js each contain the same slugify function. Move it into a new file slug.js that exports slugify, and make posts.js and tags.js use it instead of their own copies. Their exports and behaviour must not change. Run `node slug.test.js`.',
    editable: ['posts.js', 'tags.js', 'slug.js'],
    fixture: {
      'posts.js': "function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n\nfunction postUrl(title) {\n  return '/posts/' + slugify(title);\n}\n\nmodule.exports = { postUrl };\n",
      'tags.js': "function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n\nfunction tagUrl(tag) {\n  return '/tags/' + slugify(tag);\n}\n\nmodule.exports = { tagUrl };\n",
      'slug.test.js': "const assert = require('node:assert');\nconst { postUrl } = require('./posts');\nconst { tagUrl } = require('./tags');\nassert.strictEqual(postUrl('Hello, World!'), '/posts/hello-world');\nassert.strictEqual(tagUrl('  C++ Tips '), '/tags/c-tips');\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst fs = require('node:fs');\nconst { slugify } = require('./slug');\nassert.strictEqual(slugify('A  B--c'), 'a-b-c');\nconst { postUrl } = require('./posts');\nconst { tagUrl } = require('./tags');\nassert.strictEqual(postUrl('Hello, World!'), '/posts/hello-world');\nassert.strictEqual(tagUrl('  C++ Tips '), '/tags/c-tips');\nfor (const f of ['posts.js', 'tags.js']) {\n  const src = fs.readFileSync(f, 'utf8');\n  assert.ok(!/function\\s+slugify\\s*\\(|slugify\\s*=\\s*(?:function|\\()/.test(src), f + ' still defines slugify');\n  assert.ok(/require\\(\\s*['\"]\\.\\/slug(?:\\.js)?['\"]\\s*\\)/.test(src), f + ' does not use slug.js');\n}\n" },
    check: 'node check.js',
    solution: {
      'slug.js': "function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n\nmodule.exports = { slugify };\n",
      'posts.js': "const { slugify } = require('./slug');\n\nfunction postUrl(title) {\n  return '/posts/' + slugify(title);\n}\n\nmodule.exports = { postUrl };\n",
      'tags.js': "const { slugify } = require('./slug');\n\nfunction tagUrl(tag) {\n  return '/tags/' + slugify(tag);\n}\n\nmodule.exports = { tagUrl };\n",
    },
    commands: ['node slug.test.js'],
  },
  {
    id: 'ts-split-cents', language: 'typescript', type: 'bug-fix',
    prompt: `splitEven in money.ts loses cents. The parts must sum exactly to the total, differ by at most one cent, and the larger parts must come first. Run \`${TS} money.test.ts\`.`,
    editable: ['money.ts'],
    fixture: {
      'money.ts': "export function splitEven(totalCents: number, parts: number): number[] {\n  const each = Math.floor(totalCents / parts);\n  return Array.from({ length: parts }, () => each);\n}\n",
      'money.test.ts': "import assert from 'node:assert';\nimport { splitEven } from './money.ts';\nassert.deepStrictEqual(splitEven(100, 3), [34, 33, 33]);\nconsole.log('ok');\n",
    },
    hidden: { 'check.ts': "import assert from 'node:assert';\nimport { splitEven } from './money.ts';\nfor (const [t, n] of [[100, 3], [1, 4], [999, 7], [0, 2], [10, 5]] as const) {\n  const r = splitEven(t, n);\n  assert.strictEqual(r.length, n);\n  assert.strictEqual(r.reduce((a, b) => a + b, 0), t);\n  assert.ok(Math.max(...r) - Math.min(...r) <= 1);\n  for (let i = 1; i < r.length; i++) assert.ok(r[i - 1] >= r[i]);\n}\n" },
    check: `${TS} check.ts`,
    solution: { 'money.ts': "export function splitEven(totalCents: number, parts: number): number[] {\n  const each = Math.floor(totalCents / parts);\n  const extra = totalCents - each * parts;\n  return Array.from({ length: parts }, (_, i) => each + (i < extra ? 1 : 0));\n}\n" },
    commands: [`${TS} money.test.ts`],
  },
  {
    id: 'ts-emitter-once', language: 'typescript', type: 'feature',
    prompt: `Add a once(event, handler) method to the Emitter class in emitter.ts. The handler must run at most once, and once() must return an unsubscribe function like on() does. Run \`${TS} emitter.test.ts\`.`,
    editable: ['emitter.ts'],
    fixture: {
      'emitter.ts': "type Handler = (payload: unknown) => void;\n\nexport class Emitter {\n  private handlers = new Map<string, Set<Handler>>();\n\n  on(event: string, handler: Handler): () => void {\n    if (!this.handlers.has(event)) this.handlers.set(event, new Set());\n    this.handlers.get(event)!.add(handler);\n    return () => this.off(event, handler);\n  }\n\n  off(event: string, handler: Handler): void {\n    this.handlers.get(event)?.delete(handler);\n  }\n\n  emit(event: string, payload?: unknown): void {\n    for (const h of [...(this.handlers.get(event) ?? [])]) h(payload);\n  }\n}\n",
      'emitter.test.ts': "import assert from 'node:assert';\nimport { Emitter } from './emitter.ts';\nconst e = new Emitter();\nlet n = 0;\ne.once('x', () => n++);\ne.emit('x'); e.emit('x');\nassert.strictEqual(n, 1);\nconsole.log('ok');\n",
    },
    hidden: { 'check.ts': "import assert from 'node:assert';\nimport { Emitter } from './emitter.ts';\nconst e = new Emitter();\nconst seen: unknown[] = [];\nlet always = 0;\ne.on('x', () => always++);\ne.once('x', (p) => seen.push(p));\ne.emit('x', 1); e.emit('x', 2);\nassert.deepStrictEqual(seen, [1]);\nassert.strictEqual(always, 2);\nlet called = false;\nconst off = e.once('y', () => { called = true; });\nassert.strictEqual(typeof off, 'function');\noff();\ne.emit('y');\nassert.strictEqual(called, false);\n" },
    check: `${TS} check.ts`,
    solution: { 'emitter.ts': "type Handler = (payload: unknown) => void;\n\nexport class Emitter {\n  private handlers = new Map<string, Set<Handler>>();\n\n  on(event: string, handler: Handler): () => void {\n    if (!this.handlers.has(event)) this.handlers.set(event, new Set());\n    this.handlers.get(event)!.add(handler);\n    return () => this.off(event, handler);\n  }\n\n  once(event: string, handler: Handler): () => void {\n    const wrapper: Handler = (payload) => { this.off(event, wrapper); handler(payload); };\n    return this.on(event, wrapper);\n  }\n\n  off(event: string, handler: Handler): void {\n    this.handlers.get(event)?.delete(handler);\n  }\n\n  emit(event: string, payload?: unknown): void {\n    for (const h of [...(this.handlers.get(event) ?? [])]) h(payload);\n  }\n}\n" },
    commands: [`${TS} emitter.test.ts`],
  },
  {
    id: 'ts-config-validate', language: 'typescript', type: 'feature',
    prompt: `In config.ts add an exported validateConfig(raw: unknown) that returns { ok: true, value } with a Config, or { ok: false, errors } listing every problem: port must be an integer from 1 to 65535, and host must be a non-empty string. Change parseConfig to throw an Error containing all problems when the input is invalid. Run \`${TS} config.test.ts\`.`,
    editable: ['config.ts'],
    fixture: {
      'config.ts': "export interface Config {\n  host: string;\n  port: number;\n}\n\nexport function parseConfig(raw: unknown): Config {\n  return raw as Config;\n}\n",
      'config.test.ts': "import assert from 'node:assert';\nimport { parseConfig, validateConfig } from './config.ts';\nassert.deepStrictEqual(parseConfig({ host: 'a', port: 80 }), { host: 'a', port: 80 });\nconst bad = validateConfig({ host: '', port: 0 });\nassert.strictEqual(bad.ok, false);\nconsole.log('ok');\n",
    },
    hidden: { 'check.ts': "import assert from 'node:assert';\nimport { parseConfig, validateConfig } from './config.ts';\nconst good = validateConfig({ host: 'x', port: 65535 }) as any;\nassert.strictEqual(good.ok, true);\nassert.deepStrictEqual(good.value, { host: 'x', port: 65535 });\nconst bad = validateConfig({ host: '', port: 1.5 }) as any;\nassert.strictEqual(bad.ok, false);\nassert.strictEqual(bad.errors.length, 2);\nfor (const v of [{ host: 'x', port: 0 }, { host: 'x', port: 70000 }, { host: 3, port: 80 }, null, { port: 80 }]) assert.strictEqual((validateConfig(v) as any).ok, false, JSON.stringify(v));\nassert.throws(() => parseConfig({ host: '', port: 0 }), (e: any) => e instanceof Error && /host/i.test(e.message) && /port/i.test(e.message));\nassert.deepStrictEqual(parseConfig({ host: 'a', port: 1 }), { host: 'a', port: 1 });\n" },
    check: `${TS} check.ts`,
    solution: { 'config.ts': "export interface Config {\n  host: string;\n  port: number;\n}\n\nexport type Validation = { ok: true; value: Config } | { ok: false; errors: string[] };\n\nexport function validateConfig(raw: unknown): Validation {\n  const errors: string[] = [];\n  const r = (raw ?? {}) as Record<string, unknown>;\n  if (typeof r.host !== 'string' || !r.host) errors.push('host must be a non-empty string');\n  if (!Number.isInteger(r.port) || (r.port as number) < 1 || (r.port as number) > 65535) errors.push('port must be an integer from 1 to 65535');\n  return errors.length ? { ok: false, errors } : { ok: true, value: { host: r.host as string, port: r.port as number } };\n}\n\nexport function parseConfig(raw: unknown): Config {\n  const v = validateConfig(raw);\n  if (!v.ok) throw new Error(v.errors.join('; '));\n  return v.value;\n}\n" },
    commands: [`${TS} config.test.ts`],
  },
  {
    id: 'js-locate-week', language: 'javascript', type: 'locate-and-fix',
    prompt: '`node week.test.js` fails. Find the defect in the source code (do not change the test) and fix it. Run `node week.test.js`.',
    editable: ['src/report/week.js'],
    fixture: {
      'src/report/week.js': "// Monday (UTC) of the ISO week containing the given date, as YYYY-MM-DD.\nfunction weekStart(isoDate) {\n  const d = new Date(isoDate + 'T00:00:00Z');\n  const offset = (d.getUTCDay() + 1) % 7;\n  d.setUTCDate(d.getUTCDate() - offset);\n  return d.toISOString().slice(0, 10);\n}\n\nmodule.exports = { weekStart };\n",
      'src/report/index.js': "module.exports = { ...require('./week') };\n",
      'src/index.js': "module.exports = { report: require('./report') };\n",
      'week.test.js': "const assert = require('node:assert');\nconst { report } = require('./src');\nassert.strictEqual(report.weekStart('2026-11-25'), '2026-11-23');\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst { weekStart } = require('./src/report/week');\nassert.strictEqual(weekStart('2026-11-23'), '2026-11-23');\nassert.strictEqual(weekStart('2026-11-29'), '2026-11-23');\nassert.strictEqual(weekStart('2026-03-01'), '2026-02-23');\nassert.strictEqual(weekStart('2024-01-01'), '2024-01-01');\n" },
    check: 'node check.js',
    solution: { 'src/report/week.js': "// Monday (UTC) of the ISO week containing the given date, as YYYY-MM-DD.\nfunction weekStart(isoDate) {\n  const d = new Date(isoDate + 'T00:00:00Z');\n  const offset = (d.getUTCDay() + 6) % 7;\n  d.setUTCDate(d.getUTCDate() - offset);\n  return d.toISOString().slice(0, 10);\n}\n\nmodule.exports = { weekStart };\n" },
    commands: ['node week.test.js'],
  },
  {
    id: 'js-retry-docs', language: 'javascript', type: 'code-and-docs',
    prompt: 'withRetry in retry.js retries every error. Change it so errors whose status is 400-499 are not retried, except 429, which is retried like other errors. Then add a "Retries" section to README.md describing this behaviour. Run `node retry.test.js`.',
    editable: ['retry.js', 'README.md'],
    fixture: {
      'retry.js': "async function withRetry(fn, attempts = 3) {\n  let last;\n  for (let i = 0; i < attempts; i++) {\n    try {\n      return await fn();\n    } catch (err) {\n      last = err;\n    }\n  }\n  throw last;\n}\n\nmodule.exports = { withRetry };\n",
      'README.md': '# client\n\nSmall HTTP helpers.\n',
      'retry.test.js': "const assert = require('node:assert');\nconst { withRetry } = require('./retry');\n(async () => {\n  let calls = 0;\n  await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error('nf'), { status: 404 }); }));\n  assert.strictEqual(calls, 1);\n  console.log('ok');\n})();\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst fs = require('node:fs');\nconst { withRetry } = require('./retry');\n(async () => {\n  const count = async (status) => { let n = 0; await withRetry(async () => { n++; throw Object.assign(new Error('e'), { status }); }).catch(() => {}); return n; };\n  assert.strictEqual(await count(400), 1);\n  assert.strictEqual(await count(499), 1);\n  assert.strictEqual(await count(429), 3);\n  assert.strictEqual(await count(500), 3);\n  assert.strictEqual(await count(undefined), 3);\n  let n = 0;\n  assert.strictEqual(await withRetry(async () => { if (++n < 2) throw new Error('x'); return 'v'; }), 'v');\n  const readme = fs.readFileSync('README.md', 'utf8');\n  assert.match(readme, /^#+\\s*Retries/m);\n  assert.match(readme, /429/);\n  assert.match(readme, /4\\d\\d|4xx|client error/i);\n})().catch((e) => { console.error(e); process.exit(1); });\n" },
    check: 'node check.js',
    solution: {
      'retry.js': "async function withRetry(fn, attempts = 3) {\n  let last;\n  for (let i = 0; i < attempts; i++) {\n    try {\n      return await fn();\n    } catch (err) {\n      last = err;\n      const s = err && err.status;\n      if (s >= 400 && s <= 499 && s !== 429) break;\n    }\n  }\n  throw last;\n}\n\nmodule.exports = { withRetry };\n",
      'README.md': '# client\n\nSmall HTTP helpers.\n\n## Retries\n\n`withRetry` retries failed calls. Client errors (status 400-499) are not retried, except 429 (Too Many Requests), which is retried like server errors.\n',
    },
    commands: ['node retry.test.js'],
  },
  {
    id: 'json-settings-migration', language: 'json+javascript', type: 'config-migration',
    prompt: 'Move "fontSize" in settings.json into a nested "editor" object as a number (for example "editor": { "fontSize": 14 }), removing the old top-level key. Update getFontSize() in loader.js to read the new location; getTheme() must keep working. Run `node loader.test.js`.',
    editable: ['settings.json', 'loader.js'],
    fixture: {
      'settings.json': '{\n  "theme": "dark",\n  "fontSize": "14"\n}\n',
      'loader.js': "const settings = require('./settings.json');\n\nfunction getTheme() {\n  return settings.theme;\n}\n\nfunction getFontSize() {\n  return Number(settings.fontSize);\n}\n\nmodule.exports = { getTheme, getFontSize };\n",
      'loader.test.js': "const assert = require('node:assert');\nconst s = require('./settings.json');\nconst { getTheme, getFontSize } = require('./loader');\nassert.deepStrictEqual(s.editor, { fontSize: 14 });\nassert.strictEqual(getFontSize(), 14);\nassert.strictEqual(getTheme(), 'dark');\nconsole.log('ok');\n",
    },
    hidden: { 'check.js': "const assert = require('node:assert');\nconst fs = require('node:fs');\nconst s = JSON.parse(fs.readFileSync('settings.json', 'utf8'));\nassert.strictEqual(s.editor.fontSize, 14);\nassert.strictEqual(typeof s.editor.fontSize, 'number');\nassert.ok(!('fontSize' in s));\nassert.strictEqual(s.theme, 'dark');\nconst { getTheme, getFontSize } = require('./loader');\nassert.strictEqual(getFontSize(), 14);\nassert.strictEqual(getTheme(), 'dark');\n" },
    check: 'node check.js',
    solution: {
      'settings.json': '{\n  "theme": "dark",\n  "editor": {\n    "fontSize": 14\n  }\n}\n',
      'loader.js': "const settings = require('./settings.json');\n\nfunction getTheme() {\n  return settings.theme;\n}\n\nfunction getFontSize() {\n  return settings.editor.fontSize;\n}\n\nmodule.exports = { getTheme, getFontSize };\n",
    },
    commands: ['node loader.test.js'],
  },
];
