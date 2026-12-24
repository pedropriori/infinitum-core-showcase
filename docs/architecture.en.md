# Architecture

How Infinitum Core works inside, piece by piece. Each section says which problem existed, what the mechanism is and which file holds it. Read it in order or jump to what interests you. [Versão em português](architecture.md).

1. [The pieces and their dependencies](#1-the-pieces-and-their-dependencies)
2. [The path of a write](#2-the-path-of-a-write)
3. [The life of a conversation](#3-the-life-of-a-conversation)
4. [Context engineering](#4-context-engineering)
5. [The task state machine](#5-the-task-state-machine)
6. [Lanes, priority and waves](#6-lanes-priority-and-waves)
7. [Several agents on the same task](#7-several-agents-on-the-same-task)
8. [Decisions: the agent proposes, the person decides](#8-decisions-the-agent-proposes-the-person-decides)
9. [Inside the hook](#9-inside-the-hook)
10. [Isolation per account](#10-isolation-per-account)
11. [Errors written for a model](#11-errors-written-for-a-model)
12. [Atlas on the same domain](#12-atlas-on-the-same-domain)
13. [How it was built and tested](#13-how-it-was-built-and-tested)

## 1. The pieces and their dependencies

Agents, people and scripts write to the system. All of them go through the same domain library or, at the very least, through the same database rules.

```mermaid
flowchart LR
  CC[Claude Code] & CX[Codex] -->|stdio| MCP[server.ts<br/>29 tools]
  CC & CX -->|event as JSON| HK[hook/]
  MCP --> T[tools.ts<br/>identity and transaction]
  T --> H[harness/<br/>domain]
  HK --> H
  AT[Atlas<br/>another repository] --> H
  H -->|Q| PG[(Postgres)]
  EC[Echo] -->|HTTP| PG
```

| Piece | Responsibility | What it does not do |
| --- | --- | --- |
| [`server.ts`](../mcp/src/server.ts) | Declares the tools, validates input with strict schemas and formats the response | Knows no SQL |
| [`tools.ts`](../mcp/src/tools.ts) | Resolves who is calling, opens the transaction and calls the domain | Decides no rule |
| [`harness/`](../mcp/src/harness/) | Business rules and SQL: tasks, stories, decisions, checkpoint, brief | Imports no database driver and no MCP |
| [`hook/`](../mcp/src/hook/) | Watches the agent's session and applies the local gates | Opens no connection before each tool |
| [`migrations/`](../migrations/) | Tables, triggers, constraints and isolation | Do not depend on the TypeScript code |

The domain does not import the driver. It receives a function `Q`, which takes the query text and its parameters:

```ts
type Q = <R extends object>(text: string, params?: unknown[]) => Promise<QueryResult<R>>;
```

This boundary looks small, but it allows three uses of the same code: the server passes a `pg` connection, the tests pass a transaction that will be rolled back, and Atlas passes Neon's serverless driver.

## 2. The path of a write

What happens when an agent calls `update_task(task_id: "8b4a52c2", status: "done", outcome: "…")`:

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as server.ts
  participant T as tools.ts
  participant D as harness/tasks.ts
  participant P as Postgres
  A->>S: update_task("8b4a52c2", done, outcome)
  S->>S: strict schema: an unknown field is an error
  S->>P: which UUID starts with 8b4a52c2?
  S->>T: arguments with the full UUID
  T->>P: BEGIN
  T->>D: updateTask(ctx, input)
  D->>P: SELECT … FOR UPDATE
  D->>D: G7: does the outcome point to evidence?
  D->>P: is the owner another active conversation?
  D->>P: UPDATE task
  P->>P: trigger: is the transition valid?
  P->>P: trigger: releases dependents and records events
  D->>P: INSERT event task.edited (before, after, conversation)
  T->>P: COMMIT
  S-->>A: { id, status, lane, changed, warning? }
```

Three details matter here:

- **Rejection comes before writing.** Shape is validated before the first `UPDATE`. If something fails later, the whole transaction rolls back.
- **Two history records.** The trigger records *that* the row changed, whoever changed it. The domain records *who* changed it, the previous value and the conversation, because the database has no way to know that.
- **The response does not repeat the input.** The agent has just written the `outcome`, so sending it back would only use up context. `verbose: true` returns the full record.

`checkpoint` uses the same path for several things at once: it records the session, creates tasks from the next steps and updates the ones that moved. If one item is rejected, nothing is written.

## 3. The life of a conversation

A conversation is a row in the `session` table, unique per account, client and conversation id. The hook and the MCP server are separate processes and write to the same row, because they use the same key.

| Event | What the hook does | Touches the database? |
| --- | --- | :---: |
| `session.start` | Finds the project from the folder, creates the session row and injects the brief | Yes |
| `prompt.submit` | If the conversation sat idle for long with a large context, warns that resuming costs more than starting over | No |
| `tool.before` | Runs the secret, file, quote and risk gates | No |
| `tool.after` | Notes facts in a local file: file written, commit, error, task touched | No |
| `turn.end` | Decides whether a checkpoint is missing and sends the facts to the database | Only if there are new facts |
| `context.compact` | Sends the facts before the client summarises the conversation | Yes |
| `session.end` | Starts a separate process that adds up usage and cost and closes the session | Yes, outside the session |

**Finding the project.** The most specific registered path wins. If the folder is a worktree outside the repository, the hook asks Git for the main checkout and uses its project. New worktrees need no registration. ([`store.ts`](../mcp/src/hook/store.ts))

**Closing without blocking.** Codex gives the end event 3 seconds and Claude Code gives it 5. Reading a long transcript and opening a connection can take longer, so the hook only marks `ended` in the state file and starts a child process. If that process dies, the next conversation finds the marked state and tries again.

## 4. Context engineering

A model's context is a budget. The brief is what the agent receives when it opens a project, and it has to fit in 2,000 tokens with 5 tasks or with 500. ([`brief.ts`](../mcp/src/harness/brief.ts))

This is a real brief, generated from fictional data and shortened. The system speaks Portuguese:

```text
# brief · loja-demo (nigredo) · Loja Demo
## precisa do humano: 3 (decisões 1 · tasks 1 · perguntas 1)
- decisão «Frete grátis vale depois do cupom» (e966871f) · 0d
## tasks abertas: 7
prontas 3 · andamento 1 · humano 1 · esperando 2 · depois 0
- 7dcac20e pronta p1 build agent · agora · segura 1 | Montar o formulário de uma página
  próxima ação: Juntar endereço e pagamento
- d1d16d46 esperando p2 build agent · espera b31c040b,7dcac20e | Ligar os dois atrás de uma flag
## última conversa: claude-code@windows · partial · aberta · bfc784d0
pergunta 1: O cupom pode zerar o pedido ou precisa de um valor mínimo?
(brief: ~1062 de 2000 tokens estimados)
```

The mechanism has four parts:

1. **Load little.** Each block has an item limit that comes from the `policy` table. The query already returns the total with `count(*) OVER ()`, so the brief knows how many were left out without fetching them all.
2. **Rank by what changes the next action.** First what can be picked up now, then what someone already has, what waits for a person, what waits for another task, and what is for later. Within a lane, overdue tasks come first.
3. **Shrink in a fixed order.** If it goes over the ceiling, the brief halves the decisions, then drops older conversations, questions, legacy text, tasks and, last, the next actions. Decisions and tasks stop shrinking at three items.
4. **Never cut silently.** What was left out becomes a count with the name of the tool that shows the rest. If it still does not fit, the text ends with `[ACIMA DO TETO]` (over the ceiling).

```ts
while (estimateTokens(text) > maxTokens) {
  const next = SHRINK_STEPS.map((step) => step(view)).find((v) => v !== null);
  if (!next) break;
  view = next;
  text = renderBrief(data, view);
}
```

`renderBrief` is a pure function, so the order of the cuts is tested without a database. Another test generates the brief of every project and fails if one goes over the ceiling.

**Measure instead of assuming.** There was no local tokenizer, so the ruler came from the transcripts: over 16 real brief responses, the median was 2.05 bytes per token. The estimate uses 2, to err on the high side. The previous ruler, 3, counted about 30% too few.

Other savings follow the same logic: 8-character ids instead of 36, with an error that lists the candidates if a prefix matches more than one; JSON without indentation; lists as lines of text; and playbooks served as resources, which enter the context only when someone asks.

## 5. The task state machine

```mermaid
stateDiagram-v2
  [*] --> open
  open --> claimed: claim_task
  claimed --> in_progress
  in_progress --> blocked
  blocked --> in_progress
  in_progress --> done: outcome with evidence
  claimed --> open: release_task
  in_progress --> open: release_task
  blocked --> open: release_task
  done --> [*]
```

Every open state can also go to `cancelled`. `done` and `cancelled` are final: to redo something, you create another task that cites the old one.

Each rule in this drawing lives in one place:

| Rule | Where it is enforced |
| --- | --- |
| Only these transitions exist | Trigger, [migration 006](../migrations/006_task_status_transitions.sql) and [008](../migrations/008_task_owner_session.sql) |
| An `open` task has no owner | Trigger that clears the claim, and a constraint, [migration 008](../migrations/008_task_owner_session.sql) |
| It starts with a reason, a next action and a done condition | G7 in [`validate.ts`](../mcp/src/harness/validate.ts), with ceilings from `policy` |
| It closes with evidence | G7: the outcome must cite a commit, a file, a URL or an id |

The last rule came from a common problem with agents: saying they finished when they did not. The gate does not prove the work is right. It forces the agent to leave a pointer that another person or agent can check. It applies to agents: the person can close a task from the web app without it, which is why the rule lives in the domain and not in the database.

## 6. Lanes, priority and waves

**The lane is computed, never stored.** The [`task_flow`](../migrations/007_task_flow.sql) view classifies each open task at read time. The first condition that matches wins:

| Order | Condition | Lane |
| :---: | --- | --- |
| 1 | Someone has it | in progress |
| 2 | It depends on a task that is still open | waiting |
| 3 | The due date has passed | ready, or with the person |
| 4 | It can only start on a future date, or waits for a trigger | later |
| 5 | It belongs to a person | with the person |
| 6 | Priority 3 with no due date | later |
| 7 | Everything else | ready |

Rule 3 comes before rule 4 on purpose: an overdue task never disappears into a "later" lane.

**The quadrant is derived too.** Priority 1 that is due within seven days, or that holds another task, becomes "now". Priority 1 without that becomes "schedule". Nobody has to maintain an urgency field.

**Waves.** A story groups tasks that depend on each other, and the useful question is what can run in parallel. The computation is a layered topological sort, in [`stories.ts`](../mcp/src/harness/stories.ts): wave 1 is the tasks with no open dependency, and each following wave depends only on earlier ones. A dependency outside the story does not change the wave; it only shows up as pending.

```mermaid
flowchart LR
  subgraph wave 1
    A[Compute shipping on the server]
    B[Build the form]
    C[Choose the button text]
  end
  subgraph wave 2
    D[Connect both behind a flag]
  end
  subgraph wave 3
    E[Measure abandonment]
  end
  A --> D
  B --> D
  D --> E
  C --> E
```

The algorithm always ends because the database does not let a cycle exist: a trigger walks the dependencies with `WITH RECURSIVE` and rejects the edge that would close one. When a task closes, another trigger finds the ones that became free and records `task.unblocked`.

To keep parallel work from colliding in files, each task can declare a `write_scope`, the paths it intends to change. It can also suggest a model profile (`fast`, `standard`, `deep`) and an effort level.

## 7. Several agents on the same task

The problem: two agents open the same project and pick the same task. The usual solution is a lock with a timeout. But an agent can crash, wait hours for a person or have its window closed, and the lock is wrong in all three cases.

Here the claim is **visible and does not block**. `claim_task` records which conversation has the task. The others get that information and choose.

```mermaid
sequenceDiagram
  participant A as Claude Code
  participant P as Postgres
  participant B as Codex
  A->>P: claim_task
  P-->>A: claimed: true
  B->>P: claim_task
  P-->>B: claimed: false, with the owner and its last sign
  Note over B: picks another task, or takes over
  B->>P: claim_task(take_over: true)
  P->>P: records task.handoff with the previous owner
  P-->>B: claimed: true, tell the other conversation
```

- **Active, idle or unknown.** A conversation counts as active if the hook opened it, has not closed it, and there was a sign in the last 30 minutes. Without the hook there is no proof that it is open, so the response says it "may be active" instead of faking certainty.
- **The race is closed.** There is no claim lock, but each write locks the *row* until the end of the transaction. Two simultaneous `take_over` calls queue up. The second one notices that the owner changed since it read the task and returns the new state, without taking over on top.
- **Same lock order.** Claim and checkpoint write the session first and the task second, so they do not wait for each other in a circle.

The test for this race, [`verify-008-race.ts`](../mcp/scripts/verify-008-race.ts), does not rely on luck. It holds the lock on one connection, confirms in `pg_stat_activity` that the second is waiting for it, and only then lets go. Because it really writes, it runs separately, on a disposable database, and not in `npm test`. ([`owner.ts`](../mcp/src/harness/owner.ts))

## 8. Decisions: the agent proposes, the person decides

Agents are free to create, split, claim and close tasks. A decision is different, because it changes direction. There are three barriers:

1. **The database** only accepts a `decided_by` that points to an actor of kind person.
2. **The server** rejects an agent's acceptance that does not carry the person's sentence.
3. **The hook** looks for that sentence in the messages the person really wrote in the conversation. If it is not there, the call is denied.

Accepting also keeps the decision from becoming a dead document. Every proposal ends with a trace table, and each pending item must leave as a task or as "no action", with a reason. The tasks, the final text, the status and the older decision it replaces all change in the same transaction. ([`decisions.ts`](../mcp/src/harness/decisions.ts))

Everything that waits for a person lands in one queue, `need_human`: proposed decisions, ready human tasks and questions from the last conversation.

## 9. Inside the hook

```
client JSON ─► adapter ─► common event ─► gates ─► verdict ─► client JSON
                               │
                               └─► facts in a local file ─► database, at the end of the turn
```

**One core, two clients.** Claude Code and Codex have different event names, formats and abilities. [`adapters.ts`](../mcp/src/hook/adapters.ts) translates input and output, and the rules only know the common event.

**Record without waiting for the database.** `tool.before` and `tool.after` run on every tool, sometimes in parallel. Opening a connection in each would slow everything down. So the facts go to an append-only file ([`state.ts`](../mcp/src/hook/state.ts)):

1. Each fact is a JSON line appended to the file.
2. On sending, the file is renamed before it is read. Whatever arrives meanwhile lands in a new file.
3. The lines go into one transaction. If it succeeds, the renamed file is deleted; if it fails, the lines go back to the queue.
4. If the process dies halfway, closing the conversation recovers the orphan file.

**The secret gate reads what the commit would carry.** Looking for keys in the command alone is not enough. G4 parses the arguments of `git commit` to know whether it takes the index, the tracked files or everything, and reads that diff. If it cannot parse the quoting, it scans everything. If Git fails, it denies. ([`gates.ts`](../mcp/src/hook/gates.ts))

**Fail open, with one exception.** An error in the hook returns `{}` to the client and goes to a log, because a helper tool must not take the work down. Only G4 fails closed. The full table is in [gates.md](gates.md) (in Portuguese).

## 10. Isolation per account

Every state table has `account_id` and **forced** RLS, which applies even to the table owner (only a superuser escapes it, and the application is not one). The policy compares the column with a variable of the database session.

Three traps shaped the code:

- **The pool race.** The obvious way to set the account is in the pool's `connect` event. But the pool does not wait for that event to finish, and the first query can run without an account. With RLS that is not an error, it is zero rows. So [`db.ts`](../mcp/src/db.ts) takes the connection, sets the account and only then uses it.
- **Transaction-mode pooling.** It can hand each query to a different session, and the variable would be lost. The code rejects that address before connecting.
- **Foreign keys ignore RLS.** A plain FK would accept a pointer to another account's session. [Migration 009](../migrations/009_task_owner_same_account.sql) includes the account in the key.

## 11. Errors written for a model

Whoever reads the error will try again in seconds. If the message only says it failed, the model repeats the same call. Every Core error has three parts: a stable code, what is wrong and what to do. ([`errors.ts`](../mcp/src/harness/errors.ts))

```text
[INVALID_FIELD] história com prazo (due) e sem on_fail. (constraint story_due_needs_on_fail)
sugestão: mande on_fail (o que acontece se o prazo passar) junto com due, ou tire o prazo com due: null.
```

In English: a story with a due date needs `on_fail`; send it along with `due`, or clear the date. This rejection started in a Postgres constraint. The domain recognises its name and swaps the technical message for the explanation, so the rule stays in the database and the agent does not get a raw error.

Problems also come together. A checkpoint with three defects gets all three at once, so the agent can fix them in one attempt.

## 12. Atlas on the same domain

The Core has no screen. Atlas is the web app the person uses: projects, tasks, stories with waves, decisions, conversations with cost, and the "Today" page, which gathers what only the person can resolve. It lives in another repository, private for now, built with Next.js.

The risk of a second interface is copying the rules and letting the copies drift apart. The way out was not to rewrite them:

- **The code comes from the Core.** A script starts at [`writes.ts`](../mcp/src/harness/writes.ts), follows the imports and copies the set into Atlas, with the hash of the source commit. It fails if a file imports a package outside the allowed list, which is why the domain does not import the driver.
- **The write is the same function.** Accepting a decision in the web app calls the same `acceptDecision` as the MCP tool. What changes is the actor, which there is a person and needs no quote.
- **The database covers the rest.** Even an outdated copy of the domain goes through the triggers and constraints.

One exception remains: some reads, and the manual record of a session, use their own SQL in Atlas. That write goes only through the database rules.

## 13. How it was built and tested

**The cycle.** A problem seen in use became a task with a done condition. A structural change became a migration with the reason in its header and, in several, the way to undo it. The system managed its own construction: the Core's tasks lived in the Core.

The order of the migrations tells that story:

| Stage | What use showed | What changed |
| --- | --- | --- |
| 001 to 003 | State was lost between conversations | Tables, events, isolation |
| 004 and 005 | Vague tasks and shapeless records | Done conditions, checkpoint, limits as data |
| 006 | Two copies of the status rule, and a third writer could skip both | Transitions in the database |
| 007 | Nobody knew what could be started | Dependencies, computed lanes, automatic release |
| 008 to 010 | Two conversations on the same task | Claims per conversation, explicit handoff, FK with the account |
| 011 to 013 | Loose tasks did not show the larger result | Stories, waves, model profile, ceiling for high priority |

**What the tests cover.**

| Kind | How it works |
| --- | --- |
| Unit | Gates, adapters, brief and validation are pure functions and run without a database |
| Domain | Runs on a real Postgres, inside transactions that are rolled back |
| Protocol | A real MCP client calls the server and checks the tool contracts |
| Budget | The brief of every project must fit under the ceiling |
| Race | Two connections, with the order forced, in a separate script: [`verify-008-race.ts`](../mcp/scripts/verify-008-race.ts) |

The code rules push the same way: strict TypeScript, no `any`, and all outside data (client JSON, `jsonb` columns, transcripts) comes in as `unknown` and goes through a schema.

**Where to start reading.** [`owner.ts`](../mcp/src/harness/owner.ts) for concurrency, [`brief.ts`](../mcp/src/harness/brief.ts) for context, [`gates.ts`](../mcp/src/hook/gates.ts) for the barriers and [`007_task_flow.sql`](../migrations/007_task_flow.sql) for the lanes. Code comments are in Portuguese.
