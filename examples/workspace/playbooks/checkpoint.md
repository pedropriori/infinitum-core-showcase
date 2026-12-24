# checkpoint

Grave cedo e mais de uma vez. Uma conversa tem um registro só, atualizado a cada chamada.

1. `outcome`: `done`, `partial`, `blocked` ou `abandoned`.
2. `open_questions`: o que depende do humano.
3. `next_steps`: cada item vira task e passa pela mesma régua do `create_task`.
4. `notes_ref`: ponteiro `git:` ou `vault:` para texto longo. Nunca cole o texto.
