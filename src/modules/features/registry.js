/**
 * Novidades do Revenda Pro que passam pelos usuários beta antes de ir para todos. Uma novidade nova entra aqui e nasce "beta";
 * o superadmin libera para todos, volta para o beta ou desliga em Revenda Pro > Novidades. Depois de liberada e estável, a
 * condição sai do código e a linha sai daqui.
 *   title e description aparecem para o superadmin, para quem é beta e no aviso de lançamento: escreva para a revenda.
 *   link (opcional): tela aberta pelo aviso. demo: só para conferir o funcionamento, nunca vai para todos.
 */
export const FEATURES = {
  "exemplo-beta": { title: "Faixa de exemplo", description: "Mostra uma faixa no topo do painel de quem é beta. Serve só para conferir que o beta está funcionando.", demo: true },
};
