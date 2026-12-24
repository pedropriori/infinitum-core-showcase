# Gates

Um gate é uma checagem que recusa, segura ou pede algo antes de um erro virar problema. Cada um fica na camada que consegue cobrar a regra: o hook, que vê a ferramenta antes de ela rodar, ou o servidor MCP, que vê o registro antes de gravar.

| Gate | Quando roda | O que faz | Camada |
| --- | --- | --- | --- |
| G1 checkpoint | Fim do turno | Segura o encerramento se o estado mudou e a conversa não gravou onde parou | Hook |
| G2 contexto | Fim do turno | Pede checkpoint e sugere conversa nova acima do limite de tokens da `policy` | Hook |
| G4 segredo | Antes de escrever ou de commitar | Nega texto com padrão de chave, token ou URL de banco com senha | Hook |
| G5 risco | Antes de cada comando | Pergunta a uma pessoa ou nega: push forçado, apagar recursivo, SQL destrutivo, publicar | Hook |
| G6 arquivo proibido | Antes de criar arquivo | Nega arquivos de estado soltos, como `HANDOFF.md` e `TODO.md`, e aponta o lugar certo | Hook |
| G7 pronto | Ao criar e ao fechar task | Recusa task sem critério de pronto e fechamento sem resultado | Servidor |
| G8 forma do checkpoint | Ao gravar checkpoint | Recusa checkpoint fora da forma esperada | Servidor |
| G9 decisão humana | Ao aceitar uma decisão | Recusa aceite de agente sem a frase da pessoa. O hook procura a frase nas mensagens da conversa | Servidor e hook |

As regras do hook são dados, em [`harness.config.json`](../harness.config.json). Os limites que mudam por projeto ficam na tabela `policy`.

## Quando o próprio gate falha

Se o hook quebra, a sessão continua e o erro vai para um arquivo de log. A exceção é o G4: se ele não consegue verificar, nega.

No Codex não existe a resposta «perguntar». Lá, o que seria uma pergunta do G5 vira uma recusa, com o pedido para falar com a pessoa.

## Um mesmo hook para dois clientes

Claude Code e Codex mandam eventos com nomes e formatos diferentes. [`adapters.ts`](../mcp/src/hook/adapters.ts) traduz os dois para um evento comum, e as regras só conhecem esse evento:

```
Claude Code ─┐                                    ┌─ resposta do Claude Code
             ├─► evento comum ─► gates ─► veredito ─┤
Codex ───────┘                                    └─ resposta do Codex
```

## O que os gates não cobrem

O hook só vê o que o cliente mostra. Um comando dentro de um script, por exemplo, passa pelo nome do script. Por isso as regras que protegem o dado ficam no Postgres, descritas no [modelo de dados](data-model.md).
