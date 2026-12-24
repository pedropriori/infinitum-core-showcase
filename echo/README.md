# Echo

Um Worker da Cloudflare com uma rota: `POST /capture`. Ele recebe texto, link ou arquivo, deduz o tipo e grava na caixa de entrada do Core. Quem envia não escolhe categoria; a triagem vem depois, com `triage_capture`.

```bash
node echo/capture.js "uma ideia solta"
node echo/capture.js https://exemplo.com/artigo
node echo/capture.js ./audio.m4a "contexto opcional"
```

Os arquivos vão para o R2, e o banco guarda só o ponteiro. Se a gravação no banco falha, o arquivo enviado é apagado.

## Publicar o seu

O Worker usa o driver HTTP do Neon, então precisa de um banco no Neon e não funciona com o Postgres local do `docker-compose.yml`.

1. Crie um bucket no R2 com o nome que está em `wrangler.toml`.
2. Guarde os segredos com `npx wrangler secret put`: `ECHO_TOKEN`, `DATABASE_URL`, `INFINITUM_ACCOUNT_ID` e `INFINITUM_CAPTURED_BY`.
3. Rode `npm ci` e `npm run deploy`.
4. Preencha `ECHO_URL` e `ECHO_TOKEN` no `.env` para usar o `capture.js`.

Não há testes automatizados para esta pasta.
