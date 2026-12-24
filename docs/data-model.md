# Modelo de dados

```mermaid
erDiagram
  account ||--o{ actor : tem
  account ||--o{ project : tem
  project ||--o{ task : agrupa
  project ||--o{ decision : registra
  project ||--o{ session : recebe
  story ||--o{ task : reúne
  task ||--o{ task_dependency : "depende de"
  session ||--o{ task : reserva
  actor ||--o{ session : conduz
  account ||--o{ capture : guarda
  account ||--o{ event : acumula
```

| Tabela | O que guarda |
| --- | --- |
| `actor` | Quem escreve: uma pessoa, um agente em uma máquina ou um serviço |
| `task` | O trabalho, com motivo, critério de pronto, próxima ação e a conversa que está com ele |
| `task_dependency` | O que precisa acabar antes |
| `story` | Um conjunto de tasks com começo, conflito e fim. As ondas de execução são calculadas das dependências |
| `decision` | Proposta por qualquer um, aceita só por pessoa |
| `session` | Uma conversa: resultado, perguntas abertas, uso de tokens e custo |
| `capture` | A caixa de entrada: texto, link ou ponteiro de arquivo |
| `policy` | Limites e configurações que valem para a conta ou para um projeto |
| `event` | O histórico: um registro para cada escrita nas tabelas de estado |
| `judgment`, `eval_result` | Julgamentos de modelo e resultados de avaliação. Ficaram no schema, e o servidor não chegou a usar |

A view `task_flow` calcula a fila de cada task (pronta, em andamento, esperando, com a pessoa, mais tarde) a partir das dependências e dos prazos. Ela não grava nada, então a fila nunca fica velha.

## Regras que moram no banco

- **Conta isolada.** Todas as tabelas têm RLS ligada e forçada. A aplicação conecta com um papel sem `BYPASSRLS` e define a conta antes da primeira consulta. Sem conta definida, não volta linha nenhuma.
- **Status válido.** Um trigger recusa saltos como `open` para `done`, venha a escrita de onde vier.
- **Dependência sem ciclo.** Um trigger recusa a aresta que fecharia o ciclo.
- **Decisão humana.** Uma decisão só fica aceita com `decided_by` apontando para um actor do tipo pessoa.
- **Task aberta não tem dono.** Voltar para `open` limpa a reserva no próprio banco.
- **Histórico.** Triggers gravam um evento para cada inclusão, mudança ou remoção.

## Conexão

O servidor recusa endereço de pool em modo transação. A conta é definida na sessão do banco, e um pool desse tipo pode entregar cada consulta a uma sessão diferente.

## Migrations

São arquivos SQL numerados, com o motivo da mudança no cabeçalho e, em vários, o caminho para desfazer. `npm run db:setup` aplica todos em ordem num banco vazio, e só aceita banco local.

| Migration | O que mudou |
| --- | --- |
| [001](../migrations/001_core_schema.sql) | Schema inicial, eventos por trigger e RLS |
| [002](../migrations/002_app_role.sql) | Papel da aplicação, sem poder ignorar a RLS |
| [003](../migrations/003_seed.sql) | Conta e actors de demonstração |
| [004](../migrations/004_harness_v2.sql) | Checkpoint, critério de pronto e limites em `policy` |
| [005](../migrations/005_task_assignee_typed.sql) | Fim do valor coringa em `assignee` |
| [006](../migrations/006_task_status_transitions.sql) | Transições de status no banco |
| [007](../migrations/007_task_flow.sql) | Dependências, liberação automática e filas |
| [008](../migrations/008_task_owner_session.sql) | Reserva por conversa e devolução de task |
| [009](../migrations/009_task_owner_same_account.sql) | Chave estrangeira que inclui a conta |
| [010](../migrations/010_task_owner_possibly_active.sql) | Texto da regra de conversa ativa |
| [011](../migrations/011_story.sql) | Histórias, escopo de escrita e perfil de modelo |
| [012](../migrations/012_task_model_effort_max.sql) | Mais um nível de esforço de modelo |
| [013](../migrations/013_priority_limits.sql) | Limite de tasks de prioridade alta |

Os scripts `mcp/scripts/verify-*.ts` testaram as migrations com estrutura nova antes de elas irem para o banco real, inclusive a corrida entre duas conversas pela mesma task.
