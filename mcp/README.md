# Servidor MCP

Servidor por stdio, em TypeScript que o Node roda direto. A regra de negócio fica em `src/harness/`, sem driver de banco nem `.env`, para poder ser usada fora do servidor. O hook usa a mesma biblioteca.

```
src/index.ts     entrada (stdio)
src/server.ts    contrato das tools: nome, descrição, schema de entrada
src/tools.ts     liga cada tool ao domínio e à transação
src/harness/     domínio: brief, tasks, histórias, decisões, checkpoint
src/hook/        gates, adaptadores de cliente e leitura de transcript
test/            testes unitários e contra o Postgres
```

## Tools

| Assunto | Tools |
| --- | --- |
| Contexto | `get_context` · `whoami` · `need_human` · `read_document` |
| Projetos | `list_projects` · `get_project` · `create_project` · `update_project` |
| Tasks | `list_tasks` · `read_task` · `create_task` · `claim_task` · `release_task` · `update_task` · `move_task` |
| Histórias | `list_stories` · `read_story` · `create_story` · `update_story` |
| Decisões | `list_decisions` · `read_decision` · `propose_decision` · `accept_decision` |
| Conversas | `checkpoint` · `list_sessions` · `read_session` · `record_session` (nome antigo) |
| Capturas | `create_capture` · `triage_capture` |

Os playbooks da pasta de trabalho são servidos como resources, em `infinitum://playbook/<nome>`. As recusas dos gates apontam para eles.

Toda entrada é estrita: campo desconhecido é erro. Os ids saem com 8 caracteres e entram do mesmo jeito; um prefixo ambíguo volta com os candidatos.

## Configuração

O servidor lê o `.env` da raiz do repositório. Cada cliente precisa dizer quem é, em `INFINITUM_ACTOR_NAME` e `INFINITUM_ACTOR_MACHINE`, e esse par tem de existir na tabela `actor`. Para registrar o Codex numa segunda máquina, por exemplo:

```bash
codex mcp add infinitum-core --env INFINITUM_ACTOR_NAME=codex --env INFINITUM_ACTOR_MACHINE=mac -- node /caminho/para/o/repo/mcp/src/index.ts
```

## Tool nova

1. Escreva a regra em `src/harness/`, recebendo a consulta por parâmetro.
2. Ligue em `src/tools.ts`, dentro de uma transação.
3. Registre em `src/server.ts`, com schema estrito e uma descrição que diga quando usar.
4. Teste a regra e o contrato.

## Comandos

| Comando | O que faz |
| --- | --- |
| `npm run db:setup` | Cria o schema e os dados de demonstração num banco local vazio |
| `npm run db:reset` | Apaga o schema local e refaz tudo |
| `npm run demo` | Roda a demonstração |
| `npm test` | Tipos, ESLint e testes |
