// Fotos dos clientes pelo WhatsApp da revenda: só beta, só ligado, só clientes da própria conta. Nada é gravado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
// Evolution de mentira: guarda o que foi perguntado e devolve uma foto por número.
const asked = [];
const evo = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => { raw += c; }); req.on("end", () => {
  const n = raw && JSON.parse(raw).number?.split("@")[0]; const send = (x) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(x)); };
  if (req.url.startsWith("/chat/fetchProfilePictureUrl/")) { asked.push([req.url.split("/").pop(), n]); return send({ wuid: `${n}@s.whatsapp.net`, profilePictureUrl: n.endsWith("2") ? null : n.endsWith("3") ? "https://outro-site.example/x.jpg" : `https://pps.whatsapp.net/${n}.jpg` }); }
  if (req.url.startsWith("/instance/connectionState/")) return send({ instance: { state: "open" } });
  send({});
}); });
await new Promise((r) => evo.listen(0, "127.0.0.1", r));
process.env.EVOLUTION_API_URL = `http://127.0.0.1:${evo.address().port}`; process.env.EVOLUTION_API_KEY = "teste";
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { setBeta } = await import("../../src/modules/features/features.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server, base, one, two; const actor = { type: "system", id: null, name: "teste" };
async function reseller() {
  const slug = `wf-${randomUUID().slice(0, 8)}`;
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) SELECT :slug, :slug, now() - interval '9 days', now() + interval '30 days', 'reseller', 'master', 'paid' RETURNING id`, { slug });
  const email = `${slug}@example.test`; await db.AdminUser.create({ name: "Dono", email, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  const { accessToken } = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  const call = async (method, p, body) => { const r = await fetch(`${base}/api/v1/revenda-pro${p}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  let k = 0; const client = async (phone) => (await sql(`INSERT INTO reseller_clients (partner_id, mac, name, phone) VALUES (:id, :mac, 'Cliente', :phone) RETURNING id`, { id, phone, mac: `${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase().match(/../g).join(":")}:0${k++ % 10}` }))[0].id;
  return { id, call, client };
}
const photos = (r, ids) => r.call("POST", "/whatsapp/photos", { clientIds: ids });
const all = async (r, ids) => { for (let i = 0; i < 80; i++) { const x = (await photos(r, ids)).body; if (!x.pending) return x; await new Promise((ok) => setTimeout(ok, 300)); } throw new Error("a fila não andou"); };
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); one = await reseller(); two = await reseller(); });
after(async () => { await sql(`DELETE FROM platform_settings WHERE key='revenda_beta'`); server?.close(); evo.close(); await sequelize.close(); });

test("fotos: beta, liga e desliga, só da própria conta e sem gravar nada", async () => {
  const [a, b, c, none] = [await one.client("85999990001"), await one.client("(85) 99999-0002"), await one.client("5585999990003"), await one.client(null)];
  const other = await two.client("85999990009");
  assert.equal((await photos(one, [a])).status, 403); // não é beta
  await setBeta(one.id, true, actor); await setBeta(two.id, true, actor);
  assert.deepEqual((await photos(one, [a])).body, { enabled: false, connected: false, photos: {}, pending: 0 });
  assert.equal((await one.call("GET", "/whatsapp")).body.defaults.photos, false); // nasce desligado
  assert.equal((await one.call("PUT", "/whatsapp/settings", { photos: true })).status, 200);
  await sql(`UPDATE whatsapp_bots SET status='disconnected' WHERE partner_id=:id`, { id: one.id });
  assert.deepEqual((await photos(one, [a])).body, { enabled: true, connected: false, photos: {}, pending: 0 }); assert.equal(asked.length, 0);
  await sql(`UPDATE whatsapp_bots SET status='connected' WHERE partner_id=:id`, { id: one.id });

  const got = await all(one, [a, b, c, none, other]);
  assert.deepEqual(got.photos, { [a]: "https://pps.whatsapp.net/558599990001.jpg", [b]: null, [c]: null }); // sem foto; link de fora do WhatsApp; sem telefone e cliente de outra revenda nem aparecem
  assert.deepEqual(asked.map((x) => x[1]).sort(), ["558599990001", "558599990002", "558599990003", "5585999990002", "5585999990003"]);
  assert.deepEqual((await one.call("GET", "/whatsapp")).body.bot.photoStats, { found: 1, none: 2, failed: 0, waiting: 0, paused: false, dayLimit: false });
  await photos(one, [a, b, c]); assert.equal(asked.length, 5); // já sabe: não pergunta de novo
  assert.equal((await photos(two, [a])).body.enabled, false); // a outra revenda não ligou

  await one.call("PUT", "/whatsapp/settings", { photos: false });
  assert.deepEqual((await photos(one, [a])).body.photos, {});
  const saved = await sql(`SELECT settings::text AS s FROM whatsapp_bots WHERE partner_id=:id`, { id: one.id }); assert.ok(!saved[0].s.includes("whatsapp.net"));
  assert.equal((await one.call("PUT", "/whatsapp/settings", { welcome: "Oi" })).status, 200);
  for (const bad of [{}, { clientIds: [] }, { clientIds: ["x"] }, { clientIds: [a], extra: 1 }, { clientIds: Array(51).fill(a) }]) assert.ok([400, 422].includes((await one.call("POST", "/whatsapp/photos", bad)).status));
});
