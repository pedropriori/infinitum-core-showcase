# Coding rules

Read this before writing code here, then read what applies to the area you are changing:

| Writing | Also read |
| --- | --- |
| A migration, a query or a database connection | [docs/data-model.md](docs/data-model.md) |
| A new MCP tool or a change to a tool's contract | [mcp/README.md](mcp/README.md) |
| Anything under `mcp/src/hook/` or `hooks/` | [docs/gates.md](docs/gates.md) |

## Working agreements

- Read the code and instructions you will touch before editing. State assumptions that change behaviour or scope.
- Make the smallest change that solves the request. Reuse existing patterns, components and dependencies.
- Build only what was asked: no new abstraction, option, dependency or feature for a need nobody stated.
- Preserve local changes, validation, error handling and security.
- Keep assumptions labelled as assumptions. A pending integration stays pending: report it, never simulate its result.
- Ask before publishing, messaging third parties, spending money or destroying data. Installing a tool grants none of these.

## Code

- Keep values out of the code: identity and state in config or the database, per-machine paths in config, secrets in `.env` with a clear failure when one is missing.
- Strict typing. No `any`, loose schema or catch-all value; data from outside enters as `unknown` and is validated at the boundary.
- Fix type errors at the cause. Casts and suppressions hide them.
- Extend the existing feature instead of building a parallel path.
- Name things for what they are or do.

## Correctness

- Errors are explicit: a code, what went wrong and what to do next.
- A failure surfaces. No silent fallback, no invented default value, no empty `catch`.
- Anything a caller can retry or repeat is safe to repeat: no double effects, no stuck state.
- Clear or drain state only after the step that can fail succeeds.

## Tests

- Test the logic and regressions that matter: domain rules, queries, state changes, contracts, the reproduced bug path.
- A bug fix's test fails before the fix and passes after it.
- A trivial change gets no test that only mirrors the implementation.
- Run the tests and report the result; a plan to test is not a result.

## Resuming and handing off

- When resuming, check the real files, git state, checks and processes before trusting a handoff note.
- Claim that something runs in the background only when you can see the process, agent or job.
- A blocker stops only the work that depends on it. Finish the independent work that is still in scope.
- Repeat an attempt only with new evidence.
- Leave unfinished work as a short note in the task: objective, verified state, checks, what is pending, blockers, next action.

## Delegation

- Delegate only when context isolation, specialisation or parallel work pays for the coordination; do simple work directly.
- Give each worker an objective, the files it may write, acceptance criteria and the checks to run.
- One writer per file. The coordinator owns lockfiles, shared config and integration.
- Check a worker's diff and checks before accepting its result.

