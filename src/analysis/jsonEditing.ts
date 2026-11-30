import * as path from 'node:path';

export type JsonEdit = {
  path?: string;
  objectId?: string | number;
  idField?: string;
  field?: string;
  value: unknown;
};

export type JsonEditResult = { text?: string; errors: string[]; changed: number };

function tokens(pointer: string): string[] {
  if (!pointer || pointer === '$') return [];
  const raw = pointer.startsWith('$') ? pointer.slice(1) : pointer;
  return raw.split('/').filter(Boolean).map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~').replace(/^\./, ''));
}

function locate(root: unknown, pointer: string): { parent: Record<string, unknown> | unknown[]; key: string } | undefined {
  const parts = tokens(pointer);
  if (!parts.length) return undefined;
  let current: any = root;
  for (const part of parts.slice(0, -1)) {
    if (current === null || typeof current !== 'object' || !(part in current)) return undefined;
    current = current[part];
  }
  if (current === null || typeof current !== 'object') return undefined;
  return { parent: current, key: parts.at(-1)! };
}

/** Apply deterministic JSON pointer or object-id edits without string replacement. */
export function applyJsonEdits(before: string, edits: JsonEdit[], indent = 2): JsonEditResult {
  let root: any;
  try { root = JSON.parse(before); } catch (error) { return { errors: [`Invalid JSON before editing: ${String(error)}. Field edits need valid JSON; repair the syntax with a focused text edit first.`], changed: 0 }; }
  const errors: string[] = [];
  let changed = 0;
  for (const edit of edits) {
    let pointer = edit.path;
    if (!pointer && edit.objectId !== undefined) {
      const idField = edit.idField ?? 'id';
      const collection = Array.isArray(root) ? root : Object.values(root).find((value) => Array.isArray(value));
      const index = Array.isArray(collection) ? collection.findIndex((item) => item && typeof item === 'object' && String((item as any)[idField]) === String(edit.objectId)) : -1;
      if (index < 0) { errors.push(`Object ${idField}=${String(edit.objectId)} was not found; no edit applied.`); continue; }
      const collectionKey = !Array.isArray(root) && root && typeof root === 'object'
        ? Object.keys(root).find((key) => (root as any)[key] === collection) : undefined;
      pointer = `${collectionKey ? `/${collectionKey}` : ''}/${index}${edit.field ? `/${edit.field}` : ''}`;
    }
    if (!pointer) { errors.push('JSON edit needs a path or objectId.'); continue; }
    const target = locate(root, pointer);
    if (!target || (Array.isArray(target.parent) && !(target.key in target.parent))) { errors.push(`JSON path ${pointer} was not found; no edit applied.`); continue; }
    (target.parent as any)[target.key] = edit.field && edit.objectId !== undefined ? edit.value : edit.value;
    changed++;
  }
  if (errors.length) return { errors, changed };
  return { text: JSON.stringify(root, null, indent) + '\n', errors, changed };
}

/** Structural guard used before approval: syntax, top-level loss, IDs and references. */
export function validateJsonCandidate(file: string, before: string, after: string): string[] {
  if (path.extname(file).toLowerCase() !== '.json') return [];
  let oldValue: any; let nextValue: any;
  let originalError: unknown;
  try { oldValue = JSON.parse(before); } catch (error) { originalError = error; }
  try { nextValue = JSON.parse(after); } catch (error) {
    return [originalError ? `Original JSON is invalid and the edit does not make it valid: ${String(error)}` : `New JSON is invalid: ${String(error)}`];
  }
  if (originalError) {
    // A repair: no structural comparison is possible, so compare property names in the text instead.
    const names = (text: string) => (text.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []).length;
    const lost = names(before) - names(after);
    return lost > 0
      ? [`JSON repair lost ${lost} propert${lost === 1 ? 'y' : 'ies'} compared with the invalid original; deletions require an explicit request.`]
      : [`Repairs invalid JSON (original: ${String(originalError).slice(0, 120)}); the result parses. Check that no content changed beyond the repair.`];
  }
  const issues: string[] = [];
  if (oldValue && nextValue && typeof oldValue === 'object' && typeof nextValue === 'object' && !Array.isArray(oldValue) && !Array.isArray(nextValue)) {
    for (const key of Object.keys(oldValue)) if (!(key in nextValue)) issues.push(`Top-level JSON property removed unexpectedly: ${key}`);
  }
  const arrays = (value: any): any[][] => Array.isArray(value) ? [value] : value && typeof value === 'object' ? Object.values(value).filter(Array.isArray) as any[][] : [];
  for (const oldArray of arrays(oldValue)) {
    const nextArray = arrays(nextValue).find((candidate) => candidate.length >= oldArray.length || candidate.some((item) => item && typeof item === 'object' && oldArray.some((old) => old?.id === item.id)));
    if (!nextArray) continue;
    if (nextArray.length < oldArray.length) issues.push(`JSON array lost ${oldArray.length - nextArray.length} object(s); deletions require an explicit request.`);
    const ids = nextArray.map((item) => item?.id).filter((id) => id !== undefined);
    if (new Set(ids.map(String)).size !== ids.length) issues.push('JSON array contains duplicate object IDs.');
  }
  return issues;
}
