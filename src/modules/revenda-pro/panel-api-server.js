/*
 * A API que entra nos painéis das revendas ("Painel por API"). O endereço e o token são DO DELTATV, valem para todas as revendas e ficam só no
 * .env: nunca vão para a tela, para o cadastro do painel nem para o relatório. A revenda digita apenas o endereço, o usuário e a senha do painel dela.
 *
 *   PANEL_API_URL      endereço completo da API (contrato em API_PAINEL_DELTATV.md). Sem ele, a opção não aparece para ninguém
 *   PANEL_API_TOKEN    token que o dono da API criou para o DeltaTV
 *   PANEL_API_PANELS   painéis que a API atende, com o nome que a revenda vê: Sigma,kOffice (padrão: Sigma)
 */
/** Nome do painel como vai no pedido: "Streaming Pró" → streaming-pro. */
export const panelSlug = (name) => String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

/** O endereço serve? Devolve { url } arrumado ou { problem }. */
function address(text) {
  const MARK = "rota-da-acao"; const holes = text.split("{rota}").length - 1;
  if (/[{}]/.test(text.replace("{rota}", "")) || holes > 1) return { problem: "use só {rota}, uma vez, ou nenhuma chave" };
  let u; try { u = new URL(text.replace("{rota}", MARK)); } catch { return { problem: "não é um endereço válido" }; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.hash || (holes && !u.pathname.includes(MARK))) return { problem: "não é um endereço válido" };
  if (u.protocol !== "https:" && process.env.ALLOW_PRIVATE_SOURCES !== "true") return { problem: "precisa começar com https://, para as senhas dos painéis irem protegidas" };
  return { url: u.href.replace(MARK, "{rota}") };
}

/** { url, token, panels: [{ id, label }], ready, problem }. Lido na hora: depende só do ambiente. */
export function apiServer() {
  const text = String(process.env.PANEL_API_URL || "").trim(); const token = String(process.env.PANEL_API_TOKEN || "").trim().replace(/^Bearer\s+/i, "");
  const panels = [...new Map(String(process.env.PANEL_API_PANELS || "Sigma").split(",").map((x) => x.trim().slice(0, 40)).filter(panelSlug).map((label) => [panelSlug(label), { id: panelSlug(label), label }])).values()];
  const { url = "", problem = "" } = text ? address(text) : {};
  const why = problem ? `PANEL_API_URL ${problem}` : text && !/^[\x21-\x7e]*$/.test(token) ? "PANEL_API_TOKEN tem espaço ou letra que não vale: copie e cole de novo" : text && !panels.length ? "PANEL_API_PANELS não tem nenhum nome" : "";
  return { url, token, panels, ready: !!url && !why, problem: why };
}
/** Nome do painel para a tela, mesmo se ele saiu de PANEL_API_PANELS. */
export const panelLabel = (id) => apiServer().panels.find((p) => p.id === id)?.label || String(id || "").split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || "Painel por API";

/** Uma linha no log ao iniciar o servidor: a configuração errada não pode ficar escondida. Sem o token. */
export function apiServerNotice() {
  const s = apiServer(); if (s.problem) return { ok: false, text: `desligado: ${s.problem}.` };
  return s.ready ? { ok: true, text: `ligado em ${new URL(s.url.replace("{rota}", "x")).host}, ${s.token ? "com" : "SEM"} token. Painéis: ${s.panels.map((p) => p.label).join(", ")}.` } : null;
}
