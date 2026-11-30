import type { PromptAttachment } from '../agents/attachments';
import { randomUUID } from 'node:crypto';
import {
  AdapterCapabilities,
  AgentAdapter,
  AgentTaskContext,
  AnnouncedOperation,
  AnyAgentAdapter,
  isStreamingAdapter,
  OperationCompletion,
  OperationDecision,
  OperationRequest,
  OperationSink,
  StreamingAgentAdapter,
  StreamingRunResult,
} from '../adapters/AgentAdapter';
import { EventRecorder } from '../recorder/EventRecorder';
import { contextCapabilities } from '../agents/contextManagement';
import { buildTaskSummary } from '../recorder/summary';
import { AgentOperation, ProposedChangeContent, TaskStatus, TERMINAL_STATUSES } from '../types/events';
import { Emitter } from '../util/emitter';
import { describeCommand } from '../analysis/commandInfo';
import { describeShellWrites, detectShellWrites, shellWriteBlockMessage } from '../analysis/shellWrites';
import { classifyFailure, failureExcerpt, RetryTracker } from '../agents/toolFailures';
import { EvidenceLedger, observationsFromOperations } from '../agents/evidenceLedger';
import { ProgressMonitor } from '../agents/progressMonitor';
import { failureDespiteExitZero } from '../agents/toolFailures';
import { fileFingerprint } from '../agents/toolMapping';
import { verificationReport, verifyCompletion } from '../agents/completionVerification';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Decides whether an operation must be approved by the user before it runs. */
export type ApprovalPolicy = (request: OperationRequest) => boolean;

/** Default: any operation that changes code requires approval. */
export const defaultApprovalPolicy: ApprovalPolicy = (r) => r.operationType === 'Edit' || !!r.change;

/** Edits and command execution require approval. */
export const strictApprovalPolicy: ApprovalPolicy = (r) =>
  defaultApprovalPolicy(r) || !!r.command || r.operationType === 'Execute' || r.operationType === 'Test';

export interface ControllerOptions {
  /** Delay between operations (read on every step so settings apply live). */
  stepDelayMs: () => number;
  approvalPolicy?: () => ApprovalPolicy;
  workspaceRoot: () => string;
  log?: (message: string) => void;
}

export interface ControllerSnapshot {
  taskId?: string;
  /** 'Idle' before the first task; otherwise the current/last task status. */
  taskStatus: TaskStatus | 'Idle';
  paused: boolean;
  /** First operation awaiting an approve/reject decision. */
  awaitingApprovalFor?: string;
  /** All operations awaiting a decision, oldest first. */
  pendingApprovals: string[];
  currentOperationId?: string;
  adapterName: string;
  adapterId: string;
  simulated: boolean;
  capabilities: AdapterCapabilities;
  /** Enforced boundary of the current adapter (streaming adapters only). */
  boundary?: string;
  /** Multi-turn session idle and waiting for the next instruction. */
  awaitingInput: boolean;
  progress?: { phase: 'thinking' | 'answering' | 'tool'; characters: number };
  /** File change still being generated (display only; tail of the streamed content). */
  preview?: { tool: string; filePath?: string; text: string; characters: number };
}

type DispatchOutcome = 'completed' | 'failed' | 'rejected' | 'cancelled';

const MOCK_CAPABILITIES: AdapterCapabilities = { pause: true, interrupt: true, steer: false };
const MAX_INSTRUCTION_CHARS = 4000;

/**
 * Agent Controller: the execution state machine.
 *
 * Pull adapters (mock): every operation follows Propose → Inspect →
 * Approve/Reject → Execute → Record → Review, and the controller is the only
 * component that calls `execute()`.
 *
 * Streaming adapters (Codex): the agent decides what to run. The controller
 * records what it reports and, when the agent asks for approval, holds the
 * agent until the user decides. Operations the agent did not ask about are
 * recorded as observed-only (enforcement: 'none').
 *
 * Invariants:
 * - At most one task runs at a time.
 * - Pause only stops new dispatch, and only where the adapter supports it.
 * - Stop cancels every pending decision, interrupts/aborts the running work,
 *   prevents further dispatch, and always ends the task as 'Stopped'.
 * - approve()/reject() only succeed for operations actually pending.
 */
export class AgentController {
  /**
   * Observation only: classifies failed Read/Edit/Execute/Test operations from their actual results
   * and notes execution loops. Native recovery is untouched; the local adapter does its own (it can
   * also steer the model). No model calls.
   */
  private observeOutcome(taskId: string, id: string, c: OperationCompletion): void {
    const op = this.recorder.getOperation(id);
    const provider = this.recorder.getTask(taskId)?.session?.provider;
    if (!op || provider === 'local' || !['Read', 'Edit', 'Execute', 'Test'].includes(op.operationType)) return;
    let tracker = this.retryTrackers.get(taskId);
    if (!tracker) this.retryTrackers.set(taskId, tracker = new RetryTracker());
    const kind = op.operationType === 'Test' ? 'Execute' : op.operationType;
    if (c.outcome === 'Completed') {
      tracker.touch(op.filePath, op.operationType === 'Edit');
      tracker.succeed(kind, op.filePath);
      return;
    }
    if (c.outcome !== 'Failed') return; // rejections/cancellations are user decisions
    const output = c.command?.stdout ?? '';
    const failure = classifyFailure(`${c.resultSummary ?? ''}\n${output}`, c.command?.exitCode);
    const verdict = tracker.fail(kind, failure.category, op.filePath);
    const excerpt = failureExcerpt(output);
    this.recorder.recordExecution(taskId, 'tool.failure', { operationId: id, kind, target: op.filePath, category: failure.category, attempt: verdict.attempt,
      meaningfulRetry: verdict.meaningfulRetry, loop: verdict.loop, advice: failure.advice, source: 'observed only; native recovery not altered' });
    this.recorder.addNote(id, 'controller', `${failure.category}: ${failure.advice}${excerpt ? ' Output: ' + excerpt : ''}${verdict.loop
      ? ` Repeated ${verdict.attempt}× without a file change or re-read in between (possible loop).` : verdict.meaningfulRetry ? ' Retried after a state change.' : ''}`);
  }

  /**
   * Observation only for runtimes that own their planning and recovery (Codex, Claude Code): checks the
   * user's requirements against recorded operations and notes gaps once per turn. The local adapter runs
   * the same verifier itself (it can also give feedback). No model calls; native behaviour unchanged.
   */
  private verifyTurn(taskId: string): void {
    const task = this.recorder.getTask(taskId);
    if (!task || !task.session || task.session.provider === 'local') return;
    const ops = this.recorder.getOperations(taskId);
    const root = task.workspaceRoot ?? this.options.workspaceRoot();
    const reply = [...ops].reverse().find((o) => o.operationType === 'Analyze' && /^(Codex|Claude|Agent)\b|^Local agent:/.test(o.description) && o.resultSummary)?.resultSummary
      ?? [...(task.messages ?? [])].reverse().find((m) => m.role === 'assistant')?.text;
    const v = verifyCompletion({
      instructions: [task.description, ...(task.messages ?? []).filter((m) => m.role === 'user').map((m) => m.text)],
      commands: ops.filter((o) => o.command && TERMINAL_STATUSES.has(o.status)).map((o) => ({ command: o.command!.command, exitCode: o.command!.exitCode, seq: o.sequenceNumber,
        ok: o.status === 'Completed' && (o.command!.exitCode === undefined || o.command!.exitCode === 0) && !failureDespiteExitZero(o.command!.stdout), rejected: o.status === 'Rejected' || o.status === 'Cancelled' })),
      changes: ops.filter((o) => o.operationType === 'Edit' && o.status === 'Completed' && o.filePath).map((o) => ({ file: o.filePath!, seq: o.sequenceNumber })),
      exists: (file) => !!root && fs.existsSync(path.resolve(root, file)),
      readText: (file) => { try { return root ? fs.readFileSync(path.resolve(root, file), 'utf8') : undefined; } catch { return undefined; } },
      reply,
    });
    this.recorder.recordExecution(taskId, 'task.verification', { ...v, source: 'observed only; native execution unchanged' });
    // Same evidence ledger as the local agent, from recorded operations; recorded only (native context untouched).
    const ledger = new EvidenceLedger((file) => (root ? fileFingerprint(path.resolve(root, file)) : undefined));
    // Activity vs new evidence vs verified progress, replayed from the recorded operations (passive, recorded only).
    const progress = new ProgressMonitor();
    const signals: unknown[] = [];
    for (const o of observationsFromOperations(ops)) {
      ledger.observe(o);
      signals.push(...progress.step(ledger.snapshot()).map((s) => ({ ...s, seq: o.seq })));
    }
    this.recorder.recordExecution(taskId, 'progress.summary', { ...progress.summary(), signals, unsupportedClaims: v.unsupportedClaims.length, source: 'observed only; replayed from recorded operations' });
    if (v.claimsCompletion) ledger.observe({ kind: 'claim', ok: true, seq: ops.length ? Math.max(...ops.map((o) => o.sequenceNumber)) : 0, text: reply ?? '' });
    const entries = ledger.snapshot();
    if (entries.length) this.recorder.recordExecution(taskId, 'evidence.ledger', { entries: entries.slice(0, 80), total: entries.length, source: 'observed only; not injected (native context management unchanged)' });
    const gaps = verificationReport({ ...v, requirements: v.requirements.filter((r) => !(r.kind === 'command' && r.status === 'blocked')) });
    if (!gaps.length) return;
    const id = this.recorder.recordOperation(taskId, { source: 'controller', simulated: false, operationType: 'Analyze', description: 'Completion check: evidence gaps',
      requiresApproval: false, enforcement: 'none' }).operationId;
    this.recorder.updateOperation(id, { status: 'Running' }, { actor: 'controller' });
    this.recorder.updateOperation(id, { status: 'Completed', resultSummary: gaps.map((g) => '- ' + g).join('\n') }, { actor: 'controller', note: 'Deterministic check of recorded evidence' });
  }

  private readonly stateEmitter = new Emitter<ControllerSnapshot>();
  readonly onDidChangeState = this.stateEmitter.event;
  private readonly sessionEmitter = new Emitter<SessionEvent>();
  /** Native session lifecycle and provider-reported usage (diagnostics; no model calls). */
  readonly onDidSessionEvent = this.sessionEmitter.event;
  private readonly changeEmitter = new Emitter<ProposedChangeContent>();
  /** Fired with full change content (for the review UI). Never persisted. */
  readonly onDidProposeChange = this.changeEmitter.event;

  private adapter: AnyAgentAdapter;
  /** Per-task retry/loop observation for runtimes that own their recovery (Codex, Claude Code). */
  private readonly retryTrackers = new Map<string, RetryTracker>();
  private taskId: string | undefined;
  private taskStatus: TaskStatus | 'Idle' = 'Idle';
  private paused = false;
  private stopRequested = false;
  private currentOperationId: string | undefined;
  private readonly pendingDecisions = new Map<string, (d: OperationDecision, reason?: string) => void>();
  private resumeWaiters: Array<() => void> = [];
  private sleepers = new Set<() => void>();
  private abort: AbortController | undefined;
  private runPromise: Promise<void> | undefined;
  private awaitingInput = false;
  private progress: ControllerSnapshot['progress'];
  private progressEmittedAt = 0;
  private preview: ControllerSnapshot['preview'];
  private previewEmittedAt = 0;
  private previewTimer: NodeJS.Timeout | undefined;

  constructor(
    defaultAdapter: AgentAdapter,
    private readonly recorder: EventRecorder,
    private readonly options: ControllerOptions,
  ) {
    this.adapter = defaultAdapter;
  }

  // -------------------------------------------------------------- queries

  get isActive(): boolean {
    return this.taskStatus === 'Running';
  }

  getSnapshot(): ControllerSnapshot {
    const pending = [...this.pendingDecisions.keys()];
    const streaming = isStreamingAdapter(this.adapter);
    return {
      taskId: this.taskId,
      taskStatus: this.taskStatus,
      paused: this.paused,
      awaitingApprovalFor: pending[0],
      pendingApprovals: pending,
      currentOperationId: this.currentOperationId,
      adapterName: this.adapter.displayName,
      adapterId: this.adapter.id,
      simulated: this.adapter.simulated,
      capabilities: streaming ? (this.adapter as StreamingAgentAdapter).capabilities : MOCK_CAPABILITIES,
      boundary: streaming ? (this.adapter as StreamingAgentAdapter).boundary : undefined,
      awaitingInput: this.isActive && this.awaitingInput,
      progress: this.isActive ? this.progress : undefined,
      preview: this.isActive && !this.awaitingInput ? this.preview : undefined,
    };
  }

  /** Resolves when the current task loop has fully finished. */
  whenIdle(): Promise<void> {
    return this.runPromise ?? Promise.resolve();
  }

  // ------------------------------------------------------------- commands

  /** Start a task (with the default adapter unless one is given). Returns its ID. */
  start(description: string, adapter?: AnyAgentAdapter, workspaceRoot?: string, continuation?: { taskId: string; userMessage: string; attachments?: PromptAttachment[] }): string {
    if (this.isActive) {
      throw new Error('A task is already running. Stop it before starting another.');
    }
    if (adapter) {
      this.adapter = adapter;
    }
    const existing = continuation ? this.recorder.getTask(continuation.taskId) : undefined;
    if (continuation && (!existing || existing.source !== this.adapter.id || existing.workspaceRoot && existing.workspaceRoot !== (workspaceRoot ?? this.options.workspaceRoot()))) {
      throw new Error('The saved conversation provider or project does not match this task.');
    }
    const task = continuation ? this.recorder.reopenTask(continuation.taskId) : this.recorder.startTask({
      description,
      source: this.adapter.id,
      adapterName: this.adapter.displayName,
      simulated: this.adapter.simulated,
      workspaceRoot: workspaceRoot ?? this.options.workspaceRoot(),
    });
    this.taskId = task.taskId;
    this.recorder.recordMessage(task.taskId, 'user', continuation?.userMessage ?? description);
    this.recorder.startTurn(task.taskId);
    this.taskStatus = 'Running';
    this.paused = false;
    this.stopRequested = false;
    this.currentOperationId = undefined;
    this.awaitingInput = false;
    this.progress = undefined;
    this.preview = undefined;
    this.abort = new AbortController();
    const ctx: AgentTaskContext = {
      taskId: task.taskId,
      description,
      attachments: continuation?.attachments,
      workspaceRoot: workspaceRoot ?? this.options.workspaceRoot(),
    };
    this.emitState();
    this.runPromise = isStreamingAdapter(this.adapter) ? this.runStreaming(ctx, this.adapter) : this.run(ctx, this.adapter);
    return task.taskId;
  }

  pause(): boolean {
    if (!this.isActive || this.paused || this.stopRequested || !this.getSnapshot().capabilities.pause) {
      return false;
    }
    this.paused = true;
    this.emitState();
    return true;
  }

  resume(): boolean {
    if (!this.isActive || !this.paused) {
      return false;
    }
    this.paused = false;
    this.flushResumeWaiters();
    this.emitState();
    return true;
  }

  stop(): boolean {
    if (!this.isActive || this.stopRequested) {
      return false;
    }
    this.stopRequested = true;
    this.paused = false;
    this.abort?.abort();
    for (const resolve of [...this.pendingDecisions.values()]) {
      resolve('cancelled');
    }
    this.flushResumeWaiters();
    for (const wake of [...this.sleepers]) {
      wake();
    }
    if (isStreamingAdapter(this.adapter)) {
      const adapter = this.adapter;
      adapter.interrupt().catch((err) => this.log(`interrupt failed: ${errorMessage(err)}`));
    }
    this.emitState();
    return true;
  }

  approve(operationId: string): boolean {
    return this.decide(operationId, 'approved');
  }

  reject(operationId: string, reason?: string): boolean {
    return this.decide(operationId, 'rejected', reason);
  }

  /**
   * Intervention: add an instruction to the active turn (streaming adapters
   * that support it). Recorded in the audit trail as an 'Instruct' operation.
   * Instructions cannot change sandbox or approval policy.
   */
  /**
   * @param agentNote short context sent to the agent before the text (e.g. files changed since it read them);
   *   recorded on the operation, not as the user's message.
   */
  async steer(text: string, attachments?: PromptAttachment[], agentNote = ''): Promise<AgentOperation> {
    const adapter = this.adapter;
    const trimmed = text.trim();
    if (!this.isActive || this.stopRequested || !this.taskId) {
      throw new Error('No running task to send an instruction to.');
    }
    if (!isStreamingAdapter(adapter) || !adapter.capabilities.steer || !adapter.steer) {
      throw new Error(`${adapter.displayName} does not accept instructions during a task.`);
    }
    if (adapter.capabilities.followUp && !(adapter.capabilities.steerWhileRunning && !this.awaitingInput) && (!this.awaitingInput || this.pendingDecisions.size)) {
      throw new Error('Wait for the current turn and any pending approvals to finish before sending a follow-up.');
    }
    if (!trimmed) {
      throw new Error('The instruction is empty.');
    }
    if (trimmed.length > MAX_INSTRUCTION_CHARS) {
      throw new Error(`Instructions are limited to ${MAX_INSTRUCTION_CHARS} characters.`);
    }
    const wasWaiting = this.awaitingInput;
    if (wasWaiting) {
      // A follow-up in the same live native session (no new thread, no replay).
      this.sessionEmitter.fire({ kind: 'nativeTurn', taskId: this.taskId });
      this.recorder.startTurn(this.taskId);
      this.awaitingInput = false;
      this.progress = undefined;
      this.preview = undefined;
      this.emitState();
    }
    this.recorder.recordMessage(this.taskId, 'user', trimmed);
    const op = this.recorder.recordOperation(this.taskId, {
      source: 'user',
      simulated: adapter.simulated,
      operationType: 'Instruct',
      description: `Instruction: ${trimmed.length > 160 ? trimmed.slice(0, 157) + '…' : trimmed}`,
      rationale: agentNote ? `${trimmed}

[Sent with: ${agentNote.trim()}]` : trimmed,
      requiresApproval: false,
      enforcement: 'none',
    });
    try {
      await adapter.steer(agentNote + trimmed, attachments);
      return this.recorder.updateOperation(
        op.operationId,
        { status: 'Completed', resultSummary: 'Delivered to the active turn.' },
        { actor: 'user', note: 'Instruction sent' },
      );
    } catch (err) {
      this.recorder.updateOperation(
        op.operationId,
        { status: 'Failed', resultSummary: `Not delivered: ${errorMessage(err)}` },
        { actor: 'controller' },
      );
      if (wasWaiting) {
        this.recorder.finishTurn(this.taskId!, 'Failed', errorMessage(err));
        this.awaitingInput = true;
        this.emitState();
      }
      throw err;
    }
  }

  /** Multi-turn adapters: end the session gracefully (the task completes). */
  async endSession(): Promise<boolean> {
    const adapter = this.adapter;
    if (!this.isActive || this.stopRequested || !isStreamingAdapter(adapter) || !adapter.endSession) {
      return false;
    }
    if (!this.awaitingInput || this.pendingDecisions.size) throw new Error('The agent is still working. Use Stop to interrupt, or wait for the turn to finish.');
    for (const resolve of [...this.pendingDecisions.values()]) {
      resolve('cancelled');
    }
    await adapter.endSession();
    return true;
  }

  dispose(): void {
    this.stop();
    this.stateEmitter.dispose();
    this.changeEmitter.dispose();
  }

  // ------------------------------------------------- pull adapters (mock)

  private async run(ctx: AgentTaskContext, adapter: AgentAdapter): Promise<void> {
    let fatal: unknown;
    const signal = this.abort!.signal;
    try {
      await adapter.beginTask(ctx);
      while (!this.stopRequested) {
        await this.waitWhilePaused();
        if (this.stopRequested) {
          break;
        }
        const request = await adapter.nextOperation(ctx, signal);
        if (!request || this.stopRequested) {
          break;
        }
        await this.dispatch(ctx, adapter, request, signal);
        if (this.stopRequested) {
          break;
        }
        await this.sleep(Math.max(0, this.options.stepDelayMs()));
      }
    } catch (err) {
      if (!this.stopRequested) {
        fatal = err;
      }
    }
    try {
      await adapter.endTask?.(ctx, this.stopRequested ? 'Stopped' : fatal ? 'Failed' : 'Completed');
    } catch {
      /* adapter cleanup errors must not affect controller state */
    }
    this.finish(ctx, fatal);
  }

  private async dispatch(
    ctx: AgentTaskContext,
    adapter: AgentAdapter,
    request: OperationRequest,
    signal: AbortSignal,
  ): Promise<DispatchOutcome> {
    const policy = this.options.approvalPolicy?.() ?? defaultApprovalPolicy;
    const requiresApproval = !!request.requiresApproval || policy(request);
    const changeId = request.change ? `chg-${randomUUID()}` : undefined;

    // ---- Propose
    let op = this.recorder.recordOperation(ctx.taskId, {
      source: adapter.id,
      simulated: adapter.simulated,
      operationType: request.operationType,
      description: request.description,
      rationale: request.rationale,
      filePath: request.filePath ?? request.change?.filePath,
      functionName: request.functionName ?? request.change?.functionName,
      lineNumber: request.lineNumber,
      command: request.command && {
        command: request.command.command,
        workingDirectory: request.command.workingDirectory,
        simulated: adapter.simulated,
        status: 'Pending',
      },
      workingDirectory: request.command?.workingDirectory,
      associatedChangeId: changeId,
      requiresApproval,
      enforcement: 'controller',
    });
    this.currentOperationId = op.operationId;

    if (request.change && changeId) {
      this.recorder.recordChange({
        changeId,
        taskId: ctx.taskId,
        operationId: op.operationId,
        filePath: request.change.filePath,
        functionName: request.change.functionName,
        rationale: request.rationale,
      });
      this.changeEmitter.fire({
        changeId,
        taskId: ctx.taskId,
        operationId: op.operationId,
        filePath: request.change.filePath,
        functionName: request.change.functionName,
        replacementText: request.change.replacementText,
        rationale: request.rationale,
      });
    }
    this.emitState();

    // ---- Inspect / Approve / Reject
    if (requiresApproval) {
      const { decision, reason } = await this.awaitDecision(op.operationId);
      adapter.onDecision?.(op, decision, reason);
      this.recordChangeDecision(op, decision, reason);
      if (decision === 'cancelled') {
        return this.cancel(op, 'Task stopped before a decision was made');
      }
      if (decision === 'rejected') {
        this.recorder.updateOperation(
          op.operationId,
          { status: 'Rejected', command: op.command ? { status: 'NotRun' } : undefined },
          { actor: 'user', note: reason ? `Rejected by user: ${reason}` : 'Rejected by user' },
        );
        this.currentOperationId = undefined;
        this.emitState();
        return 'rejected';
      }
      op = this.recorder.addNote(op.operationId, 'user', 'Approved by user');
      // The user may have paused while the decision was pending.
      await this.waitWhilePaused();
      if (this.stopRequested) {
        return this.cancel(op, 'Task stopped after approval, before execution');
      }
    }

    // ---- Execute
    op = this.recorder.updateOperation(
      op.operationId,
      {
        status: 'Running',
        command: op.command ? { status: 'Running', startedAt: new Date().toISOString() } : undefined,
      },
      { actor: 'controller' },
    );
    this.emitState();

    let result;
    try {
      result = await adapter.execute(op, signal);
    } catch (err) {
      if (this.stopRequested) {
        return this.cancel(op, 'Task stopped while operation was running');
      }
      result = { outcome: 'Failed' as const, resultSummary: `Adapter error: ${errorMessage(err)}` };
    }
    if (this.stopRequested) {
      return this.cancel(op, 'Task stopped while operation was running');
    }

    // ---- Record
    const ok = result.outcome === 'Completed';
    this.recorder.updateOperation(
      op.operationId,
      {
        status: result.outcome,
        resultSummary: result.resultSummary,
        command:
          op.command &&
          (result.command
            ? {
                status: result.command.exitCode === 0 ? 'Succeeded' : 'Failed',
                startedAt: result.command.startedAt,
                finishedAt: result.command.finishedAt,
                exitCode: result.command.exitCode,
                stdout: result.command.stdout,
                stderr: result.command.stderr,
              }
            : { status: ok ? 'Succeeded' : 'Failed', finishedAt: new Date().toISOString() }),
      },
      { actor: 'agent' },
    );
    this.currentOperationId = undefined;
    this.emitState();
    return ok ? 'completed' : 'failed';
  }

  // -------------------------------------------- streaming adapters (Codex)

  private async runStreaming(ctx: AgentTaskContext, adapter: StreamingAgentAdapter): Promise<void> {
    let fatal: unknown;
    let result: StreamingRunResult | undefined;
    try {
      result = await adapter.run(ctx, this.createSink(ctx, adapter), this.abort!.signal);
      if (result.outcome === 'failed' && !this.stopRequested) {
        fatal = new Error(result.message ?? 'The agent reported a failed turn.');
      }
    } catch (err) {
      if (!this.stopRequested) {
        fatal = err;
      }
    }
    // Anything still open when the agent finished can no longer change.
    for (const op of this.recorder.getOperations(ctx.taskId)) {
      if (!TERMINAL_STATUSES.has(op.status)) {
        this.recorder.updateOperation(
          op.operationId,
          { status: 'Cancelled', command: op.command ? { status: op.command.status === 'Running' ? 'Cancelled' : 'NotRun' } : undefined },
          { actor: 'controller', note: this.stopRequested ? 'Task stopped' : 'Agent turn ended before this operation finished' },
        );
      }
    }
    this.finish(ctx, fatal);
  }

  private createSink(ctx: AgentTaskContext, adapter: StreamingAgentAdapter): OperationSink {
    const isOpen = (id: string) => {
      const op = this.recorder.getOperation(id);
      return !!op && !TERMINAL_STATUSES.has(op.status);
    };
    return {
      announce: (a: AnnouncedOperation) => {
        const changeIds = (a.changes ?? []).map(() => `chg-${randomUUID()}`);
        const op = this.recorder.recordOperation(ctx.taskId, {
          source: adapter.id,
          simulated: adapter.simulated,
          operationType: a.operationType,
          description: a.description,
          rationale: a.rationale,
          filePath: a.filePath,
          functionName: a.functionName,
          lineNumber: a.lineNumber,
          command: a.command && {
            command: a.command.command,
            workingDirectory: a.command.workingDirectory,
            simulated: adapter.simulated,
            status: 'Pending',
            startedAt: a.command.startedAt,
          },
          workingDirectory: a.command?.workingDirectory,
          associatedChangeId: changeIds[0],
          associatedChangeIds: changeIds.length ? changeIds : undefined,
          requiresApproval: false,
          enforcement: 'none',
          externalId: a.externalId,
          changedRanges: a.changedRanges,
          affectedFunctions: a.affectedFunctions,
        });
        (a.changes ?? []).forEach((c, i) => {
          this.recorder.recordChange({
            changeId: changeIds[i],
            taskId: ctx.taskId,
            operationId: op.operationId,
            filePath: c.filePath,
            functionName: c.functionName,
            rationale: a.rationale,
          });
          this.changeEmitter.fire({
            changeId: changeIds[i],
            taskId: ctx.taskId,
            operationId: op.operationId,
            filePath: c.filePath,
            functionName: c.functionName,
            unifiedDiff: c.unifiedDiff,
            changeKind: c.changeKind,
            rationale: a.rationale,
          });
        });
        this.currentOperationId = op.operationId;
        this.emitState();
        return op.operationId;
      },

      attachChanges: (id, a) => {
        // The runtime supplied the real diff after the operation was announced without one.
        const op = this.recorder.getOperation(id);
        if (!op || !isOpen(id) || op.associatedChangeId || !a.changes?.length) return;
        const changeIds = a.changes.map(() => `chg-${randomUUID()}`);
        this.recorder.updateOperation(id, { associatedChangeId: changeIds[0], associatedChangeIds: changeIds, changedRanges: a.changedRanges, affectedFunctions: a.affectedFunctions,
          functionName: op.functionName ?? a.functionName, lineNumber: op.lineNumber ?? a.lineNumber }, { actor: 'agent', note: 'Diff supplied by the agent runtime with its permission request' });
        a.changes.forEach((c, i) => {
          this.recorder.recordChange({ changeId: changeIds[i], taskId: ctx.taskId, operationId: id, filePath: c.filePath, functionName: c.functionName, rationale: a.rationale });
          this.changeEmitter.fire({ changeId: changeIds[i], taskId: ctx.taskId, operationId: id, filePath: c.filePath, functionName: c.functionName, unifiedDiff: c.unifiedDiff, changeKind: c.changeKind, rationale: a.rationale });
        });
        this.emitState();
      },

      markRunning: (id, note) => {
        const op = this.recorder.getOperation(id);
        if (!op || op.status !== 'Proposed') {
          return;
        }
        this.recorder.updateOperation(
          id,
          { status: 'Running', command: op.command ? { status: 'Running', startedAt: op.command.startedAt ?? new Date().toISOString() } : undefined },
          { actor: 'agent', note },
        );
        this.currentOperationId = id;
        this.emitState();
      },

      complete: (id, c: OperationCompletion) => {
        const op = this.recorder.getOperation(id);
        if (!op) {
          return;
        }
        if (TERMINAL_STATUSES.has(op.status)) {
          if (op.status !== c.outcome) {
            this.log(`ignored late ${c.outcome} for ${id} (already ${op.status})`);
          }
          return;
        }
        if (c.assistantMessage && c.resultSummary) {
          this.recorder.recordMessage(ctx.taskId, 'assistant', c.resultSummary);
        }
        if (op.status === 'Proposed' && (c.outcome === 'Completed' || c.outcome === 'Failed')) {
          // It finished without us ever seeing it start: it ran unobserved by any gate.
          this.recorder.updateOperation(id, { status: 'Running' }, { actor: 'agent', note: 'Executed by the agent without requesting approval (observed only)' });
        }
        const commandStatus =
          c.outcome === 'Rejected' ? 'NotRun' : c.outcome === 'Cancelled' ? 'Cancelled' : c.command?.exitCode === 0 || (c.command?.exitCode === undefined && c.outcome === 'Completed') ? 'Succeeded' : 'Failed';
        this.recorder.updateOperation(
          id,
          {
            status: c.outcome,
            resultSummary: c.resultSummary,
            command: op.command
              ? {
                  status: commandStatus,
                  finishedAt: c.command?.finishedAt ?? new Date().toISOString(),
                  exitCode: c.command?.exitCode,
                  stdout: c.command?.stdout,
                  outputCombined: c.command?.outputCombined,
                }
              : undefined,
          },
          { actor: 'agent', note: c.note },
        );
        this.observeOutcome(ctx.taskId, id, c);
        if (this.currentOperationId === id) {
          this.currentOperationId = undefined;
        }
        this.emitState();
      },

      requestDecision: async (id, reason) => {
        if (!isOpen(id)) {
          return { decision: 'cancelled' as const };
        }
        this.recorder.updateOperation(
          id,
          { requiresApproval: true, enforcement: 'agent-approval' },
          { actor: 'agent' },
        );
        this.recorder.addNote(id, 'agent', `Agent is waiting for approval${reason ? `: ${reason}` : ''}`);
        // Shell commands that explicitly write file content never reach the user:
        // they cannot show a diff before running. The agent is told to resubmit
        // the change as an editable patch. Heuristic, from the command text only.
        const pending = this.recorder.getOperation(id)!;
        if (pending.command?.command) {
          const found = detectShellWrites(pending.command.command);
          if (found.blocked) {
            this.recordChangeDecision(pending, 'rejected', 'shell file write');
            this.recorder.updateOperation(
              id,
              { status: 'Rejected', command: { status: 'NotRun' } },
              { actor: 'controller', note: `Blocked before execution: the command writes files through the shell (${describeShellWrites(found)}). The agent was asked to resubmit the change as an editable patch.` },
            );
            this.emitState();
            return { decision: 'rejected' as const, reason: shellWriteBlockMessage(found), blocked: true };
          }
          if (describeCommand(pending.command.command).mayGenerate) {
            this.recorder.addNote(id, 'controller', 'Tests, builds and installs may create or change files (build output, caches, snapshots, reports). No diff is available before it runs; check the files afterwards.');
          }
        }
        const result = await this.awaitDecision(id);
        const op = this.recorder.getOperation(id)!;
        this.recordChangeDecision(op, result.decision, result.reason);
        if (result.decision === 'approved') {
          this.recorder.addNote(id, 'user', 'Approved by user; the agent may now run it');
        } else if (result.decision === 'rejected') {
          this.recorder.updateOperation(
            id,
            { status: 'Rejected', command: op.command ? { status: 'NotRun' } : undefined },
            { actor: 'user', note: result.reason ? `Rejected by user: ${result.reason}` : 'Rejected by user' },
          );
        } else if (isOpen(id)) {
          this.recorder.updateOperation(
            id,
            { status: 'Cancelled', command: op.command ? { status: 'NotRun' } : undefined },
            { actor: 'user', note: 'Task stopped before a decision was made' },
          );
        }
        this.emitState();
        return result;
      },

      autoDecide: (id, _decision, reason) => {
        const op = this.recorder.getOperation(id);
        if (!op || !isOpen(id)) {
          return;
        }
        this.recorder.updateOperation(id, { requiresApproval: true, enforcement: 'agent-approval' }, { actor: 'agent' });
        this.recordChangeDecision(op, 'rejected', reason);
        this.recorder.updateOperation(
          id,
          { status: 'Rejected', command: op.command ? { status: 'NotRun' } : undefined },
          { actor: 'controller', note: `Declined automatically: ${reason}` },
        );
        this.emitState();
      },

      log: (m) => this.log(m),

      setAwaitingInput: (waiting) => {
        if (waiting && (this.stopRequested || this.pendingDecisions.size)) return;
        if (this.awaitingInput !== waiting) {
          if (waiting) this.verifyTurn(ctx.taskId);
          if (waiting) this.recorder.finishTurn(ctx.taskId, 'Completed');
          this.awaitingInput = waiting;
          if (waiting) this.progress = undefined;
          if (waiting) this.preview = undefined;
          if (waiting) this.currentOperationId = undefined;
          this.emitState();
        }
      },
      setSession: (session) => {
        this.recorder.setSession(ctx.taskId, session);
        this.recorder.recordExecution(ctx.taskId, 'context.capabilities', contextCapabilities(session.provider));
        this.sessionEmitter.fire({ kind: 'session', taskId: ctx.taskId, session });
      },
      recordExecution: (kind, data) => this.recorder.recordExecution(ctx.taskId, kind, data),
      reportTaskProgress: (progress) => this.recorder.setTaskProgress(ctx.taskId, progress),
      reportUsage: (usage) => { this.recorder.recordExecution(ctx.taskId, 'usage', usage); this.sessionEmitter.fire({ kind: 'usage', taskId: ctx.taskId, usage }); },
      setPreview: (p) => {
        if (this.stopRequested) return;
        const had = !!this.preview;
        this.preview = p ? { tool: p.tool, filePath: p.filePath, text: p.text.length > 6000 ? p.text.slice(-6000) : p.text, characters: p.text.length } : undefined;
        if (had !== !!p || Date.now() - this.previewEmittedAt >= 300) {
          this.previewEmittedAt = Date.now();
          this.emitState();
        } else {
          // Trailing update so the latest streamed text is always shown.
          this.previewTimer ??= setTimeout(() => {
            this.previewTimer = undefined;
            this.previewEmittedAt = Date.now();
            if (this.preview) this.emitState();
          }, 300);
        }
      },
      setProgress: (phase, characters) => {
        if (this.stopRequested || this.awaitingInput) return;
        const changed = this.progress?.phase !== phase;
        this.progress = { phase, characters };
        if (changed || Date.now() - this.progressEmittedAt >= 750) {
          this.progressEmittedAt = Date.now();
          this.emitState();
        }
      },
    };
  }

  // -------------------------------------------------------------- shared

  private finish(ctx: AgentTaskContext, fatal: unknown): void {
    const status: TaskStatus = this.stopRequested ? 'Stopped' : fatal ? 'Failed' : 'Completed';
    this.recorder.finishTurn(ctx.taskId, status, fatal ? errorMessage(fatal) : undefined);
    const task = this.recorder.getTask(ctx.taskId)!;

    // Record a summary operation built from the audit trail itself.
    const ops = this.recorder.getOperations(ctx.taskId);
    if (ops.length > 0 || fatal) {
      const summaryOp = this.recorder.recordOperation(ctx.taskId, {
        source: 'system',
        simulated: this.adapter.simulated,
        operationType: 'Summary',
        description: 'Generate operation summary',
        requiresApproval: false,
        enforcement: 'controller',
      });
      const counts = countBy(ops.map((o) => o.status));
      this.recorder.updateOperation(
        summaryOp.operationId,
        {
          status: 'Completed',
          resultSummary:
            (task.progress ? `Execution ${status.toLowerCase()}; task ${task.progress.state}. ` : `Task ${status.toLowerCase()}. `) +
            Object.entries(counts)
              .map(([s, n]) => `${n} ${s.toLowerCase()}`)
              .join(', ') +
            (fatal ? `. Error: ${errorMessage(fatal)}` : ''),
        },
        { actor: 'controller' },
      );
    }
    const summary = buildTaskSummary(
      task,
      status,
      this.recorder.getOperations(ctx.taskId),
      this.recorder.getChanges(ctx.taskId),
      fatal ? errorMessage(fatal) : undefined,
    );
    this.recorder.finishTask(ctx.taskId, status, summary);

    this.taskStatus = status;
    this.paused = false;
    this.pendingDecisions.clear();
    this.currentOperationId = undefined;
    this.awaitingInput = false;
    this.progress = undefined;
    this.preview = undefined;
    this.abort = undefined;
    this.emitState();
  }

  private recordChangeDecision(op: AgentOperation, decision: OperationDecision, reason?: string): void {
    const ids = op.associatedChangeIds ?? (op.associatedChangeId ? [op.associatedChangeId] : []);
    const map = { approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled' } as const;
    for (const id of ids) {
      this.recorder.decideChange(id, map[decision], reason);
    }
  }

  private decide(operationId: string, decision: 'approved' | 'rejected', reason?: string): boolean {
    const resolve = this.pendingDecisions.get(operationId);
    if (!this.isActive || this.stopRequested || !resolve) {
      return false;
    }
    resolve(decision, reason);
    return true;
  }

  private awaitDecision(operationId: string): Promise<{ decision: OperationDecision; reason?: string }> {
    if (this.stopRequested) {
      return Promise.resolve({ decision: 'cancelled' });
    }
    return new Promise((resolve) => {
      this.pendingDecisions.set(operationId, (decision, reason) => {
        this.pendingDecisions.delete(operationId);
        resolve({ decision, reason });
      });
      this.emitState();
    });
  }

  private cancel(op: AgentOperation, note: string): DispatchOutcome {
    this.recorder.updateOperation(
      op.operationId,
      {
        status: 'Cancelled',
        command: op.command
          ? { status: op.command.status === 'Running' ? 'Cancelled' : 'NotRun' }
          : undefined,
      },
      { actor: 'user', note },
    );
    this.currentOperationId = undefined;
    return 'cancelled';
  }

  private waitWhilePaused(): Promise<void> {
    if (!this.paused || this.stopRequested) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.resumeWaiters.push(resolve));
  }

  private flushResumeWaiters(): void {
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    waiters.forEach((w) => w());
  }

  /** Delay that ends early when the task is stopped. */
  private sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }

  private emitState(): void {
    this.stateEmitter.fire(this.getSnapshot());
  }

  private log(message: string): void {
    this.options.log?.(`[controller] ${message}`);
  }
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) {
    out[v] = (out[v] ?? 0) + 1;
  }
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type SessionEvent =
  | { kind: 'session'; taskId: string; session: import('../types/events').NativeSession }
  | { kind: 'usage'; taskId: string; usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; totalTokens?: number } }
  | { kind: 'nativeTurn'; taskId: string };
