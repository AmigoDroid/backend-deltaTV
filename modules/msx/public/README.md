# DeltaTV no Media Station X

Start parameter (MSX → Configurações → Start Parameter → Setup): host `x.deltatv.com.br`, com o *security lock* (HTTPS) ligado.
`start.json` aponta para `menu:https://x.deltatv.com.br/msx/menu.json`; o app/player abre por `link:http://x.deltatv.com.br/`.

- **Login e catálogo**: API do DeltaTV (`/api/v1/msx`: `/login`, `/session/refresh`, `/me`, `/xtream`, `/api`). `/api` é um relay somente-leitura do `player_api.php` (sem CORS no aparelho).
- **Reprodução**: direta no provedor, em ordem: player nativo → hls.js → mpegts.js (`vendor/`, Apache-2.0). hls.js/mpegts.js exigem CORS do provedor.
- Código em ES5 de propósito (navegadores de TV antigos).

## TMDB (capa, banner, sinopse, nota, elenco)
- Tela de informações de filmes **e** séries no desenho do app Roku. O servidor busca no TMDB (`/api/v1/msx/tmdb/details`, `/tmdb/season`; código em `msx-tmdb.js`) e o token fica só na VPS.
- Variável de ambiente: `TMDB_ACCESS_TOKEN` (token v4) **ou** `TMDB_API_KEY` (chave v3). Sem ela a tela usa só os dados do painel Xtream.
- Fotos, nomes e sinopses dos episódios que o provedor não trouxe também vêm do TMDB.
- Testes do servidor: `node --test modules/msx/msx-tmdb.test.js`.
- As imagens do TMDB (capa, banner, fotos de episódio) são entregues pelo próprio servidor do app (`/api/v1/msx/tmdb/img/<tamanho>/<arquivo>`), então a TV não precisa acessar `image.tmdb.org` por HTTPS.
- Fileira "Recomendados para você" (estilo Netflix, com número ao lado de cada capa): só recomendações do TMDB (recomendados + similares, na ordem dele) que existem na lista do usuário, até 10. Sem itens suficientes, mostra menos; não completa com a categoria. A lista completa do tipo é carregada em segundo plano (a mesma da busca) para achar mais títulos.
- Recomendados: o nome do provedor é comparado ignorando prefixos ("PT - ", "BR | "), qualidade e ano. Quem não está na lista aparece esmaecido no fim da fileira (aviso ao clicar).
