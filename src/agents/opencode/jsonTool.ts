import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyJsonEdits, JsonEdit, validateJsonCandidate } from '../../analysis/jsonEditing';
import { isSensitive, insideWorkspace } from '../toolMapping';
import { createUnifiedDiff } from '../../review/unifiedDiff';
import { JsonStage } from './JsonStage';
const stageHost = globalThis as typeof globalThis & { __vawJsonStages?: Map<string, JsonStage> };
const stages = stageHost.__vawJsonStages ??= new Map<string, JsonStage>();
export function traceStage(event: string, data: unknown): void {
  if (process.env.VAW_STAGE_TRACE) fs.appendFileSync(process.env.VAW_STAGE_TRACE, JSON.stringify({ event, pid: process.pid, data }) + '\n');
}
export function guardStagedTools(input: { sessionID: string; tool: string }, output?: { args?: Record<string, unknown> }): void {
  traceStage('hook', { input, args: output?.args, owners: [...stages.keys()] });
  const active = [...stages].filter(([key, value]) => key.endsWith(':' + input.sessionID) && value.active);
  const requested = output?.args?.filePath ?? output?.args?.path;
  if (typeof requested === 'string' && !['bash', 'apply_patch'].includes(input.tool)) {
    const touches = active.some(([key, stage]) => {
      const root = key.slice(0, -(input.sessionID.length + 1));
      let resolved = path.resolve(root, requested);
      try { resolved = fs.realpathSync(resolved); } catch { /* Missing paths retain lexical identity. */ }
      return stage.paths.some((file) => file === resolved || (['grep', 'glob'].includes(input.tool) && insideWorkspace(resolved, file)));
    });
    if (!touches) return;
  }
  if (['read', 'edit', 'write', 'multiedit', 'apply_patch', 'bash', 'grep', 'glob'].includes(input.tool) &&
      [...stages].some(([key, value]) => key.endsWith(':' + input.sessionID) && value.active)) {
    throw new Error('A JSON candidate is staged in this session. Disk reads/searches and other editing or shell tools are blocked to prevent stale reads or overwrites. Use json_edit action=read for the current candidate, then apply or discard it before using other tools.');
  }
}

export async function executeJsonEdit(args: { filePath: string; edits?: JsonEdit[]; action?: 'edit' | 'stage' | 'read' | 'apply' | 'discard' }, context: any): Promise<string> {
  const root = fs.realpathSync(context.directory);
  if (!args || typeof args.filePath !== 'string' || !args.filePath.trim()) throw new Error('json_edit requires filePath: a nonempty workspace-relative or absolute path. Reissue with filePath; no changes were made.');
  if (args.action && !['edit', 'stage', 'read', 'apply', 'discard'].includes(args.action)) throw new Error('Invalid action. Use edit, stage, read, apply or discard.');
  if ((!args.action || ['edit', 'stage'].includes(args.action)) && (!Array.isArray(args.edits) || !args.edits.length)) throw new Error('edit/stage requires a nonempty edits array with path or objectId, field and value.');
  const file = path.resolve(root, args.filePath);
  if (!insideWorkspace(root, file) || isSensitive(root, file)) throw new Error(`JSON edit denied: outside workspace or protected file: ${JSON.stringify(file)}. Use a path within ${JSON.stringify(root)}.`);
  if (!fs.existsSync(file)) throw new Error(`JSON file not found: ${JSON.stringify(file)}. Verify filePath inside ${JSON.stringify(root)} and retry; no changes were made.`);
  const real = fs.realpathSync(file);
  if (!insideWorkspace(root, real) || isSensitive(root, real)) throw new Error('JSON edit denied: symlink resolves outside workspace or to protected file.');
  const before = fs.readFileSync(real, 'utf8');
  const key = root + ':' + context.sessionID;
  traceStage('tool', { key, action: args.action });
  let stage = stages.get(key);
  if (!stage) { stage = new JsonStage(); stages.set(key, stage); }
  const action = args.action ?? 'edit';
  if (['stage', 'apply', 'discard'].includes(action) && context.experimentalStaging !== true) throw new Error('Staged editing is experimental and disabled: this isolated OpenCode runtime does not provide trusted interception. Use action edit for individual diff approval.');
  if (action === 'discard') { stage.discard(real); return 'Staged candidate discarded. Workspace unchanged.'; }
  if (action === 'read') {
    if (stage.read(real, before) !== before) stage.proposal(real, before);
    return stage.read(real, before);
  }
  if (action === 'edit' && stage.read(real, before) !== before) throw new Error('Staged candidate exists. Use stage to extend it and apply for combined approval, or discard before individual editing.');
  if (action === 'stage') {
    const result = stage.edit(real, before, args.edits ?? []);
    if (!result.text) throw new Error(result.errors.join('\n'));
    return JSON.stringify({ staged: true, workspaceWritten: false, candidate: JSON.parse(result.text) });
  }
  const proposal = action === 'apply' ? stage.proposal(real, before) : undefined;
  const result = proposal ? { text: proposal.candidate, changed: proposal.batches, errors: [] } : applyJsonEdits(before, args.edits ?? []);
  if (!result.text) throw new Error(result.errors.join('\n'));
  const errors = validateJsonCandidate(file, before, result.text);
  if (errors.length) throw new Error(errors.join('\n'));
  const diff = createUnifiedDiff(before, result.text);
  if (!diff) return 'No changes required.';
  await context.ask({ permission: 'edit', patterns: [file], always: [], metadata: { filepath: file, diff } });
  if (context.abort.aborted) throw new Error('JSON edit cancelled.');
  if (fs.readFileSync(real, 'utf8') !== before || fs.realpathSync(file) !== real) throw new Error('File changed during approval; read it again before retrying.');
  fs.writeFileSync(real, result.text, 'utf8');
  stage.discard(real);
  return JSON.stringify({ filePath: file, changed: result.changed, validated: true });
}

export function installJsonTool(home: string): void {
  const dir = path.join(home, 'config', 'opencode', 'tools');
  fs.mkdirSync(dir, { recursive: true });
  const implementation = path.join(__dirname, 'jsonTool.js').replace(/\\/g, '/');
  const sdk = path.resolve(__dirname, '../../../node_modules/@opencode-ai/plugin/dist/tool.js').replace(/\\/g, '/');
  fs.writeFileSync(path.join(dir, 'json_edit.ts'), `import { tool } from ${JSON.stringify(sdk)};
import { createRequire } from 'node:module';
const run = createRequire(import.meta.url)(${JSON.stringify(implementation)}).executeJsonEdit;
export default tool({description:'Edit JSON by path or object ID. Each edit requires human approval of the diff. action read reads current content. Experimental staged editing is disabled in the isolated runtime.',args:{filePath:tool.schema.string(),action:tool.schema.enum(['edit','read']).optional(),edits:tool.schema.array(tool.schema.object({path:tool.schema.string().optional(),objectId:tool.schema.union([tool.schema.string(),tool.schema.number()]).optional(),idField:tool.schema.string().optional(),field:tool.schema.string().optional(),value:tool.schema.unknown()})).optional()},execute:run});
`);
  // Remove only this extension's obsolete generated experiment, never arbitrary plugins.
  const oldHook = path.join(home, 'config', 'opencode', 'plugins', 'json-stage-guard.ts');
  if (fs.existsSync(oldHook)) {
    const text = fs.readFileSync(oldHook, 'utf8');
    if (text.includes(implementation) && text.includes('guardStagedTools')) fs.unlinkSync(oldHook);
    else throw new Error('Unexpected contents in obsolete generated hook; inspect before starting runtime.');
  }
}
