<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-pt-dark.svg">
    <img src="docs/assets/hero-pt-light.svg" width="100%" alt="Infinitum Core. A conversa acaba, o trabalho continua. Gestão de projetos para equipes de uma pessoa e vários agentes de código.">
  </picture>
</p>

<p align="center">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-8a6a26?style=flat-square">
  <img alt="Node 22.18 ou maior" src="https://img.shields.io/badge/Node-%E2%89%A5_22.18-8a6a26?style=flat-square">
  <img alt="Postgres 17 com RLS" src="https://img.shields.io/badge/Postgres_17-RLS-8a6a26?style=flat-square">
  <img alt="29 tools MCP" src="https://img.shields.io/badge/MCP-29_tools-8a6a26?style=flat-square">
  <img alt="Licença MIT" src="https://img.shields.io/badge/licen%C3%A7a-MIT-8a6a26?style=flat-square">
</p>

<p align="center">
  <a href="#a-ideia">A ideia</a> ·
  <a href="#veja-funcionando">Demonstração</a> ·
  <a href="#como-funciona">Como funciona</a> ·
  <a href="docs/architecture.md">Arquitetura a fundo</a> ·
  <a href="#rode-na-sua-máquina">Rodar</a> ·
  <a href="README.en.md">English</a>
</p>

O Infinitum Core é o motor de um gerenciador de projetos em que quem executa são agentes de código, como Claude Code e Codex, e quem decide é uma pessoa. Ele guarda projetos, histórias, tasks, dependências e decisões, entrega a cada agente só o contexto de que ele precisa e cobra as regras em código.

Ele responde a um problema concreto: agentes esquecem tudo quando a conversa termina. Quem usa mais de um, em vários projetos, vira o carteiro entre eles e explica de novo o que foi decidido, o que está pronto e quem está mexendo em quê.

> **Situação:** projeto encerrado. Rodou de 12 de setembro a 20 de dezembro de 2026, coordenando o meu trabalho em 19 projetos. Este repositório é a versão pública, com dados de demonstração, para estudo.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/atlas-story-dark.webp">
    <img src="docs/assets/atlas-story-light.webp" width="100%" alt="Atlas, o painel web: a história Checkout em uma página, com o cartão e sete tasks divididas em três ondas, e a lista de projetos à esquerda.">
  </picture>
</p>

<p align="center"><sub>O Atlas, painel web que roda sobre o Core, com dados fictícios. As ondas mostram o que pode andar em paralelo e são calculadas das dependências.</sub></p>

## A ideia

Se você conhece Linear ou Jira, já conhece metade: projetos, tasks, prioridades, prazos, dependências. A outra metade muda porque o leitor principal do quadro é um modelo.

| Pergunta | Num gerenciador feito para pessoas | Aqui |
| --- | --- | --- |
| Quem lê o quadro? | Uma pessoa, que filtra com os olhos | Um agente, que recebe um resumo de até 2.000 tokens |
| Como o trabalho passa adiante? | Reunião, comentário, memória | `checkpoint`: onde parou, o que falta, o que perguntar |
| Quem evita trabalho repetido? | A equipe se fala | A reserva mostra qual conversa está com a task e há quanto tempo deu sinal |
| O que garante o processo? | Combinado da equipe | Gates e regras no banco, que recusam e explicam |
| Quem decide? | Quem tiver acesso | Só uma pessoa. O agente propõe |

O sistema tem duas peças, em repositórios separados:

- **Core** (este repositório): o estado, as regras e a conversa com os agentes. São 29 tools MCP, um hook que acompanha a sessão e um Postgres.
- **Atlas** (repositório privado): o painel da pessoa. Mostra os projetos, as histórias em ondas, o custo de cada conversa e a página «Hoje», com o que só ela pode resolver. Ele usa a mesma biblioteca de domínio do Core, então um clique e uma chamada de agente passam pelas mesmas regras.

<details>
<summary><b>Ver a página «Hoje» do Atlas</b></summary>
<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/atlas-today-dark.webp">
    <img src="docs/assets/atlas-today-light.webp" width="100%" alt="Página Hoje do Atlas: a tarefa mais importante, o que mudou desde a última visita, a fila de decisões e tarefas da pessoa, o andamento das histórias e as conversas abertas com contexto e custo.">
  </picture>
</p>

</details>

## Veja funcionando

<p align="center">
  <img src="docs/assets/demo.svg" width="100%" alt="Terminal com a saída de npm run demo: task sem critério de pronto recusada, reserva em uso avisada, decisão de agente recusada, push forçado e chave da AWS barrados pelo hook, e outra conta vendo zero tasks.">
</p>

São trechos reais da saída de `npm run demo`, com as linhas longas cortadas. O script abre dois clientes MCP de verdade, chama o hook e consulta o banco:

| O que acontece | Por que importa |
| --- | --- |
| Uma task sem critério de pronto é recusada | Ninguém herda uma task que não diz quando acaba |
| O segundo agente descobre quem está com a task | Dois agentes não refazem o mesmo trabalho sem saber |
| O agente propõe uma decisão, mas não aprova | A decisão continua sendo de uma pessoa |
| O hook segura `git push --force` e nega uma chave da AWS | O erro caro para antes de acontecer |
| Outra conta consulta a mesma tabela e vê zero linhas | O isolamento é do banco, não do código que consulta |

## Em números

| 100 dias | 621 tasks | 95 decisões | 19 projetos | 4 agentes |
| :---: | :---: | :---: | :---: | :---: |
| 64 deles com estado gravado | 98% abertas por agentes, 291 concluídas | 68 aceitas por uma pessoa | no mesmo banco | Claude Code e Codex, em Windows e macOS |

## Como funciona

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-pt-dark.svg">
    <img src="docs/assets/architecture-pt-light.svg" width="100%" alt="Arquitetura: agentes usam o hook e o servidor MCP, a pessoa usa o Atlas, e os três chamam a mesma biblioteca de domínio sobre o Postgres. O Echo grava capturas no mesmo banco.">
  </picture>
</p>

Esta seção mostra o essencial de cada mecanismo. O detalhe, com sequência de chamadas, casos de borda e testes, está em **[docs/architecture.md](docs/architecture.md)**.

### 1. A conversa vira um registro

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lifecycle-pt-dark.svg">
    <img src="docs/assets/lifecycle-pt-light.svg" width="100%" alt="Cinco momentos de uma conversa: abre, pega, trabalha, grava e fecha, com o que o agente faz, o que o hook faz e o que fica no banco.">
  </picture>
</p>

O hook descobre o projeto pela pasta, até em um worktree do Git, e entrega o brief antes da primeira resposta. Durante o trabalho ele não abre conexão antes de cada ferramenta: anota os fatos num arquivo local e envia tudo no fim do turno. Se o estado mudou e o agente tenta parar sem gravar, o hook segura o encerramento e pede o checkpoint. → [A vida de uma conversa](docs/architecture.md#3-a-vida-de-uma-conversa)

### 2. O contexto tem orçamento

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/context-pt-dark.svg">
    <img src="docs/assets/context-pt-light.svg" width="100%" alt="O estado do projeto é limitado, ordenado, medido e encolhido até caber em 2.000 tokens.">
  </picture>
</p>

O brief tem o mesmo teto num projeto com 5 tasks ou com 500. A ordem segue uma pergunta: o que muda a próxima ação do agente? Quando não cabe, ele encolhe por uma sequência fixa e diz o que ficou de fora. → [Engenharia de contexto](docs/architecture.md#4-engenharia-de-contexto)

### 3. Vários agentes ao mesmo tempo

```mermaid
flowchart LR
  A[claim_task] --> B{alguém está<br/>com ela?}
  B -->|não| C[é sua]
  B -->|sim| D[mostra a conversa<br/>e o último sinal]
  D -->|escolhe outra| E[próxima task pronta]
  D -->|take_over| F[assume e grava<br/>a passagem]
```

A reserva não tranca, porque um agente pode cair e deixar a task presa. O que é protegido é a escrita: cada mudança trava a linha até o fim da transação, então duas conversas que tentam assumir juntas entram em fila, e a segunda recebe o estado novo em vez de passar por cima.

As tasks de uma história formam um grafo. O Core calcula as **ondas**, que são os grupos que podem andar em paralelo, e o banco recusa a dependência que fecharia um ciclo. Quando uma task termina, as que ela segurava são liberadas sozinhas. → [Ondas](docs/architecture.md#6-filas-prioridade-e-ondas) e [concorrência](docs/architecture.md#7-vários-agentes-na-mesma-task)

### 4. Autonomia com limite

Agentes criam, dividem, pegam e fecham tasks sozinhos. O que muda o rumo ou não tem volta fica com a pessoa. Instrução em prompt é um pedido, e um modelo pode ignorar um pedido, por isso cada regra mora na camada mais funda que consegue cobrá-la:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-pt-dark.svg">
    <img src="docs/assets/layers-pt-light.svg" width="100%" alt="Três camadas: o hook confere antes de a ferramenta rodar, o servidor MCP confere ao gravar e o Postgres confere no dado, para qualquer escritor.">
  </picture>
</p>

Para fechar uma task, o agente precisa apontar uma evidência: um commit, um arquivo ou uma URL. Para registrar que você aceitou uma decisão, precisa citar a sua frase, e o hook confere se ela está mesmo na conversa. → [Decisões](docs/architecture.md#8-decisões-o-agente-propõe-a-pessoa-decide) e [lista de gates](docs/gates.md)

### 5. O caminho de uma escrita

O que acontece quando um agente fecha uma task:

```
update_task("8b4a52c2", done, outcome)
   │
   ├─ server.ts     campo desconhecido é erro; o id curto vira o UUID
   ├─ tools.ts      descobre quem chama e abre a transação
   ├─ harness/      trava a linha · exige evidência · avisa se outra conversa está com ela
   ├─ Postgres      confere a transição · libera quem esperava · grava os eventos
   │
   └─ { id, status, lane, changed }     sem repetir o que o agente acabou de mandar
```

A biblioteca `harness/` não conhece o MCP nem o driver do banco: ela recebe uma função de consulta. Por isso o mesmo código serve ao servidor, ao hook, ao Atlas e aos testes, que rodam no Postgres de verdade e desfazem tudo no fim. → [O caminho de uma escrita](docs/architecture.md#2-o-caminho-de-uma-escrita)

## Decisões de engenharia

| Decisão | Por quê | O que custa | Onde |
| --- | --- | --- | --- |
| Reserva de task sem trava | Agente que cai no meio deixaria a task presa. Outra conversa pode assumir, e a troca vira evento | Dois agentes podem insistir na mesma task, e só recebem aviso | [`owner.ts`](mcp/src/harness/owner.ts) |
| Resumo com teto de tokens | Contexto custa dinheiro e atenção. O que não cabe vira contagem, e um teste falha se passar do teto | O agente às vezes precisa de uma segunda chamada | [`brief.ts`](mcp/src/harness/brief.ts) |
| Chaves estrangeiras compostas com a conta | A checagem de FK ignora RLS, então uma FK simples aceitaria uma linha de outra conta | Um índice a mais por tabela | [`009`](migrations/009_task_owner_same_account.sql) |
| Limites são dados, não código | Mudar um teto é mudar uma linha da tabela `policy`, sem migration nem deploy | Banco sem a linha certa falha na primeira leitura | [`policy.ts`](mcp/src/harness/policy.ts) |
| O gate de segredo falha fechado e os outros falham abertos | Um bug do hook não pode travar o dia de trabalho, mas vazar uma chave não tem volta | Uma falha dos outros gates só aparece no log | [`gates.ts`](mcp/src/hook/gates.ts) |
| Erro explica o próximo passo | Quem lê o erro é um modelo. `[CÓDIGO] mensagem` com uma sugestão deixa ele se corrigir sozinho | Cada recusa precisa de texto próprio | [`errors.ts`](mcp/src/harness/errors.ts) |
| TypeScript direto no Node, sem build | O que está no disco é o que roda | Exige Node 22.18 ou maior | [`tsconfig.json`](mcp/tsconfig.json) |

O modelo de dados e a história das migrations estão em [docs/data-model.md](docs/data-model.md).

## Como foi construído

O sistema gerenciou a própria construção. Cada mudança começou por um problema visto no uso, virou uma task com critério de pronto e, quando mexia em estrutura, uma migration com o motivo no cabeçalho:

| Problema visto no uso | O que entrou |
| --- | --- |
| Tasks vagas, que ninguém sabia quando acabavam | Critério de pronto, checkpoint e limites como dado ([004](migrations/004_harness_v2.sql)) |
| A regra de status existia em duas cópias, e um script podia pular as duas | Transições dentro do banco ([006](migrations/006_task_status_transitions.sql)) |
| Task concluída não liberava quem esperava por ela | Dependências e filas calculadas ([007](migrations/007_task_flow.sql)) |
| Duas conversas na mesma máquina pareciam o mesmo agente | Reserva por conversa ([008](migrations/008_task_owner_session.sql)) |
| Uma chave estrangeira aceitava dado de outra conta | FK composta com a conta ([009](migrations/009_task_owner_same_account.sql)) |
| O agrupamento de tasks vivia improvisado nos títulos | Histórias e ondas ([011](migrations/011_story.sql)) |

São cerca de 10 mil linhas de TypeScript em domínio e hook, mais 5,8 mil de testes: funções puras, domínio no banco real, contrato das tools por um cliente MCP e um teste que falha se o brief passar do teto. → [Construção e testes](docs/architecture.md#13-como-foi-construído-e-testado)

## Rode na sua máquina

Você precisa de Node 22.18 ou maior e de Docker. O banco é local, e as senhas do `.env.example` só valem nele.

```bash
cp .env.example .env
docker compose up -d --wait
cd mcp && npm ci
npm run db:setup
npm run demo
```

`npm test` roda a checagem de tipos, o ESLint e 274 testes, boa parte contra o Postgres. Para voltar aos dados iniciais, use `npm run db:reset`.

Para usar no Claude Code, registre o servidor com o caminho absoluto do repositório:

```bash
claude mcp add infinitum-core -- node /caminho/para/o/repo/mcp/src/index.ts
```

Depois peça: «mostre o contexto do projeto infinitum-core». As 29 tools estão em [mcp/README.md](mcp/README.md).

## Estrutura

```
mcp/src/harness/   domínio: tasks, histórias, decisões, brief, checkpoint
mcp/src/hook/      gates, adaptadores de cliente, fatos e custo da sessão
mcp/src/           servidor MCP e conexão
mcp/test/          testes
migrations/        schema numerado: tabelas, triggers, RLS e policy
echo/              Worker que recebe ideias soltas do celular e do terminal
examples/          pasta de trabalho de demonstração, com playbooks
docs/              arquitetura, gates e modelo de dados
```

Para ler o código, comece por [`owner.ts`](mcp/src/harness/owner.ts) (concorrência), [`brief.ts`](mcp/src/harness/brief.ts) (contexto) e [`007_task_flow.sql`](migrations/007_task_flow.sql) (filas). O [modelo de dados](docs/data-model.md) mostra as tabelas.

## Limites conhecidos

- O sistema foi feito para uma pessoa com vários agentes. O schema separa contas, mas não existe login nem equipe.
- O Core não inicia agentes. Uma pessoa abre a conversa, e o agente encontra o trabalho.
- Toda escrita nas tabelas de estado gera um evento, mas o banco não impede que o papel da aplicação altere a tabela de eventos.
- O Echo não tem testes automatizados.
- As mensagens do sistema são em português.
- O Atlas não está neste repositório. Nos comentários do código ele aparece como «o painel».

## Licença

[MIT](LICENSE). Feito por [Pedro Priori](https://github.com/pedropriori).
