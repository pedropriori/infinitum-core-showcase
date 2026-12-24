# Hook

`infinitum-hook.mjs` é o ponto de entrada que Claude Code e Codex chamam a cada evento. A implementação fica em [`mcp/src/hook/`](../mcp/src/hook/), e o que cada gate faz está em [docs/gates.md](../docs/gates.md).

Dá para testar sem instalar nada, passando um evento pela entrada padrão:

```bash
echo '{"session_id":"teste","cwd":".","tool_name":"Bash","tool_input":{"command":"git push --force"}}' | node hooks/infinitum-hook.mjs claude PreToolUse
```

Para ver o que a instalação mudaria nas configurações do Claude Code, sem gravar:

```bash
node hooks/infinitum-hook.mjs install --client claude --dry-run
```

Sem `--dry-run`, o comando escreve em `~/.claude/settings.json` e passa a valer em toda conversa dessa máquina. As outras configurações do arquivo ficam como estão.
