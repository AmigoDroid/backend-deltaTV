# Patch de integração DeltaTV + Media Station X

Extraia o conteúdo deste ZIP sobre a raiz do projeto `backend-deltaTV`, preservando os caminhos `src/app.js` e `src/modules/msx/`.

Não há migration nem dependência nova.

## Configuração no Media Station X
Em Settings > Start Parameter > Setup, informe:

`menu:http://x.deltatv.com.br/msx/menu.json`

## O que foi integrado
- Login por código do parceiro + usuário + senha.
- Identidade persistente do aparelho no armazenamento local do app MSX.
- Reutilização do serviço existente de ativação de parceiro e sessões DeltaTV, respeitando a configuração de HTTPS do Player Web.
- Renovação de sessão e logout.
- Catálogo Xtream sob demanda: categorias, canais, filmes, séries, temporadas e episódios.
- URLs de reprodução temporárias pelo gateway `/api/v1/play/me`, sem entregar credenciais Xtream ao cliente.
- Interface HTML5 hospedada no backend e aberta pelo menu do MSX; botão para retornar ao MSX.

## Observações
- A integração não altera os players existentes nem cria tabelas.
- A primeira versão usa interface HTML5 hospedada no backend, aberta pelo MSX via ação `link:`. A reprodução é feita pelo elemento de vídeo do navegador da TV, não pelo player nativo interno do MSX.
- Teste em cada modelo de TV: suporte a HLS, armazenamento local e teclado virtual variam por navegador/plataforma.

## Visual (atualização de design)
- Interface HTML5 do MSX redesenhada no padrão do DeltaTV: fundo azul-noite, roxo `#6d6bff`, fontes Bricolage Grotesque + Instrument Sans (com fallback do sistema), logo, abas em pílula, chips de subcategoria e cards em gradiente por tipo (Ao vivo / Filmes / Séries).
- Navegação por controle remoto: setas movem o foco entre os elementos, OK seleciona, Voltar (Esc/Backspace/botão Back da TV) retorna de episódio → temporadas → lista → MSX. Foco visível com borda branca.
- Esqueletos de carregamento, contador de itens e botão "← Voltar" ao navegar em séries.
- Arquivos alterados: `src/modules/msx/public/index.html`, `app.css`, `app.js`. Rotas, API e backend não mudaram.

## Interface na raiz
- A interface agora abre direto em `http://x.deltatv.com.br/` (também continua em `/msx/`). O parâmetro do MSX não muda: `menu:http://x.deltatv.com.br/msx/menu.json`.
- Os arquivos estáticos recebem um CSP próprio (sem `upgrade-insecure-requests`), aplicado só a eles; a API mantém o CSP do helmet.

## Logos e pôsteres
- Canais mostram o logo (caixa 16:10, imagem contida), filmes e séries mostram o pôster (2:3), como no Player Web. Temporadas usam o pôster da série.
- Sem imagem, ou se ela falhar ao carregar, o card mostra um visual de reserva em gradiente (iniciais do canal ou ícone de filme/série).
- O front-end procura a imagem nos campos `srcImage`, `image`, `logo`, `icon`, `stream_icon`, `cover`, `poster`, `thumbnail` e `thumb` de cada item da API `/catalog/items`.
- Se o navegador bloquear imagens `http` em página `https` (conteúdo misto), elas caem no visual de reserva.

## Parâmetro em HTTP
Os endereços do MSX (`menu.json`, `home.json`, `about.json`, `start.json`) agora usam `http://x.deltatv.com.br`. Parâmetro do MSX: `menu:http://x.deltatv.com.br/msx/menu.json`.
