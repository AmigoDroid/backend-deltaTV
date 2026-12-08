# DeltaTV no Media Station X

Parâmetro de início no MSX: `menu:http://x.deltatv.com.br/msx/menu.json`

- **Visual:** mesmo layout do app Roku (menu lateral, banner, cartões Ao vivo/Filmes/Séries, categorias à esquerda e grade de capas), desenhado num palco 1280×720 que se ajusta à tela.
- **Só HTTP:** nenhum recurso https (sem Google Fonts); o CSP do MSX não admite https e o HSTS é removido nas respostas do MSX.
- **Sem proxy da API:** o login e a licença usam `/api/v1/msx` (`/login`, `/session/refresh`, `/me`, `/xtream`). O catálogo (categorias, canais, filmes, séries, episódios) e a reprodução vão **direto ao painel do provedor** (`player_api.php` e `/live|movie|series/usuário/senha/id`), como no app Roku.
- **Credenciais:** `/api/v1/msx/xtream` entrega painel (sempre `http://`), usuário e senha ao aparelho autorizado. Ficam só em memória; não são gravados no navegador.
- **Identidade:** UUID local → MAC virtual `webtv-…`. O MSX (appId `delta-tv-msx`) fica fora da política de HTTPS automático e de proxy forçado do PlayerWeb.
