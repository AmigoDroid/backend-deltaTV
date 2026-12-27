/*
 * Lê o que o Sigma respondeu e diz, com nome certo, em que ponto a entrada parou. Só regras puras: sem rede, sem navegador e sem segredo.
 *
 * Três coisas parecidas e diferentes:
 *   1. BLOQUEIO: a página nem abriu (403, 429). Quem barra é o servidor ou a Cloudflare, antes de existir login. O CAP não participa;
 *   2. CAP: a página abriu, pediu o desafio (…/challenge) e o painel aprovou ou recusou a solução (…/redeem);
 *   3. LOGIN: o painel recebeu usuário e senha (POST /api/auth/login) e respondeu.
 */
const lower = (h, k) => String(h?.[k] || "").toLowerCase();

/** A página de entrada não abriu? Devolve { kind, status, text } ou null. */
export function blockedAt(status, headers = {}) {
  const cf = lower(headers, "server").includes("cloudflare") || !!headers["cf-ray"];
  if (lower(headers, "cf-mitigated") === "challenge") return { kind: "cloudflare_desafio", status, text: `A Cloudflare do Sigma pediu uma verificação antes de abrir a página (HTTP ${status}).` };
  if (status === 429) return { kind: "limite", status, text: "O Sigma recebeu acessos demais deste endereço de internet e pediu para esperar (HTTP 429)." };
  if (status === 403) return cf ? { kind: "cloudflare_403", status, text: "O acesso foi recusado antes da tela de login, e a resposta passou pela Cloudflare (HTTP 403)." }
    : { kind: "servidor_403", status, text: "O servidor do Sigma recusou este acesso antes da tela de login (HTTP 403)." };
  if (status >= 500) return { kind: "fora_do_ar", status, text: `O Sigma está com erro ou fora do ar (HTTP ${status}).` };
  return null;
}

/** Resposta do CAP à solução do navegador: { ok } ou { ok: false, automation, reason }. `reason` é só o código, nunca o token. */
export function capAnswer(status, json) {
  if (json?.success === true && status < 300) return { ok: true };
  const raw = [json?.reason, json?.error].map((x) => String(x || "")).find((x) => /^[a-z][a-z0-9_]{2,60}$/.test(x)) || `http_${status}`;
  const said = `${json?.reason || ""} ${json?.error || ""}`;
  return { ok: false, reason: raw, automation: /automated|automation|behavior_agent/i.test(said), environment: json?.instr_error === true };
}

/** Resposta do painel ao login: { ok } ou { ok: false, kind, text }. Em caso de sucesso o corpo nem deve ser lido por quem chama. */
export function loginAnswer(status, text = "") {
  if (status >= 200 && status < 300) return { ok: true };
  if (/cap[-_]token|captcha|turnstile|not a robot|n[ãa]o (é|sou) um rob[ôo]/i.test(text)) return { ok: false, kind: "cap_no_login", text: "O Sigma recusou o login porque a verificação (CAP) não foi concluída." };
  if (/two.?factor|2fa|duas etapas|dois fatores/i.test(text)) return { ok: false, kind: "duas_etapas", text: "O Sigma pediu o código em duas etapas. Digite na janela dele." };
  if (status === 429) return { ok: false, kind: "limite", text: "O Sigma pediu para esperar: foram muitas tentativas de entrar." };
  const json = /^\s*[{[]/.test(text);
  if (json && [400, 401, 403, 422].includes(status)) return { ok: false, kind: "senha", text: "O Sigma não aceitou o usuário e a senha." };
  if ([403, 503].includes(status)) return { ok: false, kind: "bloqueio_no_login", text: `A página abriu, mas o envio do login foi bloqueado (HTTP ${status}).` };
  return { ok: false, kind: "desconhecido", text: `O Sigma respondeu ao login de um jeito que não reconhecemos (HTTP ${status}).` };
}

/** O que dá para fazer em cada caso, sem contornar nada. */
export const NEXT_STEP = {
  cloudflare_desafio: "Se a verificação aparecer na janela, resolva por ela. Se não passar, quem administra a Cloudflare do Sigma precisa liberar este acesso.",
  cloudflare_403: "Quem administra a Cloudflare do Sigma vê o motivo em Segurança → Eventos e pode liberar este endereço de internet.",
  servidor_403: "Quem administra o servidor do Sigma precisa ver a regra que recusou este endereço de internet.",
  limite: "Espere alguns minutos antes de tentar de novo.", fora_do_ar: "Tente mais tarde. Se continuar, fale com quem administra o Sigma.",
  cap_automacao: "Este Sigma não aceita navegador automatizado no login. Quem administra o CAP pode criar uma chave de teste ou usar o modo “sinalizar”. Sem isso, a operação é manual, no Chrome comum.",
  cap_ambiente: "O CAP recusou este navegador. Quem administra o CAP vê o motivo no painel dele. Sem liberação, a operação é manual, no Chrome comum.",
  cap_falhou: "Tente entrar de novo na janela. Se repetir, mande este relatório para quem administra o Sigma.",
  cap_no_login: "Tente entrar de novo na janela e espere a verificação terminar.",
  senha: "Confira e digite de novo na janela do Sigma.", duas_etapas: "Digite o código na janela do Sigma.",
  bloqueio_no_login: "Quem administra o Sigma precisa ver qual regra bloqueou o envio.",
  outro_endereco: "Confira o endereço: ele levou para outro site.", sem_tela: "Confira se o endereço é o mesmo que você usa para entrar no Sigma.",
  sem_conexao: "Confira a internet e o endereço.", tempo: "Rode o comando de novo quando puder fazer o login.", fechada: "Rode o comando de novo e deixe a janela aberta.",
  desconhecido: "Mande este relatório para o suporte do DeltaTV.",
};
