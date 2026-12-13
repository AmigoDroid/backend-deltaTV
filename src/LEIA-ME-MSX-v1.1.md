# MSX v1.3.0 (player e telas responsivas) — novo início, Favoritos e Voltar

Extraia este ZIP na pasta que contém `backend-deltaTV/` e reinicie o backend.

- Menu lateral removido; logo no topo direito; botões Favoritos e Configurações abaixo dos cartões.
- Favoritos: segure OK (ou tecla amarela) em canal, filme ou série; há também botão na TV ao vivo e no player. Ficam salvos no aparelho, por conta.
- Voltar: sobe um nível (player → episódios → séries → início) e mantém o foco. No início, pergunta antes de sair.

Testar na TV: Voltar em cada tela; OK curto (abre) e OK segurado (favorita).

- v1.4.0: Configurações mostra a lista atual e permite apagá-la deste aparelho.
- v1.5.0: logo nova (img/delta-logo.jpg, ícone delta-icon.png) e capa de fundo só na tela de login (img/bg.jpg); logo antiga removida.
- v1.5.2: start.json com objeto "launcher" (ícone da Delta TV no Launcher MSX); menu.json com image no item principal.
- v1.5.3: imagem do launcher (img/delta-logo.jpg) quadrada com margem de segurança, para não ser cortada.
- v1.5.5: ícone do MSX quadrado (img/delta-logo-sq.jpg): a logo original ocupa toda a largura e o espaço de cima/baixo é extensão da própria arte.
- v1.6.0: compatibilidade com TVs Samsung/LG mais antigas (sem inset/gap/grid do CSS moderno).
- v1.7.0: séries no padrão do app Roku (build 122): miniatura, duração e sinopse do episódio, episódios repetidos juntados em um, selos ASSISTIDO / PAROU AQUI / EM ANDAMENTO com barra de progresso, retomada de onde parou e foco no último episódio.
- v1.7.0 (início): tela inicial igual à do Roku — menu lateral (Início, TV ao vivo, Filmes, Séries, Favoritos, Configurações), banner com botão Assistir/Continuar e prateleiras "Continuar assistindo" e "Explorar", sobre o fundo grid-bg.jpg (o mesmo de Filmes/Séries/TV ao vivo). Favoritos e Configurações saíram dos botões de baixo e foram para o menu lateral.
