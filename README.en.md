<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-en-dark.svg">
    <img src="docs/assets/hero-en-light.svg" width="100%" alt="Infinitum Core. The chat ends, the work goes on. Project management for teams of one person and several coding agents.">
  </picture>
</p>

<p align="center">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-8a6a26?style=flat-square">
  <img alt="Node 22.18 or later" src="https://img.shields.io/badge/Node-%E2%89%A5_22.18-8a6a26?style=flat-square">
  <img alt="Postgres 17 with RLS" src="https://img.shields.io/badge/Postgres_17-RLS-8a6a26?style=flat-square">
  <img alt="29 MCP tools" src="https://img.shields.io/badge/MCP-29_tools-8a6a26?style=flat-square">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-8a6a26?style=flat-square">
</p>

<p align="center">
  <a href="#the-idea">The idea</a> ·
  <a href="#see-it-work">Demo</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/architecture.en.md">Architecture in depth</a> ·
  <a href="#run-it-locally">Run it</a> ·
  <a href="README.md">Português</a>
</p>

Infinitum Core is the engine of a project manager where the work is done by coding agents, such as Claude Code and Codex, and the decisions are made by a person. It stores projects, stories, tasks, dependencies and decisions, gives each agent only the context it needs, and enforces the rules in code.

It answers a concrete problem: agents forget everything when the chat ends. If you use more than one, across several projects, you become the courier between them and explain again what was decided, what is ready and who is working on what.

> **Status:** finished project. It ran from September 12 to December 20, 2026, coordinating my own work across 19 projects. This repository is the public version, with demo data, for study.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/atlas-story-dark.webp">
    <img src="docs/assets/atlas-story-light.webp" width="100%" alt="Atlas, the web app: a story card for a one-page checkout, with seven tasks split into three waves and the list of projects on the left.">
  </picture>
</p>

<p align="center"><sub>Atlas, the web app that runs on top of the Core, with fictional data and a Portuguese interface. Waves show what can run in parallel and are computed from the dependencies.</sub></p>

## The idea

If you know Linear or Jira, you already know half of it: projects, tasks, priorities, due dates, dependencies. The other half changes because the main reader of the board is a model.

| Question | In a manager made for people | Here |
| --- | --- | --- |
| Who reads the board? | A person, filtering by eye | An agent, which gets a summary of up to 2,000 tokens |
| How is work handed over? | Meetings, comments, memory | `checkpoint`: where it stopped, what is left, what to ask |
| Who prevents repeated work? | The team talks | The claim shows which conversation holds the task and when it last gave a sign |
| What holds the process together? | Team agreements | Gates and database rules that reject and explain |
| Who decides? | Whoever has access | Only a person. The agent proposes |

The system has two parts, in separate repositories:

- **Core** (this repository): the state, the rules and the conversation with the agents. It is 29 MCP tools, a hook that follows the session, and a Postgres database.
- **Atlas** (private repository): the person's web app. It shows projects, stories in waves, the cost of each conversation and a "Today" page with what only the person can resolve. It uses the same domain library as the Core, so a click and an agent call go through the same rules.

<details>
<summary><b>See the "Today" page in Atlas</b></summary>
<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/atlas-today-dark.webp">
    <img src="docs/assets/atlas-today-light.webp" width="100%" alt="The Today page in Atlas: the most important task, what changed since the last visit, the queue of decisions and tasks for the person, story progress, and open conversations with context and cost.">
  </picture>
</p>

</details>

## See it work

<p align="center">
  <img src="docs/assets/demo.svg" width="100%" alt="Terminal output of npm run demo: a task without a done condition is rejected, a claim already in use is reported, an agent's decision is rejected, a force push and an AWS key are stopped by the hook, and another account sees zero tasks.">
</p>

These are real excerpts from the output of `npm run demo`, with the long lines cut. The system speaks Portuguese. The script opens two real MCP clients, calls the hook and queries the database:

| What happens | Why it matters |
| --- | --- |
| A task without a done condition is rejected | Nobody inherits a task that does not say when it ends |
| The second agent finds out who holds the task | Two agents do not unknowingly redo the same work |
| The agent proposes a decision but cannot approve it | Decisions stay with a person |
| The hook holds `git push --force` and denies an AWS key | The expensive mistake stops before it happens |
| Another account queries the same table and sees zero rows | Isolation belongs to the database, not to the querying code |

## In numbers

| 100 days | 621 tasks | 95 decisions | 19 projects | 4 agents |
| :---: | :---: | :---: | :---: | :---: |
| 64 of them with recorded state | 98% opened by agents, 291 done | 68 accepted by a person | in the same database | Claude Code and Codex, on Windows and macOS |

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg">
    <img src="docs/assets/architecture-en-light.svg" width="100%" alt="Architecture: agents use the hook and the MCP server, the person uses Atlas, and all three call the same domain library on top of Postgres. Echo writes captures to the same database.">
  </picture>
</p>

This section shows the core of each mechanism. The detail, with call sequences, edge cases and tests, is in **[docs/architecture.en.md](docs/architecture.en.md)**.

### 1. The conversation becomes a record

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lifecycle-en-dark.svg">
    <img src="docs/assets/lifecycle-en-light.svg" width="100%" alt="Five moments of a conversation: open, claim, work, record and close, with what the agent does, what the hook does and what stays in the database.">
  </picture>
</p>

The hook finds the project from the folder, even in a Git worktree, and delivers the brief before the first answer. During the work it does not open a connection before each tool: it writes facts to a local file and sends them at the end of the turn. If state changed and the agent tries to stop without recording it, the hook holds the ending and asks for the checkpoint. → [The life of a conversation](docs/architecture.en.md#3-the-life-of-a-conversation)

### 2. Context has a budget

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/context-en-dark.svg">
    <img src="docs/assets/context-en-light.svg" width="100%" alt="Project state is limited, ranked, measured and shrunk until it fits in 2,000 tokens.">
  </picture>
</p>

The brief has the same ceiling in a project with 5 tasks or with 500. The order follows one question: what changes the agent's next action? When it does not fit, it shrinks in a fixed sequence and says what was left out. → [Context engineering](docs/architecture.en.md#4-context-engineering)

### 3. Several agents at once

```mermaid
flowchart LR
  A[claim_task] --> B{does someone<br/>have it?}
  B -->|no| C[it is yours]
  B -->|yes| D[shows the conversation<br/>and its last sign]
  D -->|picks another| E[next ready task]
  D -->|take_over| F[takes it and records<br/>the handoff]
```

The claim does not lock, because an agent can crash and leave the task stuck. What is protected is the write: each change locks the row until the end of the transaction, so two conversations trying to take over together queue up, and the second one gets the new state instead of overwriting it.

The tasks in a story form a graph. The Core computes the **waves**, the groups that can run in parallel, and the database rejects a dependency that would close a cycle. When a task ends, the ones it was holding are released on their own. → [Waves](docs/architecture.en.md#6-lanes-priority-and-waves) and [concurrency](docs/architecture.en.md#7-several-agents-on-the-same-task)

### 4. Autonomy with a limit

Agents create, split, claim and close tasks on their own. What changes direction or cannot be undone stays with the person. An instruction in a prompt is a request, and a model can ignore a request, so each rule lives in the deepest layer that can enforce it:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-en-dark.svg">
    <img src="docs/assets/layers-en-light.svg" width="100%" alt="Three layers: the hook checks before a tool runs, the MCP server checks when writing, and Postgres checks the data, for any writer.">
  </picture>
</p>

To close a task, the agent must point to evidence: a commit, a file or a URL. To record that you accepted a decision, it must quote your sentence, and the hook checks that the sentence is really in the conversation. → [Decisions](docs/architecture.en.md#8-decisions-the-agent-proposes-the-person-decides) and [list of gates](docs/gates.md) (in Portuguese)

### 5. The path of a write

What happens when an agent closes a task:

```
update_task("8b4a52c2", done, outcome)
   │
   ├─ server.ts     an unknown field is an error; the short id becomes the UUID
   ├─ tools.ts      finds out who is calling and opens the transaction
   ├─ harness/      locks the row · requires evidence · warns if another conversation has it
   ├─ Postgres      checks the transition · releases dependents · records the events
   │
   └─ { id, status, lane, changed }     without repeating what the agent just sent
```

The `harness/` library knows neither MCP nor the database driver: it receives a query function. That is why the same code serves the server, the hook, Atlas and the tests, which run on a real Postgres and undo everything at the end. → [The path of a write](docs/architecture.en.md#2-the-path-of-a-write)

## Engineering decisions

| Decision | Why | What it costs | Where |
| --- | --- | --- | --- |
| Task claims without locks | An agent that dies midway would leave the task stuck. Another conversation can take over, and the handoff becomes an event | Two agents can insist on the same task and only get a warning | [`owner.ts`](mcp/src/harness/owner.ts) |
| Brief with a token ceiling | Context costs money and attention. What does not fit becomes a count, and a test fails above the ceiling | The agent sometimes needs a second call | [`brief.ts`](mcp/src/harness/brief.ts) |
| Foreign keys that include the account | FK checks ignore RLS, so a plain FK would accept a row from another account | One more index per table | [`009`](migrations/009_task_owner_same_account.sql) |
| Limits are data, not code | Changing a ceiling means changing a row in the `policy` table, with no migration or deploy | A database without the right row fails on the first read | [`policy.ts`](mcp/src/harness/policy.ts) |
| The secret gate fails closed, the others fail open | A bug in the hook must not stop the working day, but a leaked key cannot be undone | A failure in the other gates only shows in the log | [`gates.ts`](mcp/src/hook/gates.ts) |
| Errors explain the next step | The reader of the error is a model. `[CODE] message` plus a suggestion lets it correct itself | Every rejection needs its own text | [`errors.ts`](mcp/src/harness/errors.ts) |
| TypeScript straight on Node, no build | What is on disk is what runs | Requires Node 22.18 or later | [`tsconfig.json`](mcp/tsconfig.json) |

The data model and the story of the migrations are in [docs/data-model.md](docs/data-model.md) (in Portuguese).

## How it was built

The system managed its own construction. Each change started from a problem seen in use, became a task with a done condition and, when it touched structure, a migration with the reason in its header:

| Problem seen in use | What was added |
| --- | --- |
| Vague tasks, with no clear end | Done conditions, checkpoint and limits as data ([004](migrations/004_harness_v2.sql)) |
| The status rule existed in two copies, and a script could skip both | Transitions inside the database ([006](migrations/006_task_status_transitions.sql)) |
| A finished task did not release the ones waiting for it | Dependencies and computed lanes ([007](migrations/007_task_flow.sql)) |
| Two conversations on one machine looked like the same agent | Claims per conversation ([008](migrations/008_task_owner_session.sql)) |
| A foreign key accepted data from another account | Composite FK that includes the account ([009](migrations/009_task_owner_same_account.sql)) |
| Task grouping was improvised in the titles | Stories and waves ([011](migrations/011_story.sql)) |

That is about 10 thousand lines of TypeScript in the domain and the hook, plus 5.8 thousand of tests: pure functions, the domain on a real database, tool contracts through an MCP client, and a test that fails if the brief goes over the ceiling. → [Construction and tests](docs/architecture.en.md#13-how-it-was-built-and-tested)

## Run it locally

You need Node 22.18 or later and Docker. The database is local, and the passwords in `.env.example` only work there.

```bash
cp .env.example .env
docker compose up -d --wait
cd mcp && npm ci
npm run db:setup
npm run demo
```

`npm test` runs the type check, ESLint and 274 tests, many of them against Postgres. To go back to the initial data, use `npm run db:reset`.

To use it in Claude Code, register the server with the absolute path of the repository:

```bash
claude mcp add infinitum-core -- node /path/to/the/repo/mcp/src/index.ts
```

Then ask: "show me the context of the infinitum-core project". The 29 tools are listed in [mcp/README.md](mcp/README.md) (in Portuguese).

## Structure

```
mcp/src/harness/   domain: tasks, stories, decisions, brief, checkpoint
mcp/src/hook/      gates, client adapters, session facts and cost
mcp/src/           MCP server and connection
mcp/test/          tests
migrations/        numbered schema: tables, triggers, RLS and policy
echo/              Worker that receives loose ideas from phone and terminal
examples/          demo workspace, with playbooks
docs/              architecture, gates and data model
```

To read the code, start with [`owner.ts`](mcp/src/harness/owner.ts) (concurrency), [`brief.ts`](mcp/src/harness/brief.ts) (context) and [`007_task_flow.sql`](migrations/007_task_flow.sql) (lanes). Code comments are in Portuguese.

## Known limits

- It was built for one person with several agents. The schema separates accounts, but there is no login and no team.
- The Core does not start agents. A person opens the conversation, and the agent finds the work.
- Every write to the state tables creates an event, but the database does not stop the application role from changing the event table.
- Echo has no automated tests.
- System messages are in Portuguese.
- Atlas is not in this repository. Code comments call it "o painel" (the panel).

## License

[MIT](LICENSE). Made by [Pedro Priori](https://github.com/pedropriori).
