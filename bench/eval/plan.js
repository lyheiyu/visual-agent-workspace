// Experiment scope resolution, kept free of side effects so it can be unit tested.
'use strict';

const SCOPE_FLAGS = ['smoke', 'pilot', 'full'];
const SCOPE_VALUES = ['models', 'tasks', 'repeats'];

/**
 * Decides which runs an invocation may execute.
 * - A new full evaluation requires the explicit `--full` flag; no flags is an error, never an implicit 180-run plan.
 * - A resume takes kind, models, tasks and repeats from the stored manifest only. Any scope flag passed on resume is
 *   refused, so a resume can never widen (or silently change) the approved scope.
 * @param {{ flags: string[], values: Record<string,string|undefined>, config: any, allTaskIds: string[], prior?: any }} input
 */
function resolvePlan({ flags, values, config, allTaskIds, prior }) {
  const scopeGiven = [...SCOPE_FLAGS.filter((f) => flags.includes(f)), ...SCOPE_VALUES.filter((v) => values[v] !== undefined)];
  if (prior !== undefined) {
    if (!prior) throw new Error('Cannot resume: the directory has no config.json manifest.');
    if (scopeGiven.length) throw new Error(`Cannot resume with scope options (${scopeGiven.map((s) => '--' + s).join(', ')}); the stored manifest defines the scope.`);
    for (const k of ['kind', 'models', 'taskIds', 'repeats']) if (prior[k] === undefined) throw new Error(`Cannot resume: manifest lacks "${k}".`);
    return { kind: prior.kind, models: [...prior.models], taskIds: [...prior.taskIds], repeats: prior.repeats };
  }
  const kinds = SCOPE_FLAGS.filter((f) => flags.includes(f));
  if (kinds.length !== 1) throw new Error('Choose exactly one of --smoke, --pilot or --full (the full evaluation is never the default).');
  const kind = kinds[0] === 'full' ? 'eval' : kinds[0];
  const split = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const models = split(values.models ?? (kind === 'smoke' ? config.models[0] : config.models.join(',')));
  const taskIds = split(values.tasks ?? (kind === 'smoke' ? allTaskIds[0] : kind === 'pilot' ? config.pilot.tasks.join(',') : allTaskIds.join(',')));
  const repeats = Number(values.repeats ?? (kind === 'eval' ? config.repeats : 1));
  const unknown = taskIds.filter((t) => !allTaskIds.includes(t));
  if (unknown.length) throw new Error('Unknown task(s): ' + unknown.join(', '));
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('--repeats must be a positive integer.');
  return { kind, models, taskIds, repeats };
}

/** Number of runs a plan executes (2 arms each). */
const runCount = (plan) => plan.models.length * plan.taskIds.length * plan.repeats * 2;

/** Every loaded model must run with exactly the configured context; otherwise the budget is not what the plan states. */
function contextMismatch(ps, model, expected) {
  const m = ps.find((x) => x.name === model);
  if (!m) return `${model} is not loaded`;
  return m.contextLength === expected ? undefined : `${model} loaded with context ${m.contextLength}, expected ${expected}`;
}

module.exports = { resolvePlan, runCount, contextMismatch };
