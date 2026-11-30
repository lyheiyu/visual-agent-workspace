import { Evidence } from './evidenceLedger';

/**
 * Passive progress monitor (deterministic, no model calls, never interrupts). Separates three things:
 *   activity          – every finished tool call;
 *   new evidence      – the evidence ledger gained an entry or an entry's content changed (a new read, a changed
 *                       command result, a new failure cause, an edit). An unchanged repeat only raises a count;
 *   verified progress – a failure resolved by an identical re-run, or a check command passing after the latest
 *                       edit. Edits alone are evidence, not progress; requirements are never invented here.
 * Signals are reported once per streak and reset by new evidence (stall) or verified progress (no progress).
 */
export type ProgressSignalKind = 'no-new-evidence' | 'no-verified-progress' | 'repeated-investigation';

export interface ProgressSignal { kind: ProgressSignalKind; message: string; actions: number }

export interface ProgressThresholds {
  /** Consecutive actions without new evidence. */
  stallActions: number;
  /** Actions since the last verified progress (or since the start). */
  noProgressActions: number;
  /** Times the same unchanged read or the same search is repeated. */
  repeats: number;
}

export const DEFAULT_THRESHOLDS: ProgressThresholds = { stallActions: 8, noProgressActions: 30, repeats: 3 };

export interface ProgressSummary {
  actions: number;
  evidenceActions: number;
  verifiedProgress: number;
  /** Actions since new evidence / since verified progress. */
  sinceEvidence: number;
  sinceProgress: number;
  lastProgress?: string;
  signals: ProgressSignalKind[];
}

const fingerprint = (e: Evidence) => [e.status, e.detail ?? '', e.cause ?? '', e.version ?? '', e.summary].join('|');

export class ProgressMonitor {
  private previous = new Map<string, string>();
  private counts = new Map<string, number>();
  private readonly sameReads = new Map<string, number>();
  private actions = 0;
  private evidenceActions = 0;
  private verified = 0;
  private lastEvidenceAt = 0;
  private lastProgressAt = 0;
  private lastProgress: string | undefined;
  private readonly searches = new Map<string, number>();
  private readonly reported = new Set<string>();
  private readonly signalsSeen: ProgressSignalKind[] = [];

  constructor(private readonly t: ProgressThresholds = DEFAULT_THRESHOLDS) {}

  /**
   * One finished tool call. `entries` is the ledger snapshot after it; `search` is a stable signature for
   * search/list tools (their results are not ledger evidence, but repeating one is repeated investigation).
   */
  step(entries: Evidence[], search?: string): ProgressSignal[] {
    this.actions++;
    const current = new Map(entries.map((e) => [e.key, fingerprint(e)]));
    const changed = entries.filter((e) => this.previous.get(e.key) !== current.get(e.key));
    // Reads of the same unchanged content: a changed fingerprint restarts the count.
    let repeatedRead: { summary: string; key: string; times: number } | undefined;
    for (const e of entries) {
      if (e.kind !== 'read' || e.count <= (this.counts.get(e.key) ?? 0)) continue;
      const times = this.previous.get(e.key) === current.get(e.key) ? (this.sameReads.get(e.key) ?? 1) + 1 : 1;
      this.sameReads.set(e.key, times);
      if (e.status === 'observed' && times >= this.t.repeats) repeatedRead = { summary: e.summary, key: e.key, times };
    }
    this.counts = new Map(entries.map((e) => [e.key, e.count]));
    const progress = changed.filter((e) =>
      (e.kind === 'failure' && e.status === 'resolved' && this.previous.has(e.key)) ||
      (e.kind === 'command' && e.validation && e.status === 'observed' && !entries.some((x) => x.kind === 'edit' && x.seq > e.seq)));
    this.previous = current;
    const out: ProgressSignal[] = [];
    if (changed.length) {
      this.evidenceActions++;
      this.lastEvidenceAt = this.actions;
      this.reported.delete('no-new-evidence');
    }
    if (progress.length) {
      this.verified++; // one action is at most one verified step (a passing re-run both resolves and checks)
      this.lastProgressAt = this.actions;
      this.lastProgress = progress.map((e) => (e.kind === 'failure' ? `resolved ${e.summary}` : `check passed ${e.summary}`)).join('; ');
      this.reported.delete('no-verified-progress');
    }
    const sinceEvidence = this.actions - this.lastEvidenceAt;
    const sinceProgress = this.actions - this.lastProgressAt;
    if (sinceEvidence >= this.t.stallActions) {
      out.push(...this.signal('no-new-evidence', `${sinceEvidence} consecutive actions produced no new evidence (only repeats of unchanged reads, commands or results).`, sinceEvidence));
    }
    if (sinceProgress >= this.t.noProgressActions) {
      out.push(...this.signal('no-verified-progress', `${sinceProgress} actions without verified progress (no resolved failure or passing check after the latest edit)${this.lastProgress ? `; last: ${this.lastProgress}` : ''}.`, sinceProgress));
    }
    if (repeatedRead) out.push(...this.signal(`repeated-investigation:${repeatedRead.key}`, `${repeatedRead.summary} was read ${repeatedRead.times} times without changing; its content is already in the earlier results.`, repeatedRead.times));
    if (search) {
      const n = (this.searches.get(search) ?? 0) + 1;
      this.searches.set(search, n);
      if (n >= this.t.repeats) out.push(...this.signal(`repeated-investigation:${search}`, `The same search was run ${n} times: ${search.slice(0, 120)}.`, n));
    }
    return out;
  }

  /** One concise line for the context capsule and the turn record. */
  summary(): ProgressSummary {
    return { actions: this.actions, evidenceActions: this.evidenceActions, verifiedProgress: this.verified,
      sinceEvidence: this.actions - this.lastEvidenceAt, sinceProgress: this.actions - this.lastProgressAt, lastProgress: this.lastProgress, signals: [...new Set(this.signalsSeen)] };
  }

  line(): string | undefined {
    if (!this.actions) return undefined;
    const s = this.summary();
    return `PROGRESS (recorded, not a completion judgement): ${s.actions} actions, ${s.evidenceActions} with new evidence, ` +
      `${s.verifiedProgress} verified (resolved failures or passing checks)${s.lastProgress ? `; last: ${s.lastProgress}` : ''}` +
      `${s.sinceEvidence >= this.t.stallActions ? `; the last ${s.sinceEvidence} actions added no new evidence` : ''}.`;
  }

  private signal(key: string, message: string, actions: number): ProgressSignal[] {
    if (this.reported.has(key)) return [];
    this.reported.add(key);
    const kind = key.split(':')[0] as ProgressSignalKind;
    this.signalsSeen.push(kind);
    return [{ kind, message, actions }];
  }
}
