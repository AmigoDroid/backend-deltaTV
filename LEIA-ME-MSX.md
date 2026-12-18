# MSX — correção: erro "status: 0", navegação e reprodução HLS/TS

Extraia este ZIP sobre a raiz do `backend-deltaTV` (preserva `src/`, `nginx/`, `tests/`) e reinicie o backend.
**Não apague a pasta `src/modules/msx/public/img`** (as imagens não mudaram e não vêm neste ZIP).

## O que estava errado

| Sintoma | Causa | Correção |
|---|---|---|
| `start parameter error: Server responded with status: 0` | (1) O MSX, quando carregado por `https://msx.benzac.de` ou com o *security lock* ligado, **só aceita os JSONs por HTTPS** e troca `http://` por `https://` sozinho. Sem a porta 443, a conexão é recusada → status 0. (2) Mesmo com 443, o CORS da API respondia **403 sem `Access-Control-Allow-Origin`** para a origem do MSX (o navegador também mostra status 0). | `app.js`: arquivos do MSX agora são servidos **antes** do helmet/CORS, com `Access-Control-Allow-Origin: *`. JSONs passam a usar `https://`. **Mantenha a 443** (ver `nginx/x-msx.example.conf`). |
| "o MSX sempre considera a minha URL como https" | Regra do próprio MSX (acima). Além disso o helmet envia HSTS de 1 ano com `includeSubDomains`, que o navegador da TV guarda. | Em respostas HTTPS do host do MSX o servidor manda `Strict-Transport-Security: max-age=0` (o navegador esquece o HSTS antigo). |
| Navegação quebrada (listas vazias) | A interface consultava o painel Xtream **direto do navegador**. Painéis quase nunca enviam CORS → catálogo vazio ("Não foi possível consultar o servidor do provedor"). | Novo relay somente-leitura `GET /api/v1/msx/api?action=…` (`msx-relay.js`): lista fechada de ações, destino vindo do banco, SSRF-safe, cache de 60 s. Só o JSON do catálogo passa pelo servidor; **nenhum vídeo**. |
| Navegação: OK/Voltar | OK no player voltava a tela (o botão "Voltar" tinha o foco); "Voltar" no início fazia `history.go(1 - length)` e podia recarregar a página. | OK/Play/Pause alterna; ←/→ pulam 10 s (filmes/séries); ↑ foca "Voltar"; Stop sai. Saída do início usa `history.back()` com aviso. |
| HLS/TS não tocam | O app só fazia `<video src=…>`: depende do player nativo da TV, sem plano B, sem diagnóstico. | Cascata: **nativo → hls.js → mpegts.js** (locais em `public/vendor/`), com tempo limite por tentativa e diagnóstico na tela. |

## Passos

1. **nginx de `x.deltatv.com.br`**: porta **80 e 443**, ambas servindo o app, **sem redirect 80→443** e **sem HSTS** (modelo em `nginx/x-msx.example.conf`). Certificado válido na 443.
2. Reinicie o backend.
3. Na TV: MSX → Configurações → Start Parameter → **Setup** → host `x.deltatv.com.br` com o **security lock ligado** (HTTPS). Se já havia um parâmetro salvo, redefina.
4. Confira do seu computador:
   ```
   curl -i  http://x.deltatv.com.br/msx/start.json     # 200, sem Location:
   curl -i https://x.deltatv.com.br/msx/start.json     # 200, certificado válido
   curl -i -H 'Origin: https://msx.benzac.de' https://x.deltatv.com.br/msx/start.json   # 200 + Access-Control-Allow-Origin: *
   ```

## Limites (o que o código sozinho não resolve)

- **Reprodução**: o player nativo da TV não precisa de CORS; **hls.js e mpegts.js precisam** que o provedor envie CORS nos streams. Sem isso, só funciona o que a TV abrir nativamente. A tela mostra o motivo (ex.: `hls.js: manifestLoadError HTTP 0 (provedor sem CORS?)`).
- **Página do player aberta por HTTPS + provedor só HTTP** = conteúdo misto, o navegador bloqueia. A interface avisa na tela. Mantenha o link `link:http://x.deltatv.com.br/` do `home.json`.
- Painel que só atende HTTPS: o `/xtream` agora também devolve `originalBaseUrl`; ele só é usado se a página abrir por HTTPS.
- Se o HSTS vier do domínio raiz (`deltatv.com.br`) com `includeSubDomains`, `max-age=0` em `x.` não o anula: confira com `curl -sI https://deltatv.com.br | grep -i strict`.

## Testes

`tests/unit/msx-relay.test.js` (4 testes). A suíte unitária existente tem 26 falhas **anteriores** a esta correção (idênticas no projeto original); nenhuma nova.

## v1.18.0 — busca e desempenho
- Nova rota `GET /api/v1/msx/search?kind=live|movie|series&q=...` (busca no servidor, catálogo enxuto em cache por 10 min). A TV não baixa mais a lista inteira do provedor.
- Caixa de pesquisa em cada aba (Ao vivo, Filmes, Séries) e busca geral (menu "Buscar") usando a nova rota.
- Início, recomendados e guia (EPG) deixaram de carregar o catálogo completo (era a causa dos travamentos).
- Relay: pedidos idênticos simultâneos viram um só download do provedor; lista completa com tempo limite de 60 s.
- Atualizar: `git pull` e `pm2 restart all` (a interface é servida pelo backend, sem build).

## v1.21.0 — Controle remoto no Revenda Pro, saúde da DNS, WebSocket
- Revenda Pro: `GET/POST /api/v1/revenda-pro/devices/:id/remote` (refresh-catalog, clear-cache, show-message, sync-access, ping) e `GET /dns-health`, `/dns-health/:providerId/history`.
- Novo comando remoto `clear-cache` (exige app Roku build 155 / realtime build 70).
- Editar um DNS agora: limpa o cache do catálogo Xtream, esquece rotas fixadas daquele provedor e envia o aviso `dns-changed` às TVs da conta.
- WebSocket: queda só após ~2 min sem nenhum quadro da TV (antes: 1 ping sem pong em 30 s).

## v1.22.0 — Canal WebSocket por MAC
- A TV conecta em `/ws/device` com `{type:"auth",mode:"device",mac,installationId}` mesmo sem lista, expirada ou cancelada (só aparelhos já registrados). Recebe avisos `devices`/`reconnect`/`session` e comandos de aparelho (`show-message`, `reset-app`, `clear-cache`, `refresh-catalog`) e confirma (ack) pelo mesmo canal.
- Salvar/alterar uma ativação dispara o aviso `devices` ao aparelho (a TV sem lista busca a lista na hora).
- Novo comando `reset-app` (Revenda Pro e demais painéis): apaga os dados do app na TV.
- Proxy TMDB passou a aceitar `trending/*`, `movie|tv/popular|top_rated` (corrige VALIDATION_ERROR no /tmdb).

## v1.23.0 — Migração em massa: parceiro -> Revenda Pro
- Admin/Superadmin > Revenda Pro > aba "Migrar parceiros". API: `GET /partner-source`, `GET /partner-source/:id/devices`, `POST /partner-source/:id/preview|migrate` (mesmos prefixos `/admin/revenda-pro` e `/admin/workspace/revenda-pro`).
- Move aparelhos e fichas de clientes, copia os DNS do parceiro para a conta de destino e cria um código por DNS. Mesma rede obrigatória; MACs já existentes no destino ficam de fora.
