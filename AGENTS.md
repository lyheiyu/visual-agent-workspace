# Agent Guidance

## Core Development Principles

Visual Agent Workspace is a general-purpose AI coding agent workspace, not a task-specific JSON editor.

Use individual regression tasks to identify general weaknesses in agent execution rather than developing task-specific solutions.

Prioritise improvements in:

- Task planning and progress tracking.
- Context management and token efficiency.
- Tool selection and reliable execution.
- Execution feedback and state consistency.
- Error recovery and prevention of repeated failures.
- Evidence-based task completion verification.
- Human observability, approval and intervention.

Prefer deterministic programmatic solutions over additional LLM calls whenever possible.

Avoid hardcoding solutions for individual projects, file formats or regression tasks.

Maintain compatibility with Codex, Claude Code and local agents while preserving their native capabilities.

Keep the user interface simple and avoid unnecessary complexity.

## Execution Guidelines

- Follow-up messages in a conversation continue the same session. Reuse previously acquired information and decisions. Do not re-list the project or re-read this file unless something has changed.
- Inspect only the files required for the task, and read their current versions before making changes.
- If a message reports file changes through a "Context update from the editor" note, re-read the affected files.
- Preserve the user's manual edits. Never revert them to an earlier version.
- Source changes must go through reviewable patches and the existing approval workflow. Do not write source files using shell commands.
- If the outcome of a command or edit is unknown, check the current state before retrying.
- Avoid repeated unsuccessful operations. Diagnose the cause and change the execution strategy.
- Keep changes focused on the requested task. Avoid unrelated features and unnecessary architectural complexity.
- Preserve existing security restrictions and human approval mechanisms.

## Validation and Testing

- Run `npm run compile && npm test` for compilation and unit testing.
- Run integration suites, including `npm run test:integration` and `npm run test:codex`, only when explicitly requested, as they start VS Code and may consume model quota.
- Do not weaken, remove or bypass tests to conceal implementation failures.
- Validate improvements through actual execution evidence, not only mocked tests or model-generated completion statements.
- Distinguish between implemented, integrated, tested and verified functionality.
- Do not claim task completion without sufficient evidence.
- Clearly report incomplete requirements, failed tests, blockers and remaining limitations.