/**
 * Novidades do Revenda Pro que passam pelos usuários beta antes de ir para todos. Uma novidade nova entra aqui e nasce "beta";
 * o superadmin libera para todos, volta para o beta ou desliga em Revenda Pro > Novidades. Depois de liberada e estável, a
 * condição sai do código e a linha sai daqui.
 *   title e description aparecem para o superadmin, para quem é beta e no aviso de lançamento: escreva para a revenda.
 *   link (opcional): tela aberta pelo aviso. demo: só para conferir o funcionamento, nunca vai para todos.
 */
export const FEATURES = {
  "sigma-login": { title: "Sigma com usuário e senha", description: "Ligue o seu painel Sigma com o mesmo usuário e senha que você usa para entrar nele. Se o seu Sigma pedir captcha, a tela mostra como ligar pelo token.", link: "#/paineis" },
  "sigma-navegador": { title: "Sigma no seu navegador", description: "Consulte os clientes do seu Sigma pelo Revenda Pro, usando o Chrome e a internet do seu computador. A senha e a sessão do Sigma ficam só nele.", link: "#/sigma-navegador" },
  "integracao-sigma": { title: "Sigma Integração Residencial", description: "Um computador da sua casa faz o login no Sigma pela sua internet, a pedido do Revenda Pro. Cadastre o painel com URL, usuário e senha; a senha fica cifrada e o login roda no seu PC.", link: "#/integracao-sigma" },
  "teste-integracao": { title: "Teste de integração do painel", description: "Confere cada parte da ligação com o seu painel IPTV e gera um relatório para mandar ao suporte, sem senhas nem dados de clientes.", link: "#/paineis" },
  "exemplo-beta": { title: "Faixa de exemplo", description: "Mostra uma faixa no topo do painel de quem é beta. Serve só para conferir que o beta está funcionando.", demo: true },
};
