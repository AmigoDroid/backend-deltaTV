// Recebimentos num lugar só (Revenda Pro): a conta dos clientes e a da rede, com Mercado Pago falso.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const mp = http.createServer((req, res) => {
  const ok = /APP_USR-bom/.test(req.headers.authorization || "");
  res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }); res.end(JSON.stringify(ok ? { nickname: "LOJA" } : {}));
});
await new Promise((r) => mp.listen(0, "127.0.0.1", r));
process.env.MP_API_BASE = `http://127.0.0.1:${mp.address().port}`;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret, decryptSecret } = await import("../../src/shared/crypto.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server; let base;

async function account(role) {
  const sfx = randomUUID().slice(0, 8);
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('Conta', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', :role, 'paid') RETURNING id`, { s: `rc-${sfx}`, role });
  await db.AdminUser.create({ name: "Dono", email: `rc-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  const raw = async (method, path, body, token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) }; };
  const login = await raw("POST", "/auth/login", { email: `rc-${sfx}@example.test`, password, audience: "partner" });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const call = (method, path, body) => raw(method, `/revenda-pro${path}`, body, login.body.accessToken);
  return { id, call, bot: async () => (await sql(`SELECT * FROM whatsapp_bots WHERE partner_id = :id`, { id }))[0], net: async () => (await sql(`SELECT * FROM revenda_pro_networks WHERE network_id = :id`, { id }))[0] };
}
const ACC = "/receiving/account";
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); mp.close(); await sequelize.close(); });

test("revenda comum configura o recebimento dos clientes e não vê nem muda rede", async () => {
  const a = await account("reseller");
  let r = await a.call("GET", ACC); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.ready, false); assert.equal(r.body.network, null);
  r = await a.call("PUT", ACC, { provider: "mercadopago" }); assert.equal(r.status, 422); assert.equal(await a.bot(), undefined);
  r = await a.call("PUT", ACC, { provider: "mercadopago", mpToken: "APP_USR-ruim" }); assert.equal(r.status, 422);
  r = await a.call("PUT", ACC, { provider: "mercadopago", mpToken: "APP_USR-bom-1" }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account, "LOJA"); assert.equal(r.body.ready, true); assert.doesNotMatch(JSON.stringify(r.body), /APP_USR/);
  assert.equal(decryptSecret((await a.bot()).mp_token_enc), "APP_USR-bom-1");
  assert.equal((await a.call("PUT", ACC, { provider: "mercadopago", shared: true })).status, 403);
  assert.equal((await a.call("PUT", ACC, { fromNetwork: true })).status, 403);
  assert.equal(await a.net(), undefined);
});

test("trocar a conta mantém preços, lembrete e a renovação ligada", async () => {
  const a = await account("reseller");
  await a.call("PUT", "/whatsapp/renew", { enabled: true, reminder: true, reminderDays: 3, prices: { 1: 3500 } });
  await a.call("PUT", ACC, { provider: "infinitepay", ipHandle: "$MinhaLoja", ipKey: "inchk_abc" });
  let s = (await a.bot()).settings.renew;
  assert.deepEqual([s.enabled, s.reminder, s.reminderDays, s.prices, s.provider, s.ipHandle], [true, true, 3, { 1: 3500 }, "infinitepay", "minhaloja"]);
  await a.call("PUT", "/whatsapp/renew", { enabled: true, prices: { 1: 4000 } }); // tela do WhatsApp não mexe na conta
  s = (await a.bot()).settings.renew; assert.equal(s.ipHandle, "minhaloja"); assert.ok((await a.bot()).ip_key_enc);
  await a.call("PUT", ACC, { provider: "infinitepay", ipHandle: "outraloja" }); // outra conta: a API Key antiga não serve
  assert.equal((await a.bot()).ip_key_enc, null);
});

test("master: a mesma conta para clientes e rede, ou separadas", async () => {
  const a = await account("master");
  await a.call("PUT", ACC, { provider: "mercadopago", mpToken: "APP_USR-bom-1", shared: true });
  let r = await a.call("GET", ACC); assert.equal(r.body.network.same, true); assert.equal(r.body.network.method, "mercadopago"); assert.equal(r.body.network.ready, true);
  // salvar só a dos clientes não muda a da rede
  await a.call("PUT", ACC, { provider: "infinitepay", ipHandle: "loja" });
  r = await a.call("GET", ACC); assert.equal(r.body.network.same, false); assert.equal(decryptSecret((await a.net()).mp_token_enc), "APP_USR-bom-1");
  // e a da rede não muda a dos clientes
  r = await a.call("PUT", "/receiving", { method: "pix_key", contact: "zap", pixKeyType: "email", pixKey: "eu@example.test", pixName: "Eu", pixCity: "Fortaleza" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal((await a.bot()).settings.renew.ipHandle, "loja");
  // juntar mantém o contato e a chave Pix guardada
  await a.call("PUT", ACC, { provider: "infinitepay", ipHandle: "loja", shared: true });
  const n = await a.net(); assert.deepEqual([n.payment_method, n.ip_handle, n.contact, n.pix_key], ["infinitepay", "loja", "zap", "eu@example.test"]);
});

test("master que já recebia só da rede usa a mesma conta com os clientes", async () => {
  const a = await account("master");
  assert.equal((await a.call("PUT", ACC, { fromNetwork: true })).body.error?.code ?? "NO_NETWORK_ACCOUNT", "NO_NETWORK_ACCOUNT");
  await sql(`INSERT INTO revenda_pro_networks (network_id, payment_method, mp_token_enc) VALUES (:id, 'mercadopago', :t)`, { id: a.id, t: encryptSecret("APP_USR-bom-9") });
  let r = await a.call("GET", ACC); assert.equal(r.body.ready, false); assert.equal(r.body.network.ready, true); // nada muda sem salvar
  r = await a.call("PUT", ACC, { fromNetwork: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.network.same, true);
});

test("desconectar: não cai em outra conta guardada, e a rede só sai se for a mesma", async () => {
  const a = await account("master");
  await a.call("PUT", ACC, { provider: "mercadopago", mpToken: "APP_USR-bom-1", shared: true });
  await a.call("PUT", ACC, { provider: "infinitepay", ipHandle: "loja" });
  let r = await a.call("DELETE", ACC); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ready, false); assert.equal(r.body.network.ready, true); // a rede estava no Mercado Pago
  await a.call("PUT", ACC, { fromNetwork: true });
  r = await a.call("DELETE", ACC); assert.equal(r.body.ready, false); assert.equal(r.body.network.ready, false); assert.equal((await a.net()).mp_token_enc, null);
});

test("conta própria (\"Minha conta\"): usa o recebimento da rede, DeltaTV ou Admin, sem pedir conta de rede", async () => {
  const boss = await db.AdminUser.create({ name: "Rede X", email: `rc-${randomUUID().slice(0, 8)}@example.test`, passwordHash: await hashPassword(password), role: "admin" });
  const nets = [["00000000-0000-0000-0000-000000000000", null, "DeltaTV", "APP_USR-bom-delta"], [boss.id, boss.id, "Rede X", "APP_USR-bom-x"]];
  for (const [networkId, owner, name, token] of nets) {
    await sql(`INSERT INTO revenda_pro_networks(network_id, payment_method, mp_token_enc) VALUES(:networkId, 'mercadopago', :enc) ON CONFLICT (network_id) DO UPDATE SET payment_method='mercadopago', mp_token_enc=:enc`, { networkId, enc: encryptSecret(token) });
    const a = await account("master"); await sql(`UPDATE partners SET revenda_house=true, owner_admin_id=:owner WHERE id=:id`, { id: a.id, owner });
    let r = await a.call("GET", ACC); assert.deepEqual([r.status, r.body.ready, r.body.network], [200, false, { house: true, name, method: "mercadopago", ready: true, same: false, copyable: true }], JSON.stringify(r.body));
    assert.equal((await a.call("PUT", ACC, { provider: "mercadopago", mpToken: "APP_USR-bom-9", shared: true })).status, 422);
    r = await a.call("PUT", ACC, { fromNetwork: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.ready, r.body.network.same], [true, true]); assert.doesNotMatch(JSON.stringify(r.body), /APP_USR/);
    assert.equal(decryptSecret((await a.bot()).mp_token_enc), token); // cada rede com a conta dela
    r = await a.call("DELETE", ACC); assert.equal(r.body.ready, false); assert.equal((await sql(`SELECT payment_method FROM revenda_pro_networks WHERE network_id=:networkId`, { networkId }))[0].payment_method, "mercadopago"); // desconectar aqui não mexe na rede
  }
  await sql(`DELETE FROM revenda_pro_networks WHERE network_id=:id`, { id: nets[0][0] });
});
