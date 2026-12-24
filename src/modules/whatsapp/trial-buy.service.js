/*
 * Quem está em teste pode pagar e continuar com o MESMO usuário (WhatsApp e TV).
 *
 * O teste pedido no WhatsApp só guarda telefone e usuário. Quando esse usuário entra numa TV, a ficha "Teste" nasce sozinha, com
 * o telefone: a partir daí valem a opção 5 do bot e a oferta na TV. Ficha que já existe para aquela TV é da revenda: não é trocada.
 */
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";
import { decryptSecret } from "../../shared/crypto.js";
import * as clientSvc from "../clients/client.service.js";
import { canConvert } from "../revenda-pro/panel-renew.service.js";
import { canRecreate } from "../revenda-pro/panel-recreate.service.js";

const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const TRIAL = `SELECT t.id, t.phone, t.username, t.client_name AS name, t.provider_id AS "providerId", t.created_at AS "createdAt",
    t.created_at + (COALESCE(g.hours, 4) * interval '1 hour') AS "endsAt" FROM trial_generations t LEFT JOIN trial_generators g ON g.id = t.generator_id
  WHERE t.partner_id = :partnerId AND t.source = 'whatsapp' AND t.status = 'ok' AND t.username IS NOT NULL AND t.phone IS NOT NULL AND t.created_at > now() - interval '30 days'`;

/** Ficha de teste desta TV; devolve o id da ficha (a nova ou a que já existia). */
async function cardFor(partnerId, t, mac) {
  const find = async () => (await q(`SELECT id, phone FROM reseller_clients WHERE partner_id = :partnerId AND upper(trim(mac)) = :mac`, { partnerId, mac }))[0];
  let c = await find();
  if (!c) {
    const input = { mac, name: t.name || `Teste ${mac}`, phone: t.phone, dueDate: new Date(t.endsAt).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }) };
    try { await clientSvc.createClient({ partnerId, actor: null, input }); }
    catch (e) { if (e.code !== "CLIENT_EXISTS") await clientSvc.createClient({ partnerId, actor: null, input: { ...input, phone: null } }).catch(() => {}); }
    c = await find();
    if (c) await clientSvc.markTrial({ partnerId, mac, endsAt: t.endsAt });
  } else if (!c.phone) await clientSvc.updateClient({ partnerId, id: c.id, actor: null, input: { phone: t.phone } }).catch(() => {});
  await sequelize.query(`UPDATE trial_generations SET mac = :mac WHERE id = :id AND mac IS NULL`, { replacements: { id: t.id, mac } });
  return c?.id || null;
}

/** Uma TV acabou de entrar com este usuário: se ele veio de um teste do WhatsApp, cria a ficha. */
export async function onTvActivated({ partnerId, mac, username }) {
  const [t] = await q(`${TRIAL} AND lower(t.username) = lower(:username) ORDER BY t.created_at DESC LIMIT 1`, { partnerId, username });
  return t ? cardFor(partnerId, t, String(mac).trim().toUpperCase()) : null;
}

/**
 * Teste mais recente deste telefone: { clientId } quando já está numa TV; { waiting: true } quando o cliente ainda não entrou no
 * app e o teste vale; null quando não há teste (ou acabou sem ser usado).
 */
export async function trialOfPhone(partnerId, phone) {
  const [t] = await q(`${TRIAL} AND t.phone = :phone ORDER BY t.created_at DESC LIMIT 1`, { partnerId, phone });
  if (!t) return null;
  const tvs = await q(`SELECT upper(trim(mac)) AS mac, credentials_enc AS enc FROM activations WHERE partner_id = :partnerId AND status <> 'revoked' AND credentials_enc IS NOT NULL
      AND activated_at > CAST(:since AS timestamptz) - interval '10 minutes' ORDER BY activated_at DESC LIMIT 2000`, { partnerId, since: t.createdAt });
  for (const a of tvs) {
    let user = ""; try { user = JSON.parse(decryptSecret(a.enc)).username; } catch { /* acesso ilegível */ }
    if (String(user).toLowerCase() === t.username.toLowerCase()) { const clientId = await cardFor(partnerId, t, a.mac); return clientId ? { clientId } : null; }
  }
  return new Date(t.endsAt) > new Date() ? { waiting: true } : null;
}

/** Dá para cobrar? Só quando o DeltaTV consegue oficializar o usuário do teste sem ajuda. Consulta o painel, não muda nada. */
export async function trialReady(partnerId, mac, months) {
  const [a] = await q(`SELECT provider_id AS "providerId", credentials_enc AS enc FROM activations WHERE partner_id = :partnerId AND upper(trim(mac)) = upper(trim(:mac))
      AND status <> 'revoked' AND credentials_enc IS NOT NULL ORDER BY activated_at DESC LIMIT 1`, { partnerId, mac });
  let username = ""; try { username = JSON.parse(decryptSecret(a.enc)).username; } catch { /* sem acesso salvo */ }
  if (!username) return { ok: false, reason: "a TV dele não tem usuário e senha salvos" };
  const r = await canConvert(partnerId, a.providerId, { username, months });
  // O painel já apagou o teste: dá para cobrar se conseguimos criar a lista oficial.
  if (!r.ok && r.gone) { const again = await canRecreate(partnerId, a.providerId, months); return again.ok ? { username, ok: true } : { username, ok: false, reason: `${r.reason.replace(/\.$/, "")}; ${again.reason}` }; }
  return { username, ...r };
}
