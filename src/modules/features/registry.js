/**
 * Novidades do Revenda Pro que passam pelos usuários beta antes de ir para todos. Uma novidade nova entra aqui e nasce "beta";
 * o superadmin libera para todos, volta para o beta ou desliga em Revenda Pro > Novidades. Depois de liberada e estável, a
 * condição sai do código e a linha sai daqui.
 *   title e description aparecem para o superadmin, para quem é beta e no aviso de lançamento: escreva para a revenda.
 *   before (opcional): chaves antigas que viraram esta. O que foi escolhido nelas vale até alguém mexer nesta.
 *   link (opcional): tela aberta pelo aviso. demo: só para conferir o funcionamento, nunca vai para todos.
 */
export const FEATURES = {
  "integracao-sigma": { title: "Sigma (novo)", description: "Ligue o seu painel Sigma com usuário e senha, sem instalar nada. O Revenda Pro entra nele sozinho pelo seu navegador, mostra os clientes com as TVs e renova quem pagar.", link: "#/paineis", before: ["sigma-navegador"] },
  "sigma-login": { title: "Sigma antigo (entra pela VPS)", description: "Só para quem já tem um painel ligado do jeito antigo. Não aparece mais em Adicionar painel: para liberar o Sigma às revendas, use “Sigma (novo)”.", link: "#/paineis" },
  "painel-api": { title: "Painel por API", description: "Ligue o seu painel só com o endereço, o usuário e a senha dele. O Revenda Pro lista, cria, edita e renova os clientes direto do servidor, sem deixar o navegador aberto.", link: "#/paineis" },
  "painel-deadpool": { title: "Painel Deadpool", description: "Ligue o seu painel Deadpool com usuário e senha para ver, criar, editar, bloquear e renovar os clientes por aqui, sozinho quando o Pix for pago.", link: "#/paineis" },
  "vencimentos-painel": { title: "Vencimento igual ao do painel", description: "O Revenda Pro compara o vencimento dos seus clientes com o painel IPTV, avisa no sino quando algum está diferente e copia a data do painel para a ficha com um toque.", link: "#/vencimentos" },
  "gerador-banner": { title: "Gerador de banner", description: "Monte banners de filmes e séries para o Instagram, os Stories, o status do WhatsApp e o Facebook, com ou sem a sua logo. São 32 modelos: o painel sugere o que mais combina com o título, e a aba Aleatório monta vários banners prontos de uma vez.", link: "#/banners" },
  "gerador-video": { title: "Gerador de vídeo", description: "Transforme um filme, uma série ou um Top 5 em um vídeo de 30 segundos com trilha sonora e, se quiser, uma voz narrando o resumo sem contar o final, pronto para Reels, Stories e status do WhatsApp. Fica dentro do Gerador de banner, no botão Vídeo.", link: "#/banners" },
  "fotos-whatsapp": { title: "Foto dos clientes", description: "Mostra a foto de perfil do WhatsApp ao lado do nome em Clientes e TVs. Precisa do número conectado em WhatsApp. Já vem ligada, e você desliga em “Fotos dos clientes”. Guardamos só o link, nunca a foto.", link: "#/whatsapp" },
  "teste-integracao": { title: "Teste de integração do painel", description: "Confere cada parte da ligação com o seu painel IPTV e gera um relatório para mandar ao suporte, sem senhas nem dados de clientes.", link: "#/paineis" },
  "exemplo-beta": { title: "Faixa de exemplo", description: "Mostra uma faixa no topo do painel de quem é beta. Serve só para conferir que o beta está funcionando.", demo: true },
};
