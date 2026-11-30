import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { maskQuoted } from '../analysis/shellWrites';
import * as path from 'node:path';
import { AnnouncedOperation } from '../adapters/AgentAdapter';
import { analyzeFileChange } from '../analysis/changeAnalysis';
import { isInside } from '../navigation/pathSafety';
import { createUnifiedDiff, parseHunks } from '../review/unifiedDiff';
import { applyJsonEdits, JsonEdit } from '../analysis/jsonEditing';

/**
 * Shared mapping for agents with file/shell tools (OpenCode, Claude Code).
 * Pure apart from reading the current file text (to build the real diff of
 * a proposed edit BEFORE it is applied). No model involved.
 */
export interface ToolCall {
  /** Tool name as reported by the agent (any case). */
  tool: string;
  input: Record<string, unknown>;
  workspaceRoot: string;
  externalId?: string;
  /** Agent-supplied unified diff (e.g. OpenCode permission metadata), preferred when present. */
  unifiedDiff?: string;
  readText?: (absolutePath: string) => string | undefined;
}

export const TEST_COMMAND =
  /\b(pytest|py\.test|unittest|jest|vitest|mocha|(npm|pnpm|yarn)\s+(run\s+)?test|node\s+[\w./-]*test[\w./-]*\.m?[jt]s|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|ctest)\b/i;

/**
 * Commands that can destroy work or data; shown with a warning when approval is requested.
 * A command word must stand alone (`format C:` matches, `Format-Table` does not). Searched in the full text,
 * including quoted scripts, so inline deletions stay flagged.
 */
const DESTRUCTIVE_WORDS =
  /(^|[;&|(]\s*)(rm|rmdir|del|erase|rd|format|mkfs|dd|shred|truncate)(?![\w-])|\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\b|checkout\s+--\s|branch\s+-D|rebase\b|filter-branch)|\bRemove-Item\b|\bchmod\s+-R\b|\bchown\s+-R\b/i;

const NULL_TARGET = /^(\$null|nul|\/dev\/null)$/i;
/** File targets of shell output redirection outside quotes (`> f`, `>> f`, `2> f`); `=>`, `->`, `>=`, `>&1` are not. */
export function redirectionTargets(command: string): string[] {
  const text = maskQuoted(command);
  const targets: string[] = [];
  const re = /(^|[^=\-<>])>>?(?![=&>])\s*([^\s&|;<>]+)/g;
  for (let m: RegExpExecArray | null; (m = re.exec(text));) {
    const raw = command.slice(m.index + m[0].length - m[2].length, m.index + m[0].length);
    if (!NULL_TARGET.test(raw)) targets.push(raw.replace(/^["']|["']$/g, ''));
  }
  return targets;
}

/** Why a shell command is potentially destructive, or undefined. */
export function destructiveReason(command: string): string | undefined {
  const word = DESTRUCTIVE_WORDS.exec(command);
  if (word) return (word[2] ?? word[0].trim()).replace(/\s+/g, ' ');
  const targets = redirectionTargets(command);
  return targets.length ? `output redirection overwrites ${targets.join(', ')}` : undefined;
}

/** Back-compatible predicate form of destructiveReason. */
export const DESTRUCTIVE_COMMAND = { test: (command: string): boolean => destructiveReason(command) !== undefined };

/**
 * File operations a shell command performs that the content-write guard (analysis/shellWrites, which blocks
 * shell writes of file content before execution) does not block: moving, copying, deleting and creating empty
 * items. These can still run after approval, so they are announced and their on-disk effect recorded.
 */
export interface ShellFileEffect { action: 'move' | 'copy' | 'delete' | 'create'; paths: string[] }

const SHELL_FILE_COMMANDS: Record<string, ShellFileEffect['action']> = {
  'move-item': 'move', mv: 'move', move: 'move', mi: 'move', ren: 'move', rename: 'move', 'rename-item': 'move', rni: 'move',
  'copy-item': 'copy', cp: 'copy', copy: 'copy', cpi: 'copy',
  'remove-item': 'delete', rm: 'delete', del: 'delete', erase: 'delete', ri: 'delete', rd: 'delete', rmdir: 'delete', unlink: 'delete',
  'new-item': 'create', ni: 'create', mkdir: 'create', md: 'create', touch: 'create',
};
/** Named parameters whose value is a path; other `-Name value` parameters are skipped. */
const PATH_PARAMS = /^-(path|literalpath|destination|target|newname)$/i;
const VALUE_PARAMS = /^-(value|encoding|itemtype|filter|include|exclude)$/i;
/** Inline interpreter code that moves, copies or deletes files (content writes are blocked by the guard). */
const INLINE_FILE_OPS = /\b(rmSync|unlinkSync|unlink|rmdirSync|rmdir|renameSync|rename|copyFileSync|copyFile|cpSync|mkdirSync|Remove-Item|Move-Item|Copy-Item|shutil\.(?:move|copy\w*|rmtree)|os\.(?:remove|rename|replace|unlink|rmdir|makedirs|mkdir))\s*\(/;

function shellWords(segment: string): string[] {
  const words: string[] = [];
  const re = /"((?:[^"`\\]|[`\\].)*)"|'([^']*)'|(\S+)/g;
  for (let m: RegExpExecArray | null; (m = re.exec(segment));) words.push(m[1] ?? m[2] ?? m[3]);
  return words;
}

/**
 * Files a shell command visibly creates, moves, copies, deletes or writes, from its own text only. Anything whose
 * scope cannot be read from the text (wildcards, variables, inline scripts that write files) is listed under
 * `unverifiable` instead of being guessed.
 */
export function shellFileEffects(command: string): { effects: ShellFileEffect[]; unverifiable: string[] } {
  const effects: ShellFileEffect[] = [];
  const unverifiable: string[] = [];
  const blank = maskQuoted(command);
  // Split on command separators outside quotes, keeping original text per segment.
  const segments: string[] = [];
  let start = 0;
  for (let i = 0; i < blank.length; i++) {
    const two = blank.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push(command.slice(start, i)); start = i + 2; i++; }
    else if (';|\n'.includes(blank[i]) || (blank[i] === '&' && blank[i + 1] !== '1' && blank[i - 1] !== '>')) { segments.push(command.slice(start, i)); start = i + 1; }
  }
  segments.push(command.slice(start));
  for (const seg of segments) {
    const words = shellWords(seg.replace(/(^|[^=\-<>])>>?(?![=&>])\s*\S+/g, '$1'));
    if (!words.length) continue;
    const name = words[0].replace(/^&\s*/, '').toLowerCase();
    const action = SHELL_FILE_COMMANDS[name];
    if (!action) {
      if (/^(node|python3?|py|perl|ruby|deno|bun|pwsh|powershell)(\.exe)?$/.test(name) && INLINE_FILE_OPS.test(seg)) {
        unverifiable.push(`inline ${name} code moves, copies or deletes files`);
      }
      continue;
    }
    // New-Item -Value writes content: handled (blocked) by the content-write guard.
    if (action === 'create' && words.some((w) => /^-Value$/i.test(w))) continue;
    const paths: string[] = [];
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (PATH_PARAMS.test(w)) { if (words[i + 1]) paths.push(words[++i]); continue; }
      if (VALUE_PARAMS.test(w)) { i++; continue; }
      if (w.startsWith('-')) continue;
      paths.push(w);
    }
    const vague = paths.filter((p) => /[*?$]|^~/.test(p));
    if (vague.length) unverifiable.push(`${name} ${vague.join(' ')} (wildcard or variable)`);
    const exact = paths.filter((p) => !vague.includes(p));
    if (exact.length) effects.push({ action, paths: exact });
    else if (!vague.length) unverifiable.push(`${name} without a readable path`);
  }
  return { effects, unverifiable };
}

/** One approval note per file-modifying shell command; empty when none is detected. */
export function shellFileNote(command: string): string[] {
  const { effects, unverifiable } = shellFileEffects(command);
  return [
    ...effects.map((e) => `Modifies files via shell (${e.action}): ${e.paths.join(e.action === 'move' || e.action === 'copy' ? ' → ' : ', ')}`),
    ...unverifiable.map((u) => `May modify files via shell; scope cannot be verified: ${u}`),
  ];
}

/** Files the local agent must never read or modify. Patterns are matched against workspace-relative paths. */
export const SENSITIVE_PATH = /(^|\/)(\.git(\/|$)|\.env($|\.)|\.npmrc$|\.pypirc$|\.netrc$|id_(rsa|ed25519|ecdsa)|.*\.(pem|key|p12|pfx)$|.*credentials.*\.json$)/i;

export function str(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v) {
      return v;
    }
  }
  return undefined;
}

export function relPath(root: string, p: string): string {
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p);
  return root && isInside(root, abs) ? path.relative(root, abs).replace(/\\/g, '/') || '.' : abs;
}

export function insideWorkspace(root: string, p: string): boolean {
  const abs = path.isAbsolute(p) ? p : path.resolve(root, p);
  return !!root && isInside(root, abs);
}

export function isSensitive(root: string, p: string): boolean {
  return SENSITIVE_PATH.test(relPath(root, p).replace(/\\/g, '/'));
}

export function readTextSafe(p: string): string | undefined {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size < 2_000_000 ? fs.readFileSync(p, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** Content fingerprint of a path (sha1 of the bytes; size+mtime above 20 MB; "dir" for directories); undefined if absent. */
export function fileFingerprint(p: string): string | undefined {
  try {
    const st = fs.statSync(p);
    if (st.isDirectory()) return 'dir';
    if (st.size > 20_000_000) return `size:${st.size}:${st.mtimeMs}`;
    return createHash('sha1').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return undefined;
  }
}

export function mapToolCall(call: ToolCall): AnnouncedOperation {
  const t = call.tool.toLowerCase();
  const input = call.input ?? {};
  if (t === 'json_edit') {
    if (['stage', 'read', 'discard'].includes(String(input.action))) return { externalId: call.externalId, operationType: input.action === 'read' ? 'Read' : 'Analyze', description: `JSON ${input.action}: ${String(input.filePath ?? '')} (workspace unchanged)` };
    return mapToolCall({ ...call, tool: 'edit', input: { ...input, jsonEdits: input.edits } });
  }
  const root = call.workspaceRoot;
  const read = call.readText ?? readTextSafe;
  const filePath = str(input, 'filePath', 'file_path', 'path', 'notebook_path');
  const base = { externalId: call.externalId };

  if (t === 'read' || t === 'view') {
    const rel = filePath ? relPath(root, filePath) : undefined;
    return { ...base, operationType: 'Read', description: rel ? `Read ${rel}` : 'Read file', filePath: rel, lineNumber: num(input.offset) ?? 1 };
  }
  if (t === 'edit' || t === 'multiedit' || t === 'write' || t === 'patch' || t === 'notebookedit') {
    return editOperation(call, t, filePath, read);
  }
  if (t === 'bash' || t === 'shell' || t === 'powershell') {
    const command = str(input, 'command') ?? '';
    const cwd = str(input, 'workdir', 'cwd') ?? root;
    const isTest = TEST_COMMAND.test(command);
    const desc = str(input, 'description');
    return {
      ...base,
      operationType: isTest ? 'Test' : 'Execute',
      description: `${isTest ? 'Run tests' : 'Run'}: ${command}`,
      rationale: desc,
      command: { command, workingDirectory: cwd },
    };
  }
  if (t === 'grep' || t === 'glob' || t === 'list' || t === 'ls' || t === 'find' || t === 'codesearch') {
    const pattern = str(input, 'pattern', 'query', 'glob');
    const where = filePath ? ` in ${relPath(root, filePath)}` : '';
    return { ...base, operationType: 'Read', description: t === 'list' || t === 'ls' ? `List files${where}` : `Search${pattern ? ` for "${pattern}"` : ''}${where}` };
  }
  if (t === 'webfetch' || t === 'websearch') {
    return { ...base, operationType: 'Read', description: `Web: ${str(input, 'url', 'query') ?? ''}`.trim() };
  }
  if (t === 'todowrite' || t === 'todoread') {
    return { ...base, operationType: 'Analyze', description: 'Update task list' };
  }
  if (t === 'task' || t === 'agent') {
    return { ...base, operationType: 'Analyze', description: `Sub-agent: ${str(input, 'description', 'prompt') ?? ''}`.slice(0, 160) };
  }
  return { ...base, operationType: 'Execute', description: `Tool ${call.tool}` };
}

function editOperation(call: ToolCall, t: string, filePath: string | undefined, read: (p: string) => string | undefined): AnnouncedOperation {
  const root = call.workspaceRoot;
  const input = call.input ?? {};
  if (!filePath) {
    return { externalId: call.externalId, operationType: 'Edit', description: `Edit (${call.tool}): file not specified` };
  }
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
  const rel = relPath(root, filePath);
  const original = read(abs);
  let diff = call.unifiedDiff && parseHunks(call.unifiedDiff).length ? call.unifiedDiff : undefined;
  let kind: 'add' | 'update' = original === undefined ? 'add' : 'update';
  let note: string | undefined;
  if (!diff) {
    let proposed: string | undefined;
    if (t === 'write') {
      proposed = str(input, 'content') ?? '';
    } else if (Array.isArray(input.jsonEdits)) {
      const result = applyJsonEdits(original ?? '', input.jsonEdits as JsonEdit[]);
      note = result.errors.length ? result.errors.join(' ') : `Applied ${result.changed} structured JSON edit(s) by path or object ID.`;
      proposed = result.text;
    } else if (t === 'edit' || t === 'multiedit') {
      const edits =
        t === 'multiedit' && Array.isArray(input.edits)
          ? (input.edits as Array<Record<string, unknown>>)
          : [input];
      proposed = original ?? '';
      for (const e of edits) {
        const oldS = str(e, 'oldString', 'old_string') ?? '';
        const newS = typeof e.newString === 'string' ? e.newString : typeof e.new_string === 'string' ? e.new_string : '';
        const all = e.replaceAll === true || e.replace_all === true;
        if (oldS === '' && original === undefined) {
          proposed = newS;
          continue;
        }
        // Agents send "\n" line breaks; on CRLF files the runtime converts them to the file's line endings.
        const current: string = proposed ?? '';
        const crlf: boolean = !current.includes(oldS) && current.includes('\r\n') && !oldS.includes('\r');
        const from: string = crlf ? oldS.replace(/\n/g, '\r\n') : oldS;
        const to: string = crlf ? newS.replace(/\r?\n/g, '\r\n') : newS;
        if (!proposed.includes(from)) {
          note = 'The exact text to replace is not in the current file. If the agent runtime matches it tolerantly, its actual change is shown when it asks for approval; otherwise the edit fails.';
          proposed = undefined;
          break;
        }
        proposed = all ? proposed.split(from).join(to) : proposed.replace(from, () => to);
      }
    }
    if (proposed !== undefined) {
      diff = createUnifiedDiff(original ?? '', proposed) ?? undefined;
    }
    if (original === undefined) {
      kind = 'add';
    }
  }
  const analysis = diff ? analyzeFileChange(rel, original, diff, kind) : undefined;
  const fns = (analysis?.functions ?? []).filter((f) => f.kind !== 'class');
  const stats = diff ? countLines(diff) : undefined;
  return {
    externalId: call.externalId,
    operationType: 'Edit',
    description: `${kind === 'add' ? 'Create' : 'Edit'} ${rel}${fns.length === 1 ? ` › ${fns[0].name}()` : fns.length > 1 ? ` › ${fns.length} functions` : ''}${stats ? ` (+${stats.added} −${stats.removed})` : ''}`,
    rationale: note ?? 'Diff computed from the agent tool input against the current file (before it is applied).',
    filePath: rel,
    functionName: fns.length === 1 ? fns[0].name : undefined,
    lineNumber: analysis?.ranges[0]?.startLine,
    changes: diff ? [{ filePath: rel, unifiedDiff: diff, changeKind: kind, functionName: fns.length === 1 ? fns[0].name : undefined }] : undefined,
    changedRanges: analysis?.ranges,
    affectedFunctions: analysis?.functions,
  };
}

function countLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of parseHunks(diff)) {
    for (const l of h.lines) {
      if (l[0] === '+') added++;
      else if (l[0] === '-') removed++;
    }
  }
  return { added, removed };
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}
