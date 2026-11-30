import { PromptAttachment, attachmentText } from '../attachments';
import { AdapterCapabilities, AgentTaskContext, OperationSink, StreamingAgentAdapter, StreamingRunResult } from '../../adapters/AgentAdapter';
import { NormalizedEventApplier } from '../../adapters/normalizedEvents';
import { EvidenceLedger, commandFiles } from '../evidenceLedger';
import { TEST_COMMAND, destructiveReason, fileFingerprint, insideWorkspace, isSensitive, mapToolCall, readTextSafe, relPath, shellFileEffects, shellFileNote } from '../toolMapping';
import { OpenCodeConnection, OpenCodeConnector, OpenCodeLaunch } from './OpenCodeServer';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { localWorkflowPrompt, LocalWorkflow } from './localWorkflow';
import { estimateTokens } from '../../analysis/estimateTokens';
import { scriptChangeRisks, localDependencyIssues } from '../../analysis/codingValidation';
import { validateJsonCandidate } from '../../analysis/jsonEditing';
import { expectsStopAfterRejection, nativeRequirements, TaskProgress } from '../taskProgress';
import { contextCapsule, contextOccupancy, lengthStopCause, requestBudget } from '../contextManagement';
import { classifyFailure, currentExcerpt, editStateCheck, failureDespiteExitZero, failureExcerpt, RetryTracker, textOccurs } from '../toolFailures';

/** Actual output text of a finished shell tool call. */
const commandOutput = (state: any): string => String(state?.metadata?.output ?? state?.output ?? '');
import { correctionItems, verificationReport, verifyCompletion } from '../completionVerification';
import { applyAgentDiff, createUnifiedDiff } from '../../review/unifiedDiff';
import { decideRead, estimateReadResult, PriorRead, ReadEstimate } from '../readGuard';
import { ProgressMonitor } from '../progressMonitor';

export interface OpenCodeAdapterOptions {
  /** Send one correction when a completion claim lacks evidence for explicit requirements (default true). Verification is always recorded. */
  completionCorrection?: boolean;
  initialRequirements?: TaskProgress['requirements'];
  originalRequirements?: string;
  /** Set when this session starts from a reconstructed summary (the prompt already contains it): recorded as reconstructed. */
  reconstructedReason?: string;
  resumeSessionId?: string;
  connector: OpenCodeConnector;
  launch: Omit<OpenCodeLaunch, 'workspaceRoot'>;
  readText?: (p: string) => string | undefined;
  workflow?: LocalWorkflow;
  diagnostics?: (absolutePath: string) => string[];
  /**
   * EXPERIMENTAL, off by default: re-send task state after mid-turn native compaction. A real qwen3.8:27b run
   * showed no clear benefit over OpenCode's native summary (docs/validation/step3-compaction-recovery.md).
   */
  compactionRecovery?: boolean;
}

/**
 * Local coding agent: OpenCode runtime + a local Ollama model.
 *
 * - OpenCode runs the agent loop and its own permission system; this adapter
 *   only observes its event stream and answers its permission requests.
 * - Inference is local: OpenCode is configured with the Ollama provider only,
 *   and every assistant message is checked to come from that provider/model.
 * - Multi-turn: the session stays open after each turn; follow-up
 *   instructions continue the same OpenCode session until "End session".
 */
export class OpenCodeAdapter implements StreamingAgentAdapter {
  readonly kind = 'streaming' as const;
  readonly id = 'local';
  readonly simulated = false;
  readonly capabilities: AdapterCapabilities = { pause: false, interrupt: true, steer: true, followUp: true };
  readonly displayName: string;
  readonly boundary: string;

  private conn: OpenCodeConnection | undefined;
  private sessionId: string | undefined;
  private busy = false;
  private finish: ((r: StreamingRunResult) => void) | undefined;
  private applier: NormalizedEventApplier | undefined;
  private sink: OperationSink | undefined;
  private root = '';
  private readonly announced = new Set<string>();
  private readonly assistantMessages = new Set<string>();
  private readonly userMessages = new Set<string>();
  private readonly texts = new Map<string, string>();
  private readonly flushedTexts = new Set<string>();
  private readonly handledPermissions = new Set<string>();
  private modelViolation = false;
  private readonly limitedMessages = new Set<string>();
  private readonly usageReported = new Set<string>();
  private readonly partProgress = new Map<string, { phase: 'thinking' | 'answering'; characters: number }>();
  private turnStartedAt = 0;
  private readonly pendingTodos = new Map<string, string>();
  private readonly toolOutcomes = new Map<string, { status: string; tool: string; target?: string; invalidArguments?: boolean; advice?: string }>();
  /** Execution evidence for loop detection and skipped-work checks (deterministic; no model calls). */
  private readonly retry = new RetryTracker();
  private readonly commandRuns: Array<{ command: string; ok: boolean; seq: number; exitCode?: number; rejected?: boolean }> = [];
  private readonly changeLog: Array<{ file: string; seq: number }> = [];
  private readonly changedFiles = new Set<string>();
  private toolSeq = 0;
  private lastReply = '';
  private loopCorrected = false;
  private readonly finishedToolCalls = new Set<string>();
  private readonly failedAttempts = new Map<string, number>();
  private originalTask = '';
  private stopAfterRejection = false;
  /** 'guarded': declined by the read guard with guidance; neither a failure nor a block of the task. */
  private readonly deniedTools = new Map<string, 'expected-rejection' | 'blocked' | 'cancelled' | 'guarded'>();
  private requirements: TaskProgress['requirements'] = [];
  private readonly currentToolSignatures = new Set<string>();
  private readonly contextDecisions: string[] = [];
  private readonly userInstructions: string[] = [];
  private readonly approvedScripts = new Map<string, { file: string; before: string }>();
  /** Raw edit arguments by tool call, to compare the agent's intended text with the runtime's actual match. */
  private readonly editInputs = new Map<string, Record<string, unknown>>();
  private readonly bashWorkdirs = new Map<string, string>();
  /** Compact record of actual tool results, rendered into the context capsule. */
  private readonly ledger = new EvidenceLedger((file) => fileFingerprint(path.resolve(this.root, file)));
  /** Activity vs new evidence vs verified progress (passive). */
  private readonly progress = new ProgressMonitor();
  /** Before-state of files an approved shell command visibly touches (by tool call). */
  private readonly shellBaselines = new Map<string, { command: string; files: Map<string, string | undefined>; unverifiable: string[] }>();
  private readonly validationErrors = new Map<string, string[]>();
  private correctionRequested = false;
  private correctionPending = false;
  private userRejected = false;
  private cancelling = false;
  private readonly failedTests = new Set<string>();
  private sawPassingTest = false;
  private allowCorrection = true;
  private exportChangeRequested = false;
  private readonly diagnosticBaselines = new Map<string, string[]>();
  private readonly scriptBaselines = new Map<string, string>();
  /**
   * Mid-turn compaction recovery. OpenCode's synthetic "continue" message after compaction carries no system
   * text, so the capsule and workflow are lost. Recovery re-prompts the same session (native summary kept)
   * once nothing is in flight: no running tool, no pending approval.
   */
  private readonly runningTools = new Set<string>();
  private readonly pendingPermissions = new Set<string>();
  private compactionRecovery: 'none' | 'due' | 'aborting' | 'prompted' = 'none';
  /** OpenCode's compaction summaries: native context, not the agent's reply to the user. */
  private readonly summaryMessages = new Set<string>();
  private readonly textMessages = new Map<string, string>();
  /** Read guard state (see readGuard.ts): provider-reported context size and reads in the current step. */
  private lastContextTokens: number | undefined;
  /**
   * Estimated read results not yet in reported usage, by requesting assistant message. A message's usage is
   * reported when its step ends, after its own tool calls ran: their results appear only in the next request.
   */
  private readonly pendingReads = new Map<string, number>();
  private get pendingReadTokens(): number {
    let sum = 0;
    for (const tokens of this.pendingReads.values()) sum += tokens;
    return sum;
  }
  private compactionEpoch = 0;
  private readonly readInputs = new Map<string, Record<string, unknown>>();
  private readonly readEstimates = new Map<string, { file: string; estimate: ReadEstimate; fingerprint: string | undefined }>();
  private readonly priorReads = new Map<string, PriorRead[]>();
  private readonly redundantRejected = new Set<string>();
  private compactionRecoveries = 0;
  private lastInstruction = '';

  private finishLocalTurn(): void {
    if (!this.busy || this.stoppingForLimit || this.correctionPending || this.cancelling || this.compactionRecovery !== 'none') return;
    this.flushTexts();
    for (const [file, before] of this.scriptBaselines) {
      const baseline = this.diagnosticBaselines.get(file) ?? [];
      const current = this.options.diagnostics?.(path.resolve(this.root, file)) ?? [];
      const fresh = current.filter((message) => !baseline.includes(message));
      const actual = (this.options.readText ?? readTextSafe)(path.resolve(this.root, file));
      const syntax = actual === undefined ? [] : scriptChangeRisks(file, before, actual).filter((risk) => risk.startsWith('New syntax error:'));
      const dependencies = actual === undefined ? [] : localDependencyIssues(this.root, file, actual, before);
      const problems = [...fresh, ...syntax, ...dependencies];
      if (problems.length) this.validationErrors.set(file, problems);
      else this.validationErrors.delete(file);
    }
    if ((this.validationErrors.size || this.failedTests.size) && !this.correctionRequested && !this.userRejected && this.allowCorrection) {
      this.correctionRequested = true;
      this.correctionPending = true;
      const evidence = [...this.validationErrors].map(([file, errors]) => file + ': ' + errors.join('; ')).concat([...this.failedTests].map((command) => 'Recorded failing test: ' + command)).join('\n');
      void this.prompt('Validation has unresolved failures. Read the actual error output already in this session and current target fragments. Correct the implementation, preserve public exports and tests, then run the relevant test again. All edits still require approval. If a genuine blocker prevents correction, explain it.\n' + evidence)
        .catch((error) => this.finish?.({ outcome: 'failed', message: String(error) }));
      return;
    }
    const unresolved = [...this.toolOutcomes.values()].filter((entry) => entry.status === 'error');
    const blocked = [...this.toolOutcomes.values()].filter((entry) => entry.status === 'blocked');
    const pending = [...this.pendingTodos.values()];
    const expectedRejections = [...this.toolOutcomes].filter(([signature, entry]) => this.currentToolSignatures.has(signature) && entry.status === 'expected-rejection').length;
    const cancelled = [...this.toolOutcomes.values()].filter((entry) => entry.status === 'cancelled').length;
    const hasFailure = unresolved.length + this.validationErrors.size + this.failedTests.size;
    // Requirements from the user's instructions, checked against recorded execution evidence.
    const verification = verifyCompletion({ instructions: [this.originalTask, ...this.userInstructions], commands: this.commandRuns, changes: this.changeLog,
      exists: (file) => fs.existsSync(path.resolve(this.root, file)), readText: (file) => (this.options.readText ?? readTextSafe)(path.resolve(this.root, file)), reply: this.lastReply });
    this.sink!.recordExecution?.('task.verification', { ...verification, source: 'recorded tool results and file state; model claims are not evidence' });
    this.sink!.recordExecution?.('progress.summary', { ...this.progress.summary(), unsupportedClaims: verification.unsupportedClaims.length,
      source: 'activity vs new evidence (ledger changes) vs verified progress (resolved failures, passing checks); passive' });
    if (verification.claimsCompletion && this.lastReply) this.ledger.observe({ kind: 'claim', ok: true, seq: this.toolSeq, text: this.lastReply });
    this.recordLedger();
    const correction = correctionItems(verification);
    if (correction.length && this.options.completionCorrection !== false && !this.correctionRequested && !this.userRejected && this.allowCorrection) {
      // The reply claims completion but explicit requirements lack evidence: one bounded correction.
      this.correctionRequested = true;
      this.correctionPending = true;
      const op = this.sink!.announce({ operationType: 'Analyze', description: 'Completion claim lacks evidence' });
      this.sink!.complete(op, { outcome: 'Failed', resultSummary: correction.map((item) => '- ' + item).join('\n') });
      void this.prompt('Your reply reports completion, but the recorded execution does not support it:\n' + correction.map((item) => '- ' + item).join('\n') +
        '\nComplete the missing work and run the requested commands after your last edit. If something cannot be done, say so explicitly instead of reporting completion. All edits still require approval.')
        .catch((error) => this.finish?.({ outcome: 'failed', message: String(error) }));
      return;
    }
    // Rejected commands are user decisions, already reflected by the rejection handling.
    const skipped = verificationReport({ ...verification, requirements: verification.requirements.filter((r) => !(r.kind === 'command' && r.status === 'blocked')) });
    const derivedState: TaskProgress['state'] = hasFailure || blocked.length || this.requirements.some(r => r.state === 'blocked') ? 'blocked' : this.requirements.some(r => r.state === 'pending') ? 'pending' : this.requirements.some(r => r.state === 'unverified') ? 'unverified' : pending.length ? 'pending' : expectedRejections || this.requirements.length ? 'completed' : 'unverified';
    const state: TaskProgress['state'] = derivedState === 'completed' && skipped.length ? 'unverified' : derivedState;
    this.sink!.reportTaskProgress?.({ state, originalRequest: this.originalTask, requirements: this.requirements,
      expectedRejections, cancelled, unresolvedFailures: hasFailure,
      note: expectedRejections ? 'The user-requested stop after rejection was followed. Other requirements retain their recorded status.' : 'Execution status is separate from task progress. Native todo completion is model-reported; semantic correctness is not independently verified.' });
    this.sink!.recordExecution?.('task.progress', { state, requirements: this.requirements, expectedRejections, cancelled, unresolvedFailures: hasFailure });
    if (pending.length || unresolved.length || blocked.length || this.validationErrors.size || this.failedTests.size || skipped.length) {
      const id = this.sink!.announce({ operationType: 'Analyze', description: 'Local task has unresolved work' });
      this.sink!.complete(id, { outcome: 'Failed', resultSummary: [
        'Task completion is unverified. Tool errors and pending checklist items need review.',
        ...pending.map((text) => '- Pending: ' + text),
        ...unresolved.map((entry) => `- Unresolved tool failure: ${entry.tool}${entry.target ? ' ' + relPath(this.root, entry.target) : ''}${entry.advice ? ' — ' + entry.advice : ''}`),
        ...skipped.map((gap) => '- ' + gap),
        ...blocked.map((entry) => '- Blocked by user rejection: ' + entry.tool),
        ...[...this.validationErrors].flatMap(([file, errors]) => errors.map((error) => '- Validation: ' + file + ': ' + error)),
        ...[...this.failedTests].map((command) => '- Failing test: ' + command),
      ].join('\n') });
    }
    if (this.scriptBaselines.size && !verification.requirements.length) {
      const id = this.sink!.announce({ operationType: 'Analyze', description: 'Task requirements need verification' });
      this.sink!.complete(id, { outcome: 'Completed', resultSummary: 'File changes and syntax checks alone do not verify that all requested content or behavior was implemented. Compare each original requirement with the actual resulting files and relevant test results; report any requirement without evidence as unverified.' });
    }
    this.busy = false;
    this.sink!.setAwaitingInput?.(true);
  }
  private readonly steps = new Set<string>();
  private stoppingForLimit = false;

  constructor(private readonly options: OpenCodeAdapterOptions) {
    this.requirements = structuredClone(options.initialRequirements ?? []);
    const p = options.launch.profile;
    this.displayName = `Local agent · OpenCode + Ollama ${options.launch.model} (${p === 'read-only' ? 'read-only' : 'approve edits & commands'})`;
    this.boundary =
      p === 'read-only'
        ? 'OpenCode permissions: edit/bash/web/sub-agents DENIED, reads outside the workspace and of secrets (.env, keys, .git) DENIED. Local Ollama only.'
        : 'OpenCode permissions: every edit and every shell command ASKS (blocked until you decide); web, sub-agents, outside-workspace and secret files DENIED. Local Ollama only.';
  }

  async run(ctx: AgentTaskContext, sink: OperationSink, signal: AbortSignal): Promise<StreamingRunResult> {
    if (!ctx.workspaceRoot) {
      throw new Error('The local agent needs an open workspace folder.');
    }
    this.root = ctx.workspaceRoot;
    this.originalTask = this.options.originalRequirements ?? ctx.description;
    this.stopAfterRejection = expectsStopAfterRejection(ctx.description);
    this.sink = sink;
    this.applier = new NormalizedEventApplier(sink);
    const done = new Promise<StreamingRunResult>((resolve) => (this.finish = resolve));
    const conn = await this.options.connector({ ...this.options.launch, workspaceRoot: ctx.workspaceRoot });
    this.conn = conn;
    const sse = new AbortController();
    // An unexpected server exit fails the task (after a normal end, the result is already settled).
    conn.onExit((detail) => this.finish?.({ outcome: 'failed', message: detail }));
    const streaming = conn.subscribe((ev) => this.onEvent(ev), sse.signal).then(() => {
      if (!sse.signal.aborted) this.finish?.({ outcome: 'failed', message: 'OpenCode event stream closed unexpectedly.' });
    }).catch((err) => {
      if (!sse.signal.aborted) this.finish?.({ outcome: 'failed', message: `OpenCode event stream failed: ${(err as Error).message}` });
    });
    try {
      const resume = this.options.resumeSessionId;
      const session = resume
        ? await conn.request<{ id: string; directory?: string }>('GET', `/session/${encodeURIComponent(resume)}`)
        : await conn.request<{ id: string; directory?: string }>('POST', '/session', { title: ctx.description.slice(0, 100) });
      if (resume && (session?.id !== resume || !session.directory || path.relative(path.resolve(this.root), path.resolve(session.directory)) !== '')) {
        throw new Error('Cannot restore this OpenCode session: its identity or project directory does not match. Use saved-context continuation explicitly instead.');
      }
      this.sessionId = session.id;
      if (resume) {
        const todos = await conn.request<unknown>('GET', `/session/${encodeURIComponent(resume)}/todo`);
        this.updateTodos(todos);
      }
      sink.setSession?.({ provider: 'local', id: session.id, continuity: resume ? 'resumed' : this.options.reconstructedReason ? 'reconstructed' : 'new', ...(!resume && this.options.reconstructedReason ? { recoveryReason: this.options.reconstructedReason } : {}) });
      const op = sink.announce({
        operationType: 'Analyze',
        description: `Local agent session ${resume ? 'restored' : 'started'}: OpenCode${conn.version ? ` ${conn.version}` : ''} + Ollama ${this.options.launch.model}`,
        rationale: this.boundary,
        externalId: session.id,
      });
      sink.complete(op, {
        outcome: 'Completed',
        resultSummary: `Session ${session.id}. Provider restricted to ollama; model ${this.options.launch.model}; context limit ${this.options.launch.contextLimit} tokens.`,
      });
      if (signal.aborted) {
        return { outcome: 'interrupted' };
      }
      await this.prompt(ctx.description, ctx.attachments);
      return await done;
    } finally {
      this.busy = false;
      sse.abort();
      await conn.close();
      await streaming;
      this.conn = undefined;
    }
  }

  async steer(text: string, attachments?: PromptAttachment[]): Promise<void> {
    if (!this.conn || !this.sessionId) {
      throw new Error('The local agent session is not running.');
    }
    this.correctionRequested = false;
    this.userRejected = false;
    this.loopCorrected = false;
    this.retry.clear(); // a new user instruction is a state change
    this.stopAfterRejection = expectsStopAfterRejection(text);
    this.allowCorrection = !/\b(?:do not (?:change|edit)|read.only|only explain|explain only)\b|不要修改|仅解释|只读/i.test(text);
    this.exportChangeRequested = /\b(?:rename|remove|replace|change)\s+(?:the\s+)?(?:public\s+)?(?:exports?|interface)\b|(?:删除|重命名|变更|修改)(?:公开)?(?:导出|接口)/i.test(text);
    await this.prompt(text, attachments);
    // Only after it was accepted; automatic correction prompts never go through steer().
    this.userInstructions.push(text.length > 600 ? text.slice(0, 600) + ' [clipped; full text in native history]' : text);
  }

  async interrupt(): Promise<void> {
    this.cancelling = true;
    this.sink?.reportTaskProgress?.({ state: 'blocked', originalRequest: this.originalTask,
      requirements: this.requirements.map(req => req.state === 'pending' ? { ...req, state: 'blocked', evidence: req.evidence + ' User cancelled execution.' } : req),
      expectedRejections: 0, cancelled: 1, unresolvedFailures: [...this.toolOutcomes.values()].filter(outcome => outcome.status === 'error').length,
      note: 'Execution cancelled by user. Cancellation is not a tool execution failure and does not prove unfinished requirements were completed.' });
    await this.abortTurn();
    this.finish?.({ outcome: 'interrupted' });
  }

  async endSession(): Promise<void> {
    await this.abortTurn();
    this.finish?.({ outcome: 'completed' });
  }

  dispose(): void {
    void this.conn?.close();
  }

  // ------------------------------------------------------------ internals

  private async prompt(text: string, attachments: PromptAttachment[] = [], recovery = false): Promise<void> {
    const { contextLimit, outputLimit } = this.options.launch;
    if (!recovery) {
      this.lastInstruction = text;
      this.compactionRecoveries = 0;
    }
    const system = localWorkflowPrompt(this.options.launch.profile, this.options.workflow, this.root) +
      (contextLimit <= 16384 ? '\n当前上下文较小。每次搜索限定相关目录，每次读取优先不超过120行，每次编辑集中一个定义，保留简短待办。' : '') +
      contextCapsule({ original: this.originalTask, current: text,
        // After compaction the native user messages are only summarized: restate the instruction being worked on.
        instructions: recovery ? [...this.userInstructions.slice(-5).filter((x) => x !== this.lastInstruction), this.lastInstruction] : this.userInstructions.slice(-6),
        progress: this.requirements.map(r => `[${r.state}] ${r.text}`),
        // Approval outcomes: short (the command text itself is in the ledger and native history).
        decisions: this.contextDecisions.slice(-6).map((d) => (d.length > 110 ? d.slice(0, 109) + '…' : d)),
        ledger: [...this.ledger.render(this.ledgerBudget()), ...(this.progress.line() ? [this.progress.line()!] : [])],
      }, Math.min(2500, Math.floor(contextLimit / 5)));
    const mentionedFiles = [...new Set((this.originalTask + '\n' + text).match(/[\w./\\-]+\.(?:[cm]?[jt]sx?|py|md|json)\b/g) ?? [])].slice(0, 12);
    const hints = mentionedFiles.filter((file) => insideWorkspace(this.root, file) && !isSensitive(this.root, file)).map((file) => {
      const absolute = path.resolve(this.root, file);
      return file + (fs.existsSync(absolute) ? ' (exists at this exact workspace-relative path)' : ' (not present at this workspace-relative path)');
    });
    const content = attachmentText(text, attachments) + (hints.length ? '\n\nWorkspace path facts:\n' + hints.join('\n') : '');
    const budget = requestBudget(contextLimit, outputLimit);
    if (recovery) this.sink?.recordExecution?.('context.compaction.recovery', { phase: 'prompt', systemTokensEstimate: estimateTokens(system), promptTokensEstimate: estimateTokens(content), recoveries: this.compactionRecoveries });
    this.sink?.recordExecution?.('context.budget', { ...budget, source: 'configured ceiling; native tool schemas/history are managed by OpenCode', injectedTokensEstimate: estimateTokens(content) + estimateTokens(system), estimation: 'approximate, not a tokenizer measurement' });
    if (estimateTokens(content) + estimateTokens(system) + outputLimit + budget.safety > contextLimit) {
      throw new Error('This message and its attachments exceed the local model context budget. Split the input or refer to workspace files by path.');
    }
    this.steps.clear();
    this.failedAttempts.clear();
    this.lastReply = '';
    this.busy = true;
    this.turnStartedAt = Date.now();
    this.currentToolSignatures.clear();
    this.partProgress.clear();
    this.sink?.setAwaitingInput?.(false);
    await this.conn!.request('POST', `/session/${this.sessionId}/prompt_async`, {
      model: { providerID: 'ollama', modelID: this.options.launch.model },
      system,
      parts: [{ type: 'text', text: content }, ...attachments.filter((a) => a.mime.startsWith('image/')).map((a) => ({ type: 'file', mime: a.mime, filename: a.name, url: `data:${a.mime};base64,${a.data}` }))],
    });
  }

  private async abortTurn(): Promise<void> {
    if (this.conn && this.sessionId && this.busy) {
      try {
        await this.conn.request('POST', `/session/${this.sessionId}/abort`);
      } catch {
        /* server may already be gone */
      }
    }
  }

  private onEvent(ev: { type: string; properties: any }): void {
    const sink = this.sink!;
    const p = ev.properties ?? {};
    const eventSession = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
    if (eventSession && this.sessionId && eventSession !== this.sessionId) {
      return;
    }
    if (this.sessionId && eventSession === this.sessionId && ev.type !== 'message.part.delta' && p.part?.type !== 'reasoning') {
      sink.recordExecution?.(ev.type, p);
    }
    switch (ev.type) {
      case 'todo.updated':
        this.updateTodos(p.todos);
        return;
      case 'message.updated': {
        const info = p.info ?? {};
        if (info.role === 'user') {
          this.userMessages.add(info.id);
        } else if (info.role === 'assistant') {
          if (info.summary === true && !this.summaryMessages.has(info.id)) {
            this.summaryMessages.add(info.id);
            for (const [partId, messageId] of this.textMessages) if (messageId === info.id) this.texts.delete(partId);
          }
          if (!this.assistantMessages.has(info.id)) this.correctionPending = false;
          this.assistantMessages.add(info.id);
          // Provider-reported tokens of a finished reply, once per message (diagnostics only).
          if (info.time?.completed && info.tokens && !this.usageReported.has(info.id)) {
            this.usageReported.add(info.id);
            sink.reportUsage?.({
              inputTokens: (info.tokens.input ?? 0) + (info.tokens.cache?.read ?? 0) + (info.tokens.cache?.write ?? 0),
              outputTokens: (info.tokens.output ?? 0) + (info.tokens.reasoning ?? 0),
              cachedInputTokens: info.tokens.cache?.read,
            });
            const occupancy = contextOccupancy(this.options.launch.contextLimit,
              (info.tokens.input ?? 0) + (info.tokens.cache?.read ?? 0) + (info.tokens.cache?.write ?? 0) + (info.tokens.output ?? 0));
            if (occupancy) sink.recordExecution?.('context.occupancy', { owner: 'local', ...occupancy, management: 'native auto-compaction (OpenCode)' });
            // A summary request's usage covers the pre-compaction history, not the context after it.
            if (!this.summaryMessages.has(info.id)) {
              const used = (info.tokens.input ?? 0) + (info.tokens.cache?.read ?? 0) + (info.tokens.cache?.write ?? 0) + (info.tokens.output ?? 0);
              this.lastContextTokens = used > 0 ? used : this.lastContextTokens;
              // This request's prompt included results of reads requested by earlier messages, not its own.
              for (const messageId of [...this.pendingReads.keys()]) if (messageId !== info.id) this.pendingReads.delete(messageId);
            }
          }
          if (info.finish === 'length' && !this.limitedMessages.has(info.id) && (!info.time?.created || info.time.created >= this.turnStartedAt)) {
            this.limitedMessages.add(info.id);
            const { contextLimit, outputLimit } = this.options.launch;
            const stop = lengthStopCause(info.tokens, contextLimit, outputLimit);
            const used = stop.contextTokens !== undefined ? ` (reported: ${stop.contextTokens} tokens in context, ${stop.outputTokens} output)` : ' (no token usage was reported)';
            const [title, explanation] = stop.cause === 'context'
              ? ['Local model context window full / 本地模型上下文窗口已满',
                `The reply stopped because the context window (${contextLimit} tokens configured) was full${used}. Large file reads fill it quickly: read only the needed line ranges or search first. / 上下文窗口已满，请只读取所需行范围或先搜索。`]
              : stop.cause === 'output'
                ? ['Local model output limit reached / 本地模型输出达到上限',
                  `The model stopped at its output limit (${outputLimit} tokens configured)${used}. Break the task into smaller steps. / 输出达到上限，请将任务拆成较小步骤。`]
                : ['Local model reply truncated (cause unknown) / 本地模型回复被截断（原因未知）',
                  `The runtime reported a length stop, but the usage metrics do not identify the limit${used}; configured context ${contextLimit}, output ${outputLimit} tokens. / 运行时报告长度截断，但用量数据无法确定是哪项上限。`];
            const op = sink.announce({ operationType: 'Analyze', description: title });
            sink.complete(op, { outcome: 'Failed', resultSummary: `${explanation} This is not evidence that files were created or the task completed; check the recorded Edit operations. / 截断不代表文件已创建或任务完成，请查看实际编辑记录。` });
          }
          // No silent model substitution: every reply must come from the selected local model.
          if (info.providerID && (info.providerID !== 'ollama' || info.modelID !== this.options.launch.model) && !this.modelViolation) {
            this.modelViolation = true;
            const op = sink.announce({ operationType: 'Analyze', description: `Model mismatch: reply came from ${info.providerID}/${info.modelID}` });
            sink.complete(op, { outcome: 'Failed', resultSummary: 'Stopped: the agent did not use the selected local model.' });
            void this.abortTurn().then(() => this.finish?.({ outcome: 'failed', message: `OpenCode used ${info.providerID}/${info.modelID} instead of ollama/${this.options.launch.model}.` }));
          }
        }
        return;
      }
      case 'message.part.updated':
        return this.onPart(p.part);
      case 'message.part.delta': {
        const part = this.partProgress.get(p.partID);
        if (part && p.field === 'text' && typeof p.delta === 'string') {
          part.characters += p.delta.length;
          sink.setProgress?.(part.phase, part.characters);
        }
        return;
      }
      case 'permission.asked':
        void this.onPermission(p).catch((error) => {
          const message = `OpenCode approval failed: ${(error as Error).message}`;
          const op = sink.announce({ operationType: 'Analyze', description: 'Could not complete tool approval / 工具审批失败' });
          sink.complete(op, { outcome: 'Failed', resultSummary: message });
          this.finish?.({ outcome: 'failed', message });
        });
        return;
      case 'session.compacted':
        if (eventSession !== this.sessionId) return;
        // Earlier read results are now only summarized; the context size is unknown until the next reply.
        this.compactionEpoch++;
        this.lastContextTokens = undefined;
        this.pendingReads.clear();
        this.onCompacted();
        return;
      case 'session.idle':
        this.finishLocalTurn();
        return;
      case 'session.status':
        if (p.status?.type === 'busy') {
          this.busy = true;
          if (this.compactionRecovery === 'prompted') this.compactionRecovery = 'none';
        } else if (p.status?.type === 'idle' && this.busy && !this.stoppingForLimit) {
          this.finishLocalTurn();
        } else if (p.status?.type === 'retry') {
          sink.log(`[opencode] retrying: ${p.status.message ?? ''}`);
        }
        return;
      case 'session.error': {
        const err = p.error ?? {};
        if (err.name === 'MessageAbortedError') {
          return;
        }
        const msg = err.data?.message ?? err.message ?? err.name ?? 'unknown error';
        const op = sink.announce({ operationType: 'Analyze', description: `Agent error: ${String(msg).slice(0, 140)}` });
        sink.complete(op, { outcome: 'Failed', resultSummary: String(msg) });
        this.finish?.({ outcome: 'failed', message: String(msg) });
        return;
      }
      default:
        return;
    }
  }

  private onPart(part: any): void {
    if (this.cancelling) return;
    if (!part) {
      return;
    }
    if (part.type === 'step-start' && this.busy && typeof part.id === 'string') {
      this.steps.add(part.id);
      if (this.steps.size > 48 && !this.stoppingForLimit) {
        this.stoppingForLimit = true;
        const message = 'Local turn stopped after 48 model steps. Inspect the recorded results before continuing this session.';
        const op = this.sink!.announce({ operationType: 'Analyze', description: 'Local agent step limit reached' });
        this.sink!.complete(op, { outcome: 'Failed', resultSummary: message });
        void this.abortTurn().finally(() => this.finish?.({ outcome: 'failed', message }));
      }
    }
    if ((part.type === 'reasoning' || part.type === 'text') && !this.userMessages.has(part.messageID)) {
      const progress = { phase: part.type === 'reasoning' ? 'thinking' as const : 'answering' as const, characters: typeof part.text === 'string' ? part.text.length : 0 };
      this.partProgress.set(part.id, progress);
      this.sink?.setProgress?.(progress.phase, progress.characters);
    }
    if (part.type === 'text') {
      if (!this.userMessages.has(part.messageID) && !this.summaryMessages.has(part.messageID) && typeof part.text === 'string') {
        this.texts.set(part.id, part.text);
        this.textMessages.set(part.id, part.messageID);
      }
      return;
    }
    if (part.type !== 'tool') {
      return;
    }
    this.sink?.setProgress?.('tool', 0);
    const key = part.callID ?? part.id;
    const state = part.state ?? {};
    const input = state.input ?? {};
    if (part.tool === 'edit' && typeof input.oldString === 'string' && !this.editInputs.has(key)) this.editInputs.set(key, input);
    if (part.tool === 'read' && input && typeof input === 'object') this.readInputs.set(key, input);
    if (part.tool === 'read' && state.status === 'completed' && this.readEstimates.has(key)) {
      const r = this.readEstimates.get(key)!;
      this.readEstimates.delete(key);
      const list = this.priorReads.get(r.file) ?? [];
      list.push({ startLine: r.estimate.startLine, endLine: r.estimate.endLine, fingerprint: r.fingerprint, epoch: this.compactionEpoch });
      this.priorReads.set(r.file, list.slice(-8));
    }
    if (/^(bash|shell)$/i.test(String(part.tool)) && typeof input.workdir === 'string') this.bashWorkdirs.set(key, input.workdir);
    if (state.status === 'pending' || state.status === 'running') this.runningTools.add(key);
    else this.runningTools.delete(key);
    // After this part's evidence is recorded (same synchronous handler), resume a deferred recovery.
    if (this.compactionRecovery === 'due') queueMicrotask(() => this.maybeRecoverFromCompaction());
    if ((state.status === 'completed' || state.status === 'error') && this.shellBaselines.has(key)) this.recordShellChanges(key);
    if ((state.status === 'completed' || state.status === 'error') && !this.finishedToolCalls.has(key)) {
      this.finishedToolCalls.add(key);
      const signature = /^(bash|shell|powershell)$/i.test(part.tool) && typeof input.command === 'string'
        ? String(part.tool) + JSON.stringify({ command: input.command.trim(), cwd: input.workdir ?? input.cwd ?? this.root })
        : String(part.tool) + JSON.stringify(input);
      const file = input.filePath ?? input.file_path;
      this.currentToolSignatures.add(signature);
      const target = typeof file === 'string' ? path.resolve(this.root, file) : undefined;
      // Exit 0 is not success when the output itself shows a failure (pipelines, non-terminating shell errors).
      const exitZeroFailure = /^(bash|shell|powershell)$/i.test(part.tool) && state.status === 'completed' && !(typeof state.metadata?.exit === 'number' && state.metadata.exit !== 0)
        ? failureDespiteExitZero(commandOutput(state)) : undefined;
      if (exitZeroFailure) this.sink!.recordExecution?.('command.exit-zero-failure', { callID: key, cause: exitZeroFailure.cause, location: exitZeroFailure.location, detail: exitZeroFailure.detail });
      const successful = state.status === 'completed' && !(typeof state.metadata?.exit === 'number' && state.metadata.exit !== 0) && !exitZeroFailure;
      if (successful && target && /^(edit|write|multiedit|patch)$/i.test(part.tool)) {
        for (const [oldKey, outcome] of this.toolOutcomes) {
          if (outcome.status === 'error' && outcome.target === target && /^(edit|write|multiedit|patch)$/i.test(outcome.tool)) this.toolOutcomes.delete(oldKey);
        }
      }
      const disposition = this.deniedTools.get(key);
      if (successful && part.tool === 'todowrite') {
        for (const [oldSignature, old] of this.toolOutcomes) {
          if (old.tool === 'todowrite' && old.status === 'error' && old.invalidArguments) {
            this.toolOutcomes.delete(oldSignature);
            this.sink!.recordExecution?.('tool.recovered', { callID: key, tool: part.tool, priorSignature: oldSignature,
              evidence: 'A valid native checklist replacement superseded an earlier rejected invalid-arguments update; task requirements are evaluated separately.' });
          }
        }
      }
      if (successful && this.toolOutcomes.get(signature)?.status === 'error') {
        this.sink!.recordExecution?.('tool.recovered', { callID: key, tool: part.tool, signature, evidence: 'The same tool and arguments succeeded after an earlier recorded failure.' });
      }
      // Exact repeats keep the established rule below (stop after three, user decides); varied-argument loops get one correction.
      const identicalStop = state.status === 'error' && (this.failedAttempts.get(signature) ?? 0) + 1 >= 3;
      const failureAdvice = this.trackOutcome(String(part.tool), input, state, target, successful, !!disposition, identicalStop);
      // User decisions (rejections, cancellations) are not tool evidence.
      if (!disposition) this.observeEvidence(key, String(part.tool), input, state, target, successful, signature);
      this.observeProgress(String(part.tool), input);
      this.sink!.recordExecution?.('tool.disposition', { callID: key, tool: part.tool,
        executionStatus: state.status, disposition: disposition ?? (successful ? 'succeeded' : 'recoverable-error'),
        note: successful || disposition ? 'Recorded tool outcome; task progress is evaluated separately.' : 'Recovery is possible; if not resolved, this remains a failure at turn end.' });
      this.toolOutcomes.set(signature, { status: disposition ?? (successful ? 'completed' : 'error'), tool: String(part.tool), target,
        invalidArguments: state.status === 'error' && /invalid arguments|SchemaError|expected schema/i.test(String(state.error ?? '')), advice: failureAdvice });
      if (state.status === 'error' && !disposition) {
        const count = (this.failedAttempts.get(signature) ?? 0) + 1;
        this.failedAttempts.set(signature, count);
        if (count >= 3 && !this.stoppingForLimit && !this.correctionPending) {
          this.stoppingForLimit = true;
          const message = 'The same tool action failed three times. Inspect its arguments and results before continuing the saved session.';
          const id = this.sink!.announce({ operationType: 'Analyze', description: 'Repeated unsuccessful local action' });
          this.sink!.complete(id, { outcome: 'Failed', resultSummary: message });
          void this.abortTurn().finally(() => this.finish?.({ outcome: 'failed', message }));
        }
      } else {
        this.failedAttempts.delete(signature);
      }
      if (state.status === 'completed' && part.tool === 'todowrite' && Array.isArray(input.todos)) {
        this.updateTodos(input.todos);
      }
    }
    // Live preview while the model is still writing an edit's arguments (display only).
    if (state.status === 'pending' && /^(edit|multiedit|write|patch)$/i.test(String(part.tool)) && !this.announced.has(key)) {
      const text = typeof input.content === 'string' ? input.content : typeof input.newString === 'string' ? input.newString : typeof state.raw === 'string' ? state.raw : '';
      // Empty text = this runtime does not stream edit arguments: the UI shows "generating; review when complete".
      this.sink?.setPreview?.({ tool: String(part.tool), filePath: typeof input.filePath === 'string' ? relPath(this.root, input.filePath) : undefined, text });
      return;
    }
    if (part.tool === 'json_edit' && (input.action === 'apply' || !input.action || input.action === 'edit') && state.status === 'running' && !this.announced.has(key)) return;
    if (!this.announced.has(key) && (state.status === 'running' || state.status === 'completed' || state.status === 'error') && (Object.keys(input).length || state.status === 'error')) {
      this.flushTexts();
      this.announced.add(key);
      this.sink?.setPreview?.(undefined);
      this.applier!.apply({
        type: 'operation.announced',
        key,
        op: mapToolCall({ tool: typeof part.tool === 'string' ? part.tool : 'unknown', input, workspaceRoot: this.root, externalId: key, readText: this.options.readText ?? readTextSafe }),
      });
    }
    if (state.status === 'completed') {
      if (/^(bash|shell)$/i.test(part.tool) && typeof input.command === 'string' && /\b(test|pytest|jest|vitest)\b/i.test(input.command) && typeof state.metadata?.exit === 'number') {
        if (state.metadata.exit === 0 && !failureDespiteExitZero(commandOutput(state))) {
          this.failedTests.delete(input.command.trim());
          this.sawPassingTest = true;
        }
        else this.failedTests.add(input.command.trim());
      }
      const baseline = this.approvedScripts.get(key);
      if (baseline) {
        const actual = (this.options.readText ?? readTextSafe)(path.resolve(this.root, baseline.file));
        if (actual !== undefined) {
          const problems = scriptChangeRisks(baseline.file, baseline.before, actual).filter((risk) => risk.startsWith('New syntax error:'));
          if (problems.length) {
            this.validationErrors.set(baseline.file, problems);
            const check = this.sink!.announce({ operationType: 'Analyze', description: 'Post-edit syntax validation failed: ' + baseline.file });
            this.sink!.complete(check, { outcome: 'Failed', resultSummary: problems.join('\n') });
          } else this.validationErrors.delete(baseline.file);
        }
        this.approvedScripts.delete(key);
      }
      const md = state.metadata ?? {};
      const isShell = /^(bash|shell)$/i.test(part.tool);
      const exit = typeof md.exit === 'number' ? md.exit : undefined;
      this.applier!.apply({
        type: 'operation.completed',
        key,
        completion: {
          outcome: isShell && exit !== undefined && exit !== 0 ? 'Failed' : 'Completed',
          resultSummary: isShell ? `Exit code ${exit ?? 'unknown'}.${exit ? ' ' + failureExcerpt(String(md.output ?? state.output ?? '')) : ''}`.trim() : String(state.title ?? 'Completed'),
          command: isShell ? { exitCode: exit, stdout: String(md.output ?? state.output ?? ''), outputCombined: true, finishedAt: new Date().toISOString() } : undefined,
        },
      });
    } else if (state.status === 'error') {
      this.applier!.apply({ type: 'operation.completed', key, completion: { outcome: 'Failed', resultSummary: String(state.error ?? 'Tool failed') } });
    }
  }

  private updateTodos(todos: unknown): void {
    if (!Array.isArray(todos)) return;
    const next = nativeRequirements(todos);
    const present = new Set(next.map(item => item.text));
    this.requirements = [...next, ...this.requirements.filter(item => !present.has(item.text)).map(item => item.state === 'completed' ? item : {
      ...item, state: 'unverified' as const, evidence: 'Omitted from a later native checklist without a recorded completion. Re-add the item with its actual status; omission is not completion.',
    })];
    this.pendingTodos.clear();
    for (const [index, todo] of todos.slice(0, 30).entries()) {
      if (typeof todo?.content === 'string' && !['completed', 'cancelled'].includes(todo.status)) {
        this.pendingTodos.set(String(index), todo.content.slice(0, 300));
      }
    }
  }

  /** OpenCode blocks the tool until we reply: this is real interception. */
  private async onPermission(req: any): Promise<void> {
    if (!req?.id || this.handledPermissions.has(req.id)) {
      return;
    }
    this.handledPermissions.add(req.id);
    if (this.stoppingForLimit) {
      await this.conn?.request('POST', `/permission/${req.id}/reply`, { reply: 'reject', message: 'This turn reached its model step limit.' });
      return;
    }
    const sink = this.sink!;
    const key: string = req.tool?.callID ?? `perm:${req.id}`;
    if (req.permission === 'read') return this.onReadPermission(req, key);
    let opId = this.applier!.operationId(key);
    const md = req.metadata ?? {};
    // OpenCode's permission diff is display-trimmed (common indentation removed from every line), so it is not
    // a patch of the file. Rebuild the actual result from the current file and review an exact diff instead.
    const editBefore = req.permission === 'edit' && md.filepath ? (this.options.readText ?? readTextSafe)(path.resolve(this.root, String(md.filepath))) : undefined;
    const editAfter = req.permission === 'edit' && typeof md.diff === 'string' ? applyAgentDiff(editBefore ?? '', md.diff) : undefined;
    const exactDiff = editAfter ? createUnifiedDiff(editBefore ?? '', editAfter.text) ?? (editAfter.restoredIndent ? undefined : md.diff) : undefined;
    if (!opId) {
      const tool = req.permission === 'edit' ? 'edit' : req.permission === 'bash' ? 'bash' : req.permission;
      const op = mapToolCall({
        tool,
        input: req.permission === 'bash' ? { command: md.command ?? (req.patterns ?? []).join(' ') } : { filePath: md.filepath },
        workspaceRoot: this.root,
        externalId: key,
        unifiedDiff: exactDiff,
      });
      this.announced.add(key);
      this.applier!.apply({ type: 'operation.announced', key, op });
      opId = this.applier!.operationId(key)!;
    } else if (req.permission === 'edit' && exactDiff && md.filepath) {
      // Announced earlier from the raw arguments, whose exact text may not match (OpenCode matches more
      // leniently). Its permission request carries the real result: make it reviewable before approval.
      sink.attachChanges?.(opId, mapToolCall({ tool: 'edit', input: { filePath: md.filepath }, workspaceRoot: this.root, externalId: key, unifiedDiff: exactDiff }));
    }
    this.pendingPermissions.add(req.id);
    const reply = async (r: 'once' | 'reject', message?: string) => {
      this.pendingPermissions.delete(req.id);
      if (r === 'reject' && !this.deniedTools.has(key)) this.deniedTools.set(key, this.stopAfterRejection ? 'expected-rejection' : 'blocked');
      sink.recordExecution?.('permission.reply.requested', { sessionID: this.sessionId, permissionID: req.id, reply: r, message });
      try {
        await this.conn?.request('POST', `/permission/${req.id}/reply`, message ? { reply: r, message } : { reply: r });
        sink.recordExecution?.('permission.reply.confirmed', { sessionID: this.sessionId, permissionID: req.id, reply: r });
      } catch (err) {
        sink.recordExecution?.('permission.reply.failed', { sessionID: this.sessionId, permissionID: req.id, error: String(err) });
        throw new Error(`Permission reply could not be confirmed; check actual files before retrying: ${(err as Error).message}`);
      }
    };
    // Policy checks before involving the user.
    if (this.options.launch.profile === 'read-only') {
      sink.autoDecide(opId, 'rejected', 'read-only profile');
      return reply('reject', 'Read-only session: changes and commands are not allowed.');
    }
    if (req.permission === 'edit') {
      const file = String(md.filepath ?? (req.patterns ?? [])[0] ?? '');
      if (!file || !insideWorkspace(this.root, file)) {
        sink.autoDecide(opId, 'rejected', `edit outside the workspace: ${file}`);
        return reply('reject', `Edits outside the workspace are not allowed. Use an absolute path inside ${JSON.stringify(this.root)}. Do not retry in a temporary directory.`);
      }
      if (isSensitive(this.root, file)) {
        sink.autoDecide(opId, 'rejected', `protected file: ${relPath(this.root, file)}`);
        return reply('reject', 'This file is protected (.git, secrets, keys).');
      }
    } else if (req.permission !== 'bash') {
      sink.autoDecide(opId, 'rejected', `permission "${req.permission}" is not granted to the local agent`);
      return reply('reject', `"${req.permission}" is not allowed in this session.`);
    }
    const command = String(md.command ?? '');
    const destructive = req.permission === 'bash' ? destructiveReason(command) : undefined;
    const warn = destructive ? `⚠ potentially destructive command (${destructive})` : undefined;
    const shellNotes = req.permission === 'bash' ? shellFileNote(command) : [];
    // An identical rerun with nothing changed since its failure: inform the reviewer (the decision stays theirs).
    const repeat = req.permission === 'bash' && command ? this.ledger.unchangedFailure(command) : undefined;
    if (repeat) {
      shellNotes.push(`⚠ This exact command already failed${repeat.cause ? ` (${repeat.cause})` : ''}${repeat.count > 1 ? ` ${repeat.count} times` : ''} and no files changed since; it will most likely fail the same way.`);
      sink.recordExecution?.('command.unchanged-repeat', { command: command.slice(0, 300), cause: repeat.cause, failures: repeat.count, failedOps: repeat.operationIds });
    }
    const file = String(md.filepath ?? (req.patterns ?? [])[0] ?? '');
    const before = editBefore;
    const after = editAfter?.text;
    // OpenCode asks only after its matcher found oldString, but some of its matchers are approximate (a block
    // whose first and last lines match). Tolerant matches (line endings, whitespace, indentation, escapes) are
    // valid; a match whose text differs from the agent's oldString replaces something the agent did not intend.
    const intended = this.editInputs.get(key);
    if (req.permission === 'edit' && before !== undefined && typeof intended?.oldString === 'string' && intended.oldString && !textOccurs(before, intended.oldString)) {
      sink.autoDecide(opId, 'rejected', 'oldString does not occur in the file (even ignoring whitespace and line endings); the runtime matched a different block approximately');
      return reply('reject', `Your oldString does not occur in ${relPath(this.root, file)}, even ignoring whitespace, indentation and line endings, so the edit would replace a different block. It was not applied. Copy the exact current text from the file and resubmit:\n${currentExcerpt(before, intended.oldString)}`);
    }
    const unverifiedDiff = req.permission === 'edit' && typeof md.diff === 'string' && !editAfter
      ? ['Preview unavailable: the runtime diff does not match the current file (it may have changed). There is no reviewable result; reject and ask the agent to re-read the file.'] : [];
    const risks = after !== undefined ? scriptChangeRisks(file, before ?? '', after) : [...unverifiedDiff];
    if (after !== undefined && /\.json$/i.test(file)) risks.push(...validateJsonCandidate(file, before ?? '', after));
    if (risks.some((risk) => risk.startsWith('New syntax error:') || risk.startsWith('New JSON is invalid') || risk.startsWith('Original JSON is invalid') || risk.includes('removed unexpectedly') || risk.includes('lost ') || risk.includes('duplicate object IDs'))) {
      sink.autoDecide(opId, 'rejected', risks.join('\n'));
      // Common local-model cause: escape sequences written literally instead of real line breaks.
      const literalEscapes = ((after ?? '').match(/\\n/g) ?? []).length > (before?.match(/\\n/g) ?? []).length
        ? '\nThe new text contains literal "\\n" character pairs where line breaks were intended. Send real line breaks in newString.' : '';
      return reply('reject', 'The proposed file failed deterministic validation. Correct these issues and resubmit a focused edit:\n' + risks.join('\n') + literalEscapes);
    }
    if (!this.exportChangeRequested && /preserv[\s\S]{0,120}(?:exports|public interface)/i.test(this.originalTask) && risks.some((risk) => risk.startsWith('Removed public export:'))) {
      sink.autoDecide(opId, 'rejected', risks.join('\n'));
      return reply('reject', 'The original task explicitly requires preserving public exports. Keep the exported names and module conventions while making the targeted fix.\n' + risks.join('\n'));
    }
    if (req.permission === 'edit' && /(^|[\\/])(__tests__|tests?)([\\/]|$)|[._](test|spec)\.[^\\/]+$/i.test(file)) {
      risks.push('Test file change: verify it implements an explicitly requested test update. Never weaken assertions to hide a source defect.');
    }
    const { decision, reason } = await sink.requestDecision(opId, [warn, ...shellNotes, ...risks].filter(Boolean).join('\n') || undefined);
    if (decision === 'approved' && !this.stoppingForLimit) {
      this.contextDecisions.push(`approved ${req.permission}: ${file || command}`);
      // Snapshot files a shell command visibly touches, so the actual change can be recorded after it runs.
      if (req.permission === 'bash' && shellNotes.length) this.shellBaselines.set(key, this.shellSnapshot(command, this.bashWorkdirs.get(key)));
      if (req.permission === 'edit' && (before !== undefined || after !== undefined) && !this.scriptBaselines.has(file)) this.scriptBaselines.set(file, before ?? '');
      if (req.permission === 'edit' && this.options.diagnostics && !this.diagnosticBaselines.has(file)) {
        this.diagnosticBaselines.set(file, this.options.diagnostics(path.resolve(this.root, file)));
      }
      if (req.permission === 'edit' && (before !== undefined || after !== undefined)) this.approvedScripts.set(key, { file, before: before ?? '' });
      sink.markRunning(opId, req.permission === 'edit' ? 'Approved by user; OpenCode applies this edit' : 'Approved by user; OpenCode runs this command');
      return reply('once');
    }
    this.userRejected = true;
    this.contextDecisions.push(`${decision}: ${reason ?? 'No reason supplied'}`);
    this.deniedTools.set(key, decision === 'cancelled' ? 'cancelled' : this.stopAfterRejection ? 'expected-rejection' : 'blocked');
    return reply('reject', reason ?? (decision === 'cancelled' ? 'Task stopped.' : 'Rejected by the user.'));
  }

  /**
   * Reads are answered automatically (never shown to the user): allowed unless the result would overflow the
   * context window or repeats an unchanged read still in context. Secrets are denied natively before this.
   */
  private async onReadPermission(req: any, key: string): Promise<void> {
    const input = this.readInputs.get(key) ?? {};
    const rel = String(input.filePath ?? (req.patterns ?? [])[0] ?? '');
    const absolute = path.resolve(this.root, rel);
    const file = relPath(this.root, absolute);
    let text: string | undefined;
    try {
      text = fs.statSync(absolute).isFile() ? (this.options.readText ?? readTextSafe)(absolute) : undefined;
    } catch {
      text = undefined; // missing file: let the tool report it
    }
    let decision: ReturnType<typeof decideRead> = { allow: true };
    if (text !== undefined) {
      const estimate = estimateReadResult(text, typeof input.offset === 'number' ? input.offset : undefined, typeof input.limit === 'number' ? input.limit : undefined);
      const fingerprint = fileFingerprint(absolute);
      const signature = `${file}:${estimate.startLine}-${estimate.endLine}:${fingerprint}:${this.compactionEpoch}`;
      const { contextLimit, outputLimit } = this.options.launch;
      decision = decideRead({ file, estimate, fingerprint, contextTokens: this.lastContextTokens, pendingTokens: this.pendingReadTokens, contextLimit, outputLimit,
        prior: this.priorReads.get(file) ?? [], epoch: this.compactionEpoch, redundantRejectedBefore: this.redundantRejected.has(signature) });
      if (decision.allow) {
        const messageId = String(req.tool?.messageID ?? 'unknown');
        this.pendingReads.set(messageId, (this.pendingReads.get(messageId) ?? 0) + estimate.tokens);
        this.readEstimates.set(key, { file, estimate, fingerprint });
      } else if (decision.kind === 'redundant') this.redundantRejected.add(signature);
    }
    this.sink?.recordExecution?.('read.guard', { file, decision: decision.allow ? 'allow' : decision.kind, reason: decision.allow ? undefined : decision.reason,
      contextTokens: this.lastContextTokens, pendingReadTokens: this.pendingReadTokens });
    if (!decision.allow) {
      const opId = this.applier!.operationId(key);
      if (opId) this.sink!.autoDecide(opId, 'rejected', decision.reason);
      this.deniedTools.set(key, 'guarded');
    }
    await this.conn?.request('POST', `/permission/${req.id}/reply`, decision.allow ? { reply: 'once' } : { reply: 'reject', message: decision.message });
  }

  /** Passive: classifies the finished tool call against the ledger and reports a signal once per streak. */
  private observeProgress(tool: string, input: any): void {
    const search = /^(grep|glob|list|search|codesearch)$/i.test(tool) ? `${tool} ${JSON.stringify(input)}` : undefined;
    for (const signal of this.progress.step(this.ledger.snapshot(), search)) {
      this.sink?.recordExecution?.('progress.signal', { ...signal, summary: this.progress.summary() });
      const title = signal.kind === 'repeated-investigation' ? 'Repeated investigation / 重复调查'
        : signal.kind === 'no-new-evidence' ? 'No new evidence / 没有新的证据' : 'No verified progress / 没有已验证的进展';
      const op = this.sink!.announce({ operationType: 'Analyze', description: title });
      this.sink!.complete(op, { outcome: 'Completed', resultSummary: signal.message + ' Observation only; the agent was not interrupted.' });
    }
  }

  /** Adds one finished tool call to the evidence ledger (actual results only). */
  private observeEvidence(key: string, tool: string, input: any, state: any, target: string | undefined, ok: boolean, signature: string): void {
    const base = { ok, seq: this.toolSeq, operationId: this.applier?.operationId(key), tool, signature,
      output: typeof state.metadata?.output === 'string' ? state.metadata.output : typeof state.output === 'string' ? state.output : undefined,
      error: typeof state.error === 'string' ? state.error : undefined };
    const file = target ? relPath(this.root, target) : undefined;
    if (/^(bash|shell|powershell)$/i.test(tool) && typeof input.command === 'string') {
      this.ledger.observe({ ...base, kind: 'command', command: input.command, exitCode: typeof state.metadata?.exit === 'number' ? state.metadata.exit : undefined,
        files: commandFiles(input.command).filter((f) => insideWorkspace(this.root, f)), validation: TEST_COMMAND.test(input.command), output: ok ? base.output : undefined, error: ok ? undefined : base.error ?? base.output });
    } else if (/^(read|view)$/i.test(tool) && file) {
      const offset = typeof input.offset === 'number' ? input.offset : undefined;
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      this.ledger.observe({ ...base, kind: 'read', file, range: offset || limit ? `${offset ?? 1}-${limit ? (offset ?? 1) + limit - 1 : ''}` : undefined, output: undefined });
    } else if (tool === 'json_edit' && file && input.action !== undefined && !['apply', 'edit'].includes(String(input.action))) {
      // json_edit's inspection actions (e.g. "read") do not change the file.
      this.ledger.observe({ ...base, kind: 'read', file, range: String(input.action), output: undefined });
    } else if (/^(edit|write|multiedit|patch|json_edit)$/i.test(tool) && file) {
      this.ledger.observe({ ...base, kind: 'edit', file, output: undefined });
    } else if (!ok) {
      this.ledger.observe({ ...base, kind: 'read', file, output: undefined }); // other tools: only failures are evidence
    }
  }

  /** Ledger snapshot in the execution record (history, including stale and resolved entries). */
  private recordLedger(): void {
    const entries = this.ledger.snapshot();
    if (!entries.length) return;
    const lines = this.ledger.render(this.ledgerBudget());
    this.sink?.recordExecution?.('evidence.ledger', { entries: entries.slice(0, 80), total: entries.length, capsuleLines: lines.length, capsuleTokensEstimate: estimateTokens(lines.join('\n')),
      source: 'recorded tool results; model claims kept separately as unverified' });
  }

  private ledgerBudget(): number {
    return Math.max(120, Math.min(500, Math.floor(this.options.launch.contextLimit / 50)));
  }

  /** Content fingerprints of the files a shell command names (undefined = absent). Read-only. */
  private shellSnapshot(command: string, workdir?: string) {
    const { effects, unverifiable } = shellFileEffects(command);
    const base = workdir && insideWorkspace(this.root, workdir) ? path.resolve(this.root, workdir) : this.root;
    const files = new Map<string, string | undefined>();
    const notes = [...unverifiable];
    for (const p of effects.flatMap((e) => e.paths)) {
      const abs = path.resolve(base, p);
      if (!insideWorkspace(this.root, abs)) { notes.push(`${p} is outside the workspace (not tracked)`); continue; }
      files.set(abs, fileFingerprint(abs));
    }
    return { command, files, unverifiable: notes };
  }

  /** After an approved shell command finished: record the file changes actually observed on disk. */
  private recordShellChanges(key: string): void {
    const baseline = this.shellBaselines.get(key)!;
    this.shellBaselines.delete(key);
    const changed: string[] = [];
    const seq = this.toolSeq + 1; // the shell command's own sequence number (assigned by trackOutcome next)
    for (const [abs, before] of baseline.files) {
      const after = fileFingerprint(abs);
      if (after === before) continue;
      const rel = relPath(this.root, abs);
      changed.push(`${rel} (${before === undefined ? 'created' : after === undefined ? 'deleted' : 'modified'})`);
      this.changedFiles.add(rel);
      this.changeLog.push({ file: rel, seq });
      this.retry.touch(abs, true);
      this.ledger.observe({ kind: 'edit', ok: true, seq, tool: 'shell', file: rel, operationId: this.applier?.operationId(key) });
    }
    if (!changed.length && !baseline.unverifiable.length) return;
    const sink = this.sink!;
    const summary = [
      ...(changed.length ? [`Detected on disk: ${changed.join(', ')}.`] : baseline.files.size ? ['No change detected in the named files.'] : []),
      ...(baseline.unverifiable.length ? [`Scope not verified: ${baseline.unverifiable.join('; ')}. Other files may have changed.`] : []),
      'Changed outside the patch review; inspect the files before relying on them.',
    ].join(' ');
    sink.recordExecution?.('shell.file-changes', { command: baseline.command.slice(0, 300), detected: changed, unverifiable: baseline.unverifiable });
    const op = sink.announce({ operationType: 'Analyze', description: changed.length ? `Shell command changed files: ${changed.join(', ')}`.slice(0, 160) : 'Shell command: file changes not verifiable' });
    sink.complete(op, { outcome: 'Completed', resultSummary: summary });
  }

  /** Classifies a finished tool call from its actual result; returns concise advice for a failure. */
  private trackOutcome(tool: string, input: any, state: any, target: string | undefined, successful: boolean, decided: boolean, identicalStop = false): string | undefined {
    const seq = ++this.toolSeq;
    const shell = /^(bash|shell|powershell)$/i.test(tool);
    const changes = /^(edit|write|multiedit|patch)$/i.test(tool);
    const exitCode = typeof state.metadata?.exit === 'number' ? state.metadata.exit : undefined;
    if (shell && typeof input.command === 'string') this.commandRuns.push({ command: input.command.trim(), ok: successful, seq, exitCode, rejected: decided });
    if (successful) {
      this.retry.touch(target, changes);
      this.retry.succeed(tool, target);
      if (changes && target) { this.changedFiles.add(relPath(this.root, target)); this.changeLog.push({ file: relPath(this.root, target), seq }); }
      return undefined;
    }
    if (decided) return undefined; // user rejection/cancellation is a decision, not a tool failure
    const output = shell ? String(state.metadata?.output ?? state.output ?? '') : '';
    const exit = typeof state.metadata?.exit === 'number' ? state.metadata.exit : undefined;
    const failure = classifyFailure(`${state.error ?? ''}\n${output}`, exit);
    const check = target && (failure.category === 'stale-match' || failure.category === 'no-op')
      ? editStateCheck(target, input.oldString ?? input.old_string, input.newString ?? input.new_string) : undefined;
    const advice = [failure.advice, check, shell ? failureExcerpt(output) : ''].filter(Boolean).join(' ');
    const verdict = this.retry.fail(tool, failure.category, target);
    const rel = target ? relPath(this.root, target) : undefined;
    this.sink?.recordExecution?.('tool.failure', { tool, target: rel, category: failure.category, retry: failure.retry, attempt: verdict.attempt,
      meaningfulRetry: verdict.meaningfulRetry, loop: verdict.loop, advice, source: 'deterministic classification of the actual tool result' });
    if (verdict.loop && !identicalStop) this.interruptLoop(tool, rel, failure.category, verdict.attempt, advice);
    return `${failure.category}: ${advice}`;
  }

  private onCompacted(): void {
    this.sink?.recordExecution?.('context.compaction.recovery', { phase: 'compacted', busy: this.busy, runningTools: this.runningTools.size, pendingApprovals: this.pendingPermissions.size });
    if (!this.busy || this.stoppingForLimit || this.cancelling || this.compactionRecovery !== 'none' || this.options.compactionRecovery !== true) return;
    if (this.compactionRecoveries >= 3) {
      // Bounded: repeated compaction in one turn means the task state itself no longer fits; leave it native.
      this.sink?.recordExecution?.('context.compaction.recovery', { phase: 'skipped', reason: 'recovery limit (3 per instruction) reached' });
      return;
    }
    this.compactionRecovery = 'due';
    this.maybeRecoverFromCompaction();
  }

  /** Runs only when nothing is in flight, so no tool call is cut off or re-issued and no approval is dropped. */
  private maybeRecoverFromCompaction(): void {
    if (this.compactionRecovery !== 'due') return;
    if (this.stoppingForLimit || this.cancelling || !this.busy) {
      this.compactionRecovery = 'none';
      return;
    }
    if (this.runningTools.size || this.pendingPermissions.size) {
      this.sink?.recordExecution?.('context.compaction.recovery', { phase: 'deferred', runningTools: this.runningTools.size, pendingApprovals: this.pendingPermissions.size });
      return;
    }
    this.compactionRecoveries++;
    // 'aborting': native busy/idle events of the synthetic continuation (and its abort) must neither end the turn
    // nor count as the recovery prompt starting. Only a busy event after the abort returned clears the state.
    this.compactionRecovery = 'aborting';
    this.flushTexts();
    const op = this.sink!.announce({ operationType: 'Analyze', description: 'Context compacted mid-turn: task state re-sent / 上下文已压缩：已重新提供任务状态' });
    this.sink!.complete(op, { outcome: 'Completed', resultSummary: 'OpenCode summarized the conversation. The same session continues with the recorded task state and evidence ledger; completed actions are not repeated by the workspace.' });
    void this.abortTurn()
      .then(() => { this.compactionRecovery = 'prompted'; })
      .then(() => this.prompt('The conversation was compacted. Continue the current task from where it stopped. ' +
        'The recorded task state and evidence ledger in the system context are actual results: do not re-read files or re-run commands listed there unless they are marked STALE or you need lines not shown. ' +
        'All edits and commands still require approval.', [], true))
      .catch((error) => {
        this.compactionRecovery = 'none';
        this.finish?.({ outcome: 'failed', message: `Compaction recovery failed: ${String(error)}` });
      });
  }

  /** Same kind of failure on the same target with no state change in between: stop it, correct once, then stop. */
  private interruptLoop(tool: string, target: string | undefined, category: string, attempts: number, advice: string): void {
    if (this.stoppingForLimit || this.correctionPending) return;
    const what = `${tool}${target ? ' on ' + target : ''}`;
    const op = this.sink!.announce({ operationType: 'Analyze', description: `Repeated unsuccessful local action: ${category} (${what})` });
    this.sink!.complete(op, { outcome: 'Failed', resultSummary: `${attempts} similar failures with no file change or re-read in between. ${advice}` });
    if (!this.loopCorrected && this.allowCorrection) {
      this.loopCorrected = true;
      this.correctionPending = true;
      this.retry.clear(); // after the correction, only a full new loop stops the task
      void this.abortTurn()
        .then(() => this.prompt(`A repeated failing action was stopped (${what}: ${attempts} similar failures with no change in between).\n${advice}\nDo not repeat that action. Continue the original task with a different approach. All edits still require approval.`))
        .catch((error) => this.finish?.({ outcome: 'failed', message: String(error) }));
      return;
    }
    this.stoppingForLimit = true;
    const message = `Stopped: ${what} kept failing (${category}) after a correction. ${advice}`;
    void this.abortTurn().finally(() => this.finish?.({ outcome: 'failed', message }));
  }

  private flushTexts(): void {
    const sink = this.sink!;
    for (const [id, text] of this.texts) {
      if (this.flushedTexts.has(id) || !text.trim()) {
        continue;
      }
      this.flushedTexts.add(id);
      this.lastReply = text;
      const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
      const op = sink.announce({ operationType: 'Analyze', description: `Local agent: ${first.length > 140 ? first.slice(0, 139) + '…' : first}`, externalId: id });
      sink.complete(op, { outcome: 'Completed', resultSummary: text, assistantMessage: true });
      if ((this.failedTests.size || !this.sawPassingTest) && /all tests pass|all assertions pass|tests? (?:have )?passed|tests? (?:ran|completed) successfully|测试(?:全部)?通过/i.test(text)) {
        const evidence = sink.announce({ operationType: 'Analyze', description: 'Completion claim contradicts recorded test results' });
        sink.complete(evidence, { outcome: 'Failed', resultSummary: this.failedTests.size
          ? 'The model claimed passing tests, but the latest recorded runs still failed: ' + [...this.failedTests].join(', ') + '. Completion remains unverified.'
          : 'The model mentioned passing tests without a recorded successful test run in this session. Completion remains unverified.' });
      }
    }
    this.texts.clear();
  }
}
