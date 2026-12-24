# Arquitetura

Como o Infinitum Core funciona por dentro, peça por peça. Cada seção diz qual problema existia, qual é o mecanismo e em que arquivo ele está. Dá para ler em ordem ou pular para o que interessa. [English version](architecture.en.md).

1. [As peças e as dependências](#1-as-peças-e-as-dependências)
2. [O caminho de uma escrita](#2-o-caminho-de-uma-escrita)
3. [A vida de uma conversa](#3-a-vida-de-uma-conversa)
4. [Engenharia de contexto](#4-engenharia-de-contexto)
5. [A máquina de estados da task](#5-a-máquina-de-estados-da-task)
6. [Filas, prioridade e ondas](#6-filas-prioridade-e-ondas)
7. [Vários agentes na mesma task](#7-vários-agentes-na-mesma-task)
8. [Decisões: o agente propõe, a pessoa decide](#8-decisões-o-agente-propõe-a-pessoa-decide)
9. [O hook por dentro](#9-o-hook-por-dentro)
10. [Isolamento por conta](#10-isolamento-por-conta)
11. [Erros escritos para um modelo](#11-erros-escritos-para-um-modelo)
12. [O Atlas sobre o mesmo domínio](#12-o-atlas-sobre-o-mesmo-domínio)
13. [Como foi construído e testado](#13-como-foi-construído-e-testado)

## 1. As peças e as dependências

Quem escreve no sistema são agentes, pessoas e scripts. Todos passam pela mesma biblioteca de domínio ou, no mínimo, pelas mesmas regras do banco.

```mermaid
flowchart LR
  CC[Claude Code] & CX[Codex] -->|stdio| MCP[server.ts<br/>29 tools]
  CC & CX -->|evento em JSON| HK[hook/]
  MCP --> T[tools.ts<br/>identidade e transação]
  T --> H[harness/<br/>domínio]
  HK --> H
  AT[Atlas<br/>outro repositório] --> H
  H -->|Q| PG[(Postgres)]
  EC[Echo] -->|HTTP| PG
```

| Peça | Responsabilidade | O que ela não faz |
| --- | --- | --- |
| [`server.ts`](../mcp/src/server.ts) | Declara as tools, valida a entrada com schemas estritos e formata a resposta | Não conhece SQL |
| [`tools.ts`](../mcp/src/tools.ts) | Resolve quem está chamando, abre a transação e chama o domínio | Não decide regra |
| [`harness/`](../mcp/src/harness/) | Regras de negócio e SQL: tasks, histórias, decisões, checkpoint, brief | Não importa driver de banco nem MCP |
| [`hook/`](../mcp/src/hook/) | Observa a sessão do agente e aplica os gates locais | Não abre conexão antes de cada ferramenta |
| [`migrations/`](../migrations/) | Tabelas, triggers, constraints e isolamento | Não dependem do código TypeScript |

O domínio não importa o driver. Ele recebe uma função `Q`, com o texto da consulta e os parâmetros:

```ts
type Q = <R extends object>(text: string, params?: unknown[]) => Promise<QueryResult<R>>;
```

Essa fronteira parece pequena, mas é ela que permite três usos do mesmo código: o servidor passa uma conexão do `pg`, o teste passa uma transação que será desfeita e o Atlas passa o driver serverless do Neon.

## 2. O caminho de uma escrita

O que acontece quando um agente chama `update_task(task_id: "8b4a52c2", status: "done", outcome: "…")`:

```mermaid
sequenceDiagram
  participant A as Agente
  participant S as server.ts
  participant T as tools.ts
  participant D as harness/tasks.ts
  participant P as Postgres
  A->>S: update_task("8b4a52c2", done, outcome)
  S->>S: schema estrito: campo desconhecido é erro
  S->>P: qual UUID começa com 8b4a52c2?
  S->>T: argumentos com o UUID inteiro
  T->>P: BEGIN
  T->>D: updateTask(ctx, input)
  D->>P: SELECT … FOR UPDATE
  D->>D: G7: o resultado aponta uma evidência?
  D->>P: a dona da task é outra conversa ativa?
  D->>P: UPDATE task
  P->>P: trigger: a transição é válida?
  P->>P: trigger: libera quem esperava e grava eventos
  D->>P: INSERT event task.edited (antes, depois, conversa)
  T->>P: COMMIT
  S-->>A: { id, status, lane, changed, warning? }
```

Três detalhes importam aqui:

- **Recusar vem antes de gravar.** A validação de forma acontece antes do primeiro `UPDATE`. Se algo falha depois, a transação inteira volta.
- **Dois registros de histórico.** O trigger grava *que* a linha mudou, venha de onde vier. O domínio grava *quem* mudou, o valor anterior e em qual conversa, porque o banco não tem como saber isso.
- **A resposta não repete a entrada.** O agente acabou de escrever o `outcome`, então devolvê-lo só gastaria contexto. `verbose: true` traz o registro inteiro.

O `checkpoint` usa o mesmo caminho para várias coisas de uma vez: grava a sessão, cria tasks dos próximos passos e atualiza as que andaram. Se um item é recusado, nada entra.

## 3. A vida de uma conversa

Uma conversa é uma linha na tabela `session`, única por conta, cliente e id da conversa. O hook e o servidor MCP são processos separados e escrevem na mesma linha, porque usam a mesma chave.

| Evento | O que o hook faz | Toca o banco? |
| --- | --- | :---: |
| `session.start` | Descobre o projeto pela pasta, cria a linha da sessão e injeta o brief | Sim |
| `prompt.submit` | Se a conversa ficou parada muito tempo com contexto grande, avisa que retomar custa mais que recomeçar | Não |
| `tool.before` | Roda os gates de segredo, arquivo, citação e risco | Não |
| `tool.after` | Anota fatos num arquivo local: arquivo escrito, commit, erro, task tocada | Não |
| `turn.end` | Decide se falta checkpoint e envia os fatos ao banco | Só se houver fatos novos |
| `context.compact` | Envia os fatos antes de o cliente resumir a conversa | Sim |
| `session.end` | Dispara um processo separado que calcula uso e custo e fecha a sessão | Sim, fora da sessão |

**Descobrir o projeto.** O caminho cadastrado mais específico vence. Se a pasta é um worktree fora do repositório, o hook pergunta ao Git qual é o checkout principal e usa o projeto dele. Assim, cada worktree novo não precisa de cadastro. ([`store.ts`](../mcp/src/hook/store.ts))

**Fechar sem prender.** O Codex dá 3 segundos para o evento de fim e o Claude Code, 5. Ler uma transcrição longa e abrir conexão pode passar disso, então o hook só marca `ended` no arquivo de estado e solta um processo filho. Se esse processo morrer, a próxima conversa encontra o estado marcado e tenta de novo.

## 4. Engenharia de contexto

O contexto de um modelo é um orçamento. O brief é o que o agente recebe ao abrir um projeto, e tem que caber em 2.000 tokens tanto com 5 tasks quanto com 500. ([`brief.ts`](../mcp/src/harness/brief.ts))

Este é um brief real, gerado com dados fictícios e cortado:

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

O mecanismo tem quatro partes:

1. **Carregar pouco.** Cada bloco tem um limite de itens que vem da tabela `policy`. A consulta já devolve o total com `count(*) OVER ()`, então o brief sabe quantos ficaram de fora sem buscar todos.
2. **Ordenar pelo que muda a próxima ação.** Primeiro o que dá para pegar agora, depois o que alguém já tem, o que espera uma pessoa, o que espera outra task e o que fica para depois. Dentro da fila, vencidas vêm na frente.
3. **Encolher em ordem fixa.** Se passar do teto, o brief corta decisões pela metade, depois conversas antigas, perguntas, texto herdado, tasks e, por último, a próxima ação. Decisões e tasks param de encolher em três itens.
4. **Nunca cortar calado.** O que saiu vira contagem com o nome da tool que mostra o resto. Se nem assim couber, o texto termina com `[ACIMA DO TETO]`.

```ts
while (estimateTokens(text) > maxTokens) {
  const next = SHRINK_STEPS.map((step) => step(view)).find((v) => v !== null);
  if (!next) break;
  view = next;
  text = renderBrief(data, view);
}
```

`renderBrief` é uma função pura, então a ordem dos cortes é testada sem banco. Outro teste gera o brief de todos os projetos e falha se um deles passar do teto.

**Medir em vez de supor.** Não havia um tokenizador local, então a régua veio das transcrições: em 16 respostas reais do brief, a mediana foi de 2,05 bytes por token. A estimativa usa 2, para errar contando a mais. A régua anterior, de 3, contava cerca de 30% a menos.

Outras economias seguem a mesma lógica: ids de 8 caracteres em vez de 36, com erro que lista os candidatos se o prefixo servir para mais de um; JSON sem indentação; listas em linhas de texto; e playbooks servidos como resources, que só entram no contexto quando alguém pede.

## 5. A máquina de estados da task

```mermaid
stateDiagram-v2
  [*] --> open
  open --> claimed: claim_task
  claimed --> in_progress
  in_progress --> blocked
  blocked --> in_progress
  in_progress --> done: resultado com evidência
  claimed --> open: release_task
  in_progress --> open: release_task
  blocked --> open: release_task
  done --> [*]
```

Todo estado aberto também pode ir para `cancelled`. `done` e `cancelled` são finais: para refazer, cria-se outra task que cita a antiga.

Cada regra desse desenho mora num lugar só:

| Regra | Onde é cobrada |
| --- | --- |
| Só estas transições existem | Trigger, [migration 006](../migrations/006_task_status_transitions.sql) e [008](../migrations/008_task_owner_session.sql) |
| Task `open` não tem dono | Trigger que limpa a reserva e constraint, [migration 008](../migrations/008_task_owner_session.sql) |
| Nasce com motivo, próxima ação e critério de pronto | G7 em [`validate.ts`](../mcp/src/harness/validate.ts), com tetos da `policy` |
| Fecha com evidência | G7: o resultado precisa citar um commit, um arquivo, uma URL ou um id |

A última regra veio de um problema comum com agentes: dizer que terminou sem ter terminado. O gate não prova que o trabalho está certo. Ele obriga a deixar um ponteiro que outra pessoa ou outro agente consegue conferir. Vale para agentes: a pessoa pode fechar pelo painel sem ele, e por isso a regra mora no domínio e não no banco.

## 6. Filas, prioridade e ondas

**A fila é calculada, nunca gravada.** A view [`task_flow`](../migrations/007_task_flow.sql) classifica cada task aberta na hora da leitura. A primeira condição que serve vence:

| Ordem | Condição | Fila |
| :---: | --- | --- |
| 1 | Alguém está com ela | em andamento |
| 2 | Depende de task ainda aberta | esperando |
| 3 | O prazo passou | pronta, ou com a pessoa |
| 4 | Só pode começar em data futura, ou espera um gatilho | depois |
| 5 | É de uma pessoa | com a pessoa |
| 6 | Prioridade 3 e sem prazo | depois |
| 7 | Todo o resto | pronta |

A regra 3 vem antes da 4 de propósito: task vencida nunca some numa fila de «depois».

**O quadrante também é derivado.** Prioridade 1 com prazo em até sete dias, ou que segura outra task, vira «agora». Prioridade 1 sem isso vira «agende». Ninguém precisa manter um campo de urgência.

**Ondas.** Uma história reúne tasks com dependências entre si, e a pergunta útil é o que pode andar em paralelo. O cálculo é uma ordenação topológica por camadas, em [`stories.ts`](../mcp/src/harness/stories.ts): a onda 1 são as tasks sem dependência aberta, e cada onda seguinte só depende das anteriores. Dependência de fora da história não muda a onda, só aparece como pendência.

```mermaid
flowchart LR
  subgraph onda 1
    A[Calcular frete no servidor]
    B[Montar o formulário]
    C[Escolher o texto do botão]
  end
  subgraph onda 2
    D[Ligar os dois atrás de uma flag]
  end
  subgraph onda 3
    E[Medir abandono]
  end
  A --> D
  B --> D
  D --> E
  C --> E
```

O algoritmo sempre termina porque o banco não deixa o ciclo existir: um trigger percorre as dependências com `WITH RECURSIVE` e recusa a aresta que o fecharia. Quando uma task fecha, outro trigger encontra as que ficaram livres e grava `task.unblocked`.

Para o trabalho paralelo não colidir em arquivos, cada task pode declarar `write_scope`, os caminhos que ela pretende mudar. Ela também pode sugerir um perfil de modelo (`fast`, `standard`, `deep`) e um nível de esforço.

## 7. Vários agentes na mesma task

O problema: dois agentes abrem o mesmo projeto e pegam a mesma task. A solução comum é uma trava com prazo. Só que um agente pode cair, ficar esperando uma pessoa por horas ou ter a janela fechada, e a trava erra nos três casos.

Aqui a reserva é **visível e não bloqueia**. `claim_task` grava qual conversa está com a task. Os demais recebem a informação e escolhem.

```mermaid
sequenceDiagram
  participant A as Claude Code
  participant P as Postgres
  participant B as Codex
  A->>P: claim_task
  P-->>A: claimed: true
  B->>P: claim_task
  P-->>B: claimed: false, com quem está e o último sinal
  Note over B: escolhe outra task, ou assume
  B->>P: claim_task(take_over: true)
  P->>P: grava task.handoff com a dona anterior
  P-->>B: claimed: true, avise a outra conversa
```

- **Ativa, parada ou desconhecida.** A conversa conta como ativa se o hook a abriu, não a fechou e houve sinal nos últimos 30 minutos. Sem hook, não há prova de que esteja aberta, então a resposta diz «pode estar ativa» em vez de fingir certeza.
- **A corrida está fechada.** Não existe trava de reserva, mas cada escrita trava a *linha* até o fim da transação. Dois `take_over` simultâneos entram em fila. O segundo percebe que a dona mudou desde que ele leu e devolve o estado novo, sem assumir por cima.
- **Mesma ordem de travas.** Claim e checkpoint gravam primeiro a sessão e depois a task, para um não esperar pelo outro em círculo.

O teste dessa corrida, em [`verify-008-race.ts`](../mcp/scripts/verify-008-race.ts), não conta com a sorte. Ele segura a trava numa conexão, confirma em `pg_stat_activity` que a segunda está esperando por aquela e só então solta. Como grava de verdade, roda à parte, num banco descartável, e não no `npm test`. ([`owner.ts`](../mcp/src/harness/owner.ts))

## 8. Decisões: o agente propõe, a pessoa decide

Agentes têm autonomia para criar, dividir, pegar e fechar tasks. Decisão é diferente, porque muda o rumo. São três barreiras:

1. **O banco** só aceita `decided_by` que aponte para um actor do tipo pessoa.
2. **O servidor** recusa o aceite de um agente que não traga a frase da pessoa.
3. **O hook** procura essa frase nas mensagens que a pessoa realmente escreveu na conversa. Se não achar, nega a chamada.

O aceite também não deixa a decisão virar papel. Toda proposta termina com uma tabela de rastreio, e cada item pendente precisa sair como task ou como «sem ação», com motivo. As tasks, o texto final, o estado e a decisão antiga que foi substituída mudam na mesma transação. ([`decisions.ts`](../mcp/src/harness/decisions.ts))

Tudo o que espera uma pessoa cai numa fila só, `need_human`: decisões propostas, tasks humanas prontas e perguntas da última conversa.

## 9. O hook por dentro

```
JSON do cliente ─► adaptador ─► evento comum ─► gates ─► veredito ─► JSON do cliente
                                     │
                                     └─► fatos em arquivo local ─► banco, no fim do turno
```

**Um núcleo, dois clientes.** Claude Code e Codex têm nomes de evento, formatos e capacidades diferentes. [`adapters.ts`](../mcp/src/hook/adapters.ts) traduz a entrada e a saída, e as regras só conhecem o evento comum.

**Registrar sem esperar o banco.** `tool.before` e `tool.after` rodam a cada ferramenta, às vezes em paralelo. Abrir uma conexão em cada um atrasaria tudo. Por isso os fatos vão para um arquivo que só recebe linhas no fim ([`state.ts`](../mcp/src/hook/state.ts)):

1. Cada fato é uma linha JSON acrescentada ao arquivo.
2. No envio, o arquivo é renomeado antes da leitura. O que chegar nesse meio-tempo cai num arquivo novo.
3. As linhas entram numa transação. Se der certo, o arquivo renomeado é apagado; se falhar, as linhas voltam para a fila.
4. Se o processo morrer no meio, o fechamento da conversa recupera o arquivo órfão.

**O gate de segredo lê o que o commit levaria.** Procurar chaves só no comando não basta. O G4 interpreta os argumentos do `git commit` para saber se ele leva o índice, os arquivos rastreados ou tudo, e lê esse diff. Se não consegue interpretar as aspas, examina tudo. Se o Git falha, nega. ([`gates.ts`](../mcp/src/hook/gates.ts))

**Falhar aberto, com uma exceção.** Um erro no hook devolve `{}` ao cliente e vai para um log, porque uma ferramenta auxiliar não pode derrubar o trabalho. Só o G4 falha fechado. A tabela completa está em [gates.md](gates.md).

## 10. Isolamento por conta

Cada tabela de estado tem `account_id` e RLS **forçada**, que vale até para o dono da tabela (só um superusuário escapa, e a aplicação não é um). A política compara a coluna com uma variável da sessão do banco.

Três armadilhas moldaram o código:

- **A corrida do pool.** O jeito óbvio de definir a conta é no evento `connect` do pool. Só que o pool não espera esse evento terminar, e a primeira consulta pode rodar sem conta. Com RLS isso não dá erro, dá zero linhas. Por isso [`db.ts`](../mcp/src/db.ts) pega a conexão, define a conta e só então a usa.
- **Pool em modo transação.** Ele pode entregar cada consulta a uma sessão diferente, e a variável se perderia. O código recusa esse endereço antes de conectar.
- **Chave estrangeira ignora RLS.** Uma FK simples aceitaria apontar para a sessão de outra conta. A [migration 009](../migrations/009_task_owner_same_account.sql) inclui a conta na chave.

## 11. Erros escritos para um modelo

Quem lê o erro vai tentar de novo em segundos. Se a mensagem só diz que falhou, ele repete igual. Todo erro do Core tem três partes: um código estável, o que está errado e o que fazer. ([`errors.ts`](../mcp/src/harness/errors.ts))

```text
[INVALID_FIELD] história com prazo (due) e sem on_fail. (constraint story_due_needs_on_fail)
sugestão: mande on_fail (o que acontece se o prazo passar) junto com due, ou tire o prazo com due: null.
```

Essa recusa nasceu numa constraint do Postgres. O domínio reconhece o nome dela e troca a mensagem técnica pela explicação, então a regra fica no banco sem o agente receber um erro cru.

Os problemas também vêm juntos. Um checkpoint com três defeitos recebe os três de uma vez, para o agente corrigir numa tentativa.

## 12. O Atlas sobre o mesmo domínio

O Core não tem tela. O Atlas é o painel web que a pessoa usa: projetos, tasks, histórias com ondas, decisões, conversas com custo e a página «Hoje», que junta o que só ela pode resolver. Ele fica em outro repositório, hoje privado, em Next.js.

O risco de uma segunda interface é copiar as regras e deixar as cópias divergirem. A saída foi não reescrever:

- **O código vem do Core.** Um script parte de [`writes.ts`](../mcp/src/harness/writes.ts), segue os imports e copia o conjunto para o Atlas, com o hash do commit de origem. Ele falha se algum arquivo importar um pacote fora da lista, e por isso o domínio não importa o driver.
- **A escrita é a mesma função.** Aceitar uma decisão no painel chama o mesmo `acceptDecision` da tool MCP. Muda o actor, que ali é uma pessoa e não precisa de citação.
- **O banco cobre o resto.** Mesmo uma cópia desatualizada do domínio passa pelos triggers e constraints.

Sobrou uma exceção: algumas leituras e o registro manual de uma sessão usam SQL próprio no Atlas. Essa escrita passa só pelas regras do banco.

## 13. Como foi construído e testado

**O ciclo.** Um problema observado no uso virava uma task com critério de pronto. Mudança de estrutura virava uma migration com o motivo no cabeçalho e, em várias, o caminho para desfazer. O sistema gerenciou a própria construção: as tasks do Core moravam no Core.

A ordem das migrations conta essa história:

| Etapa | O que o uso mostrou | O que mudou |
| --- | --- | --- |
| 001 a 003 | O estado se perdia entre conversas | Tabelas, eventos, isolamento |
| 004 e 005 | Tasks vagas e registros sem forma | Critério de pronto, checkpoint, limites como dado |
| 006 | Duas cópias da regra de status, e um terceiro escritor podia pular as duas | Transições no banco |
| 007 | Ninguém sabia o que dava para começar | Dependências, filas calculadas, liberação automática |
| 008 a 010 | Duas conversas na mesma task | Reserva por conversa, passagem explícita, FK com a conta |
| 011 a 013 | Tasks soltas não mostravam o resultado maior | Histórias, ondas, perfil de modelo, teto de prioridade alta |

**O que os testes cobrem.**

| Tipo | Como funciona |
| --- | --- |
| Unidade | Gates, adaptadores, brief e validação são funções puras e rodam sem banco |
| Domínio | Rodam no Postgres de verdade, dentro de transações desfeitas |
| Protocolo | Um cliente MCP real chama o servidor e confere os contratos das tools |
| Orçamento | O brief de cada projeto precisa caber no teto |
| Corrida | Duas conexões, com a ordem forçada, num script à parte: [`verify-008-race.ts`](../mcp/scripts/verify-008-race.ts) |

As regras de código ajudam na mesma direção: TypeScript estrito, sem `any`, e todo dado de fora (JSON do cliente, coluna `jsonb`, transcrição) entra como `unknown` e passa por um schema.

**Por onde começar a ler o código.** [`owner.ts`](../mcp/src/harness/owner.ts) para concorrência, [`brief.ts`](../mcp/src/harness/brief.ts) para contexto, [`gates.ts`](../mcp/src/hook/gates.ts) para as barreiras e [`007_task_flow.sql`](../migrations/007_task_flow.sql) para as filas.
