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

## Funções de aparelho (iguais às da Roku e do Android) — versão 1.21
- **Samsung ou LG**: o app lê a assinatura do navegador da TV (Tizen = Samsung, webOS/NetCast = LG; o resto = "web") e o
  aparelho aparece no painel como Samsung/LG (`platform` tizen/webos, `appId` delta-tv-msx). Sessões antigas são atualizadas
  ao abrir (`POST /api/v1/msx/device`).
- **Ativação pelo QR**: a tela de entrada mostra o QR e o MAC virtual (fixo por instalação: o navegador não dá o MAC real).
  `POST /api/v1/msx/register` e `/register/status` usam o mesmo registro da Roku (prefixo `samsungtv-`/`lgtv-`/`webtv-`).
  O login manual (código, usuário e senha) continua.
- **Tempo real pelo MAC**: WebSocket em `/ws/device` (mesma origem da página), com espera crescente entre tentativas e
  HTTPS a cada minuto enquanto o canal não volta. Lista nova abre sozinha; lista removida volta para o QR.
- **Comandos do painel**: mensagem, atualizar catálogo, limpar cache, sincronizar acesso, desconectar, reiniciar e ping
  (confirmação pelo canal ou por `POST /api/v1/msx/commands/:id/ack`).
- **Vencimento e renovação**: aviso de vencimento da revenda, "Deseja renovar seu pacote hoje?", planos, QR do Pix com
  consulta a cada 4 s e "Cobrar na TV" (a cobrança enviada pela revenda abre direto no QR; nunca por cima do vídeo).

## Tema da revenda ("Personalizar Sistema") — versão 1.26
- Nome, logo, imagem de fundo, cores, cursor e efeitos vêm do mesmo tema do app Android (`PERSONALIZAR_SISTEMA.md`). Código em `theme.js`.
- A versão vem em `/api/v1/msx/xtream` (`themeVersion`). Só se for outra a TV chama `/api/v1/client/theme`. O aviso `theme` do canal
  em tempo real troca com o app aberto, e a versão é conferida de novo quando o canal reconecta. Com vídeo na tela, troca ao sair dele.
- Tudo fica no `localStorage` (`deltatv-msx-theme-v1`), com o fundo já desfocado e filtrado. O comando "Resetar app" apaga.
- As cores do tema são o próprio `app.css` com as cores trocadas. Ao criar uma tela, use as cores que já existem nele (tabela em `palette()`).
- Não muda: o nome e a imagem no menu do Media Station X (`start.json`, `menu.json`), que são os mesmos para todas as TVs.
