# MSX com o visual do app Roku, direto no provedor e só HTTP

Extraia este ZIP sobre a raiz do projeto `backend-deltaTV` (preserva `src/...`) e reinicie o backend.

## O que mudou
1. **Visual/layout do Roku** em `src/modules/msx/public/` (`index.html`, `app.css`, `app.js`, `img/`): menu lateral, banner rotativo, cartões, categorias + grade de capas, lista de canais com pré-visualização, temporadas/episódios.
2. **Busca direta no provedor:** novo `GET /api/v1/msx/xtream` (painel `http://`, usuário, senha). A interface consulta `player_api.php` e reproduz direto no provedor. As rotas `/api/v1/msx/catalog/*` e o link de reprodução pelo gateway `/api/v1/play` deixaram de ser usados pelo MSX e foram removidos de `msx.routes.js`.
3. **Somente HTTP:** CSP do MSX sem `https`, sem fontes externas, HSTS removido nas respostas do MSX, painel sempre devolvido como `http://`, imagens trazidas para `http://`.
4. **MSX fora da política "PlayerWeb":** `web-https.js`, `mirror/mode.js` e `platform-settings.service.js` agora tratam `appId = delta-tv-msx` como não-web (sem HTTPS automático nem proxy forçado). O login do MSX passa `web: false`.

## Atenção
- O navegador do MSX consulta o painel de outro domínio: o painel do provedor precisa aceitar isso (cabeçalho CORS). Se o catálogo não carregar, é o primeiro ponto a verificar.
- Como no app Roku, usuário e senha reais do provedor chegam ao aparelho, mesmo para listas configuradas como "proxy" no painel admin.
- Painel que só atende por HTTPS não funciona no MSX (só http).
- Aparelhos já logados continuam valendo; o acesso passa a usar o novo fluxo na próxima abertura.

## Fora desta versão (existem no Roku)
Favoritos, "Continuar assistindo" e busca.
