/*
 * O cliente pagou, mas a linha dele não existe mais no painel IPTV (foi apagada): cria outra no mesmo painel e põe nas TVs dele.
 *
 * Só cria quando o painel diz que o usuário não existe E o servidor IPTV também não o reconhece. Uma tentativa só: se o painel não
 * confirmar, a resposta leva a marca MAYBE_MADE, e "Tentar de novo" não cria outra vez.
 */
import { AppError } from "../../shared/errors.js";
import { audit } from "../../shared/audit.js";
import { capsOf, createOn, packagesOf } from "./panel-adapters.js";
import { panelOfDns } from "./iptv-panel.service.js";
import { lineExpiry, lineInfo, providerUrl } from "./panel-renew.service.js";
import { byLogin, bySigma } from "./panel-renew.util.js";
import { xuiPickPackage } from "./panel-xui.js";
import { replaceAccess } from "./tv-access.service.js";

export const MAYBE_MADE = /lista nova já/i;
const isoDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const period = (m) => (m === 1 ? "1 mês" : `${m} meses`);
const running = new Set();

/** Pacote da linha nova: o que o cliente tinha (quando o painel ainda sabe), o escolhido em Painéis, ou o único possível. */
async function pickPackage(cfg, months, was) {
  const caps = capsOf(cfg);
  if (!caps.create) return { error: "este tipo de painel não cria clientes pelo DeltaTV" };
  if (!caps.months.includes(months)) return { error: `este painel não cria clientes por ${period(months)}` };
  if (cfg.type === "xtream") return cfg.bouquets ? { packageName: "" } : { error: "faltam os IDs dos bouquets em Painéis → Editar painel" };
  const list = (await packagesOf(cfg)).packages;
  if (was?.package && list.some((p) => p.id === was.package)) return { packageName: was.package };
  const choose = "Escolha qual usar em Painéis → Editar painel";
  if (byLogin(cfg) || cfg.type === "activation") {
    if (cfg.newPackage) return list.some((p) => p.id === cfg.newPackage) ? { packageName: cfg.newPackage } : { error: `o pacote para lista nova não existe mais no painel. ${choose}` };
    return list.length === 1 ? { packageName: list[0].id } : { error: `não sei em qual pacote criar. ${choose}` };
  }
  const configured = cfg.packages?.[months] || "";
  if (configured) return list.some((p) => p.id === configured) ? { packageName: configured, screens: list.find((p) => p.id === configured).screens } : { error: `o pacote de ${period(months)} configurado não existe mais no painel. ${choose}` };
  const id = bySigma(cfg) ? (list.filter((p) => p.months === months).length === 1 ? list.find((p) => p.months === months).id : null) : xuiPickPackage(list, { months }) || (list.length === 1 && !list[0].months ? list[0].id : null);
  return id ? { packageName: id, screens: list.find((p) => p.id === id).screens } : { error: `não sei qual pacote de ${period(months)} usar. ${choose}` };
}

/** Dá para criar outra linha neste DNS? Só consulta. { ok, reason? } */
export async function canRecreate(partnerId, providerId, months) {
  try { const p = await panelOfDns(partnerId, providerId); const k = p ? await pickPackage(p.cfg, months) : { error: "o DNS dele não está em nenhum painel" }; return k.error ? { ok: false, reason: k.error } : { ok: true }; }
  catch (e) { return { ok: false, reason: e instanceof AppError ? e.message : "não consegui falar com o painel IPTV" }; }
}

/** Devolve { status: renewed|manual, reason?, username?, created?, panelUntil? }. */
export async function recreateLine(partnerId, providerId, { username, password, months, until = null, name, phone, was = null, allowed = true }) {
  const gone = `O usuário ${username} não existe mais no painel`;
  if (!allowed) return { status: "manual", gone: true, reason: `A lista nova já pode ter sido criada antes. Confira no painel: se não foi, crie o cliente e use “Trocar o acesso” na TV.` };
  const key = `${partnerId}|${providerId}|${username.toLowerCase()}`;
  if (running.has(key)) return { status: "manual", gone: true, reason: "A lista nova já está sendo criada. Confira em instantes." };
  running.add(key);
  try {
    const panel = await panelOfDns(partnerId, providerId); const { cfg } = panel;
    const base = await providerUrl(partnerId, providerId);
    // O servidor ainda conhece a linha: ela existe em algum lugar (outro painel ou outra conta). Criar daria duas.
    if (!was && await lineInfo(base, username, password)) return { status: "manual", reason: `O painel não achou o usuário ${username}, mas ele ainda existe no servidor. Confira se este DNS está no painel certo.` };
    const pick = await pickPackage(cfg, months, was);
    if (pick.error) return { status: "manual", gone: true, reason: `${gone}, e não criei outro: ${pick.error}.` };
    let made;
    try {
      made = await createOn(cfg, { name: String(name || "").trim().slice(0, 60) || `Cliente ${username}`, phone: String(phone || "").replace(/\D/g, ""), packageName: pick.packageName, months, connections: Math.max(1, Number(was?.connections) || Number(pick.screens) || 1), priceCents: null },
        { verify: (u, p) => lineExpiry(base, u, p), waits: process.env.NODE_ENV === "test" ? [0] : [0, 2_000] });
    } catch (e) {
      const why = e instanceof AppError ? e.message : "O painel não respondeu.";
      const unsure = !(e instanceof AppError) || e.code === "PANEL_CREATE_UNCONFIRMED";
      return { status: "manual", gone: true, reason: unsure ? `A lista nova já pode ter sido criada. ${why}` : `${gone}, e não consegui criar outro. ${why}` };
    }
    await audit({ actor: null, action: "panel_client.recreate", entityType: "iptv_panel", entityId: panel.id, metadata: { providerId, from: username, username: made.username, months, package: pick.packageName } }).catch(() => null);
    let tvs = 0;
    try { tvs = await replaceAccess(partnerId, providerId, username, made); } catch (e) { console.error("[panel-recreate] TV:", e.message); }
    if (!tvs) return { status: "manual", gone: true, created: made.username, reason: `A lista nova já foi criada no painel (usuário ${made.username}), mas não entrou na TV. Use “Trocar o acesso” na TV do cliente.` };
    return { status: "renewed", created: made.username, panelUntil: isoDay(made.until), warning: [made.warning, until && Date.parse(until) - Date.parse(isoDay(made.until)) > 86_400_000 && `No painel ela vence antes, em ${isoDay(made.until).split("-").reverse().join("/")}.`].filter(Boolean).join(" ") || null };
  } catch (e) {
    return { status: "manual", gone: true, reason: `${gone}, e não criei outro: ${e instanceof AppError ? e.message : "não consegui falar com o painel."}` };
  } finally { running.delete(key); }
}
