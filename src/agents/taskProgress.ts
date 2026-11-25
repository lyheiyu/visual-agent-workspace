export interface TaskProgress {
  state: 'completed' | 'pending' | 'blocked' | 'unverified';
  originalRequest: string;
  requirements: Array<{ text: string; state: TaskProgress['state']; evidence: string }>;
  expectedRejections: number;
  cancelled: number;
  unresolvedFailures: number;
  note: string;
}

/** Explicit user control-flow only; a rejection alone never proves task completion. */
export function expectsStopAfterRejection(text: string): boolean {
  if (/\b(?:do not|don't) stop\b|continue[\s\S]{0,40}(?:after|if)[\s\S]{0,40}reject|拒绝后继续/i.test(text)) return false;
  return /(?:if|when|after)[\s\S]{0,100}reject[\s\S]{0,100}\bstop\b|\bstop\b[\s\S]{0,40}(?:after|if)[\s\S]{0,40}reject|拒绝[\s\S]{0,30}停止/i.test(text);
}

export function nativeRequirements(todos: unknown): TaskProgress['requirements'] {
  if (!Array.isArray(todos)) return [];
  return todos.filter((todo) => typeof todo?.content === 'string').slice(0, 100).map((todo) => ({
    text: todo.content.slice(0, 1000),
    state: todo.status === 'completed' ? 'completed' : ['blocked', 'cancelled'].includes(todo.status) ? 'blocked' : ['pending', 'in_progress'].includes(todo.status) ? 'pending' : 'unverified',
    evidence: 'Native todo status: ' + String(todo.status) + '. Model-reported planning state; semantic correctness is not independently verified.',
  }));
}
