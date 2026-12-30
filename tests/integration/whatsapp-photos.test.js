// Fotos dos clientes pelo WhatsApp da revenda: só beta, só clientes da própria conta; guarda o link e percebe quando a foto muda.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.WHATSAPP_PHOTOS_FAST = "true";
// Evolution de mentira: guarda o que foi perguntado e devolve uma foto por número.
const asked = []; let down = false;
const evo = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => { raw += c; }); req.on("end", () => {
  const n = raw && JSON.parse(raw).number?.split("@")[0]; if (down) { res.statusCode = 500; return res.end("{}"); } const send = (x) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(x)); };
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

const bot = async (r, status = "connected") => { await r.call("PUT", "/whatsapp/settings", { welcome: "Oi" }); await sql(`UPDATE whatsapp_bots SET status=:status WHERE partner_id=:id`, { id: r.id, status }); return (await sql(`SELECT * FROM whatsapp_bots WHERE partner_id=:id`, { id: r.id }))[0]; };
const saved = (b) => sql(`SELECT phone, url, misses, failed, next_check_at <= now() AS due FROM whatsapp_photos WHERE bot_id=:id ORDER BY phone`, { id: b.id });
const tell = (b, data, event = "contacts.update", secret = b.webhook_secret) => fetch(`${base}/api/v1/whatsapp/webhook/${b.id}/${secret}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event, data }) }).then(() => new Promise((ok) => setTimeout(ok, 400)));
const url = (n) => `https://pps.whatsapp.net/${n}.jpg`;

test("fotos: beta, ligadas por padrão, guarda o link e só da própria conta", async () => {
  const [a, b, c, none] = [await one.client("85999990001"), await one.client("(85) 99999-0002"), await one.client("5585999990003"), await one.client(null)];
  const other = await two.client("85999990009");
  assert.equal((await photos(one, [a])).status, 403); // não é beta
  await setBeta(one.id, true, actor); await setBeta(two.id, true, actor);
  assert.equal((await one.call("GET", "/whatsapp")).body.defaults.photos, true);
  const wa = await bot(one, "disconnected");
  assert.deepEqual((await photos(one, [a])).body, { enabled: true, connected: false, photos: {}, pending: 0 }); assert.equal(asked.length, 0);
  await bot(one);
  const got = await all(one, [a, b, c, none, other]);
  assert.deepEqual(got.photos, { [a]: url("558599990001"), [b]: null, [c]: null }); // sem foto; link de fora do WhatsApp; sem telefone e cliente de outra revenda nem aparecem
  assert.equal(asked.length, 5); await photos(one, [a, b, c]); assert.equal(asked.length, 5); // já sabe: não pergunta de novo
  assert.deepEqual((await saved(wa)).map((r) => [r.phone, r.url, r.misses]), [["558599990001", url("558599990001"), 0], ["558599990002", null, 1], ["558599990003", null, 1]]);
  assert.deepEqual((await one.call("GET", "/whatsapp")).body.bot.photoStats, { found: 1, none: 2, failed: 0, waiting: 0, paused: false, dayLimit: false, nextRefreshAt: null });
  assert.equal((await sql(`SELECT photos_used AS n FROM whatsapp_bots WHERE id=:id`, { id: wa.id }))[0].n, 5); // o limite do dia sobrevive a reinício
  await bot(one, "disconnected"); assert.equal((await photos(one, [a])).body.photos[a], url("558599990001")); await bot(one); // robô fora do ar: mostra o que está guardado
  for (const bad of [{}, { clientIds: [] }, { clientIds: ["x"] }, { clientIds: [a], extra: 1 }, { clientIds: Array(51).fill(a) }]) assert.ok([400, 422].includes((await one.call("POST", "/whatsapp/photos", bad)).status));
});

test("fotos: o aviso do WhatsApp troca o link; quem não é cliente não é guardado", async () => {
  const a = await one.client("85999990011"); const wa = await bot(one); const row = async (p) => (await saved(wa)).find((r) => r.phone === p);
  const before = asked.length;
  await tell(wa, [{ remoteJid: "5585999990011@s.whatsapp.net", profilePicUrl: url("nova") }, { remoteJid: "558588887777@s.whatsapp.net", profilePicUrl: url("estranho") }, { remoteJid: "1-2@g.us", profilePicUrl: url("grupo") }]);
  assert.equal((await photos(one, [a])).body.photos[a], url("nova")); assert.equal(asked.length, before); // chegou pronto, sem consultar
  assert.equal(await row("558588887777"), undefined);
  await tell(wa, { remoteJid: "558599990011@s.whatsapp.net", profilePicUrl: url("outra") }, "contacts.upsert"); assert.equal((await row("558599990011")).url, url("outra"));
  await tell(wa, [{ remoteJid: "558599990011@s.whatsapp.net", profilePicUrl: "https://mal.example/x.jpg" }]); await tell(wa, [{ remoteJid: "558599990011@s.whatsapp.net", profilePicUrl: url("falsa") }], "contacts.update", "x".repeat(wa.webhook_secret.length));
  assert.equal((await row("558599990011")).url, url("outra")); // link de fora ou segredo errado
  const empty = async () => { await sql(`UPDATE whatsapp_photos SET checked_at = now() - interval '1 hour' WHERE bot_id=:id`, { id: wa.id }); await tell(wa, [{ remoteJid: "558599990011@s.whatsapp.net", profilePicUrl: null }]); return (await row("558599990011")).url; };
  assert.equal(await empty(), url("outra")); assert.equal(await empty(), null); // só apaga no segundo aviso vazio seguido
  await photos(one, [a]); await new Promise((ok) => setTimeout(ok, 500)); assert.equal(asked.length, before); // e não consulta
  await sql(`INSERT INTO whatsapp_chats (bot_id, jid, phone) VALUES (:id, '777@lid', '5585999990011')`, { id: wa.id });
  await tell(wa, [{ remoteJid: "777@lid", profilePicUrl: url("lid") }, { remoteJid: "888@lid", profilePicUrl: url("ninguem") }]); assert.equal((await row("558599990011")).url, url("lid"));
});

test("fotos: busca adiantada, consulta uma vez só, falha tenta de novo e desligar", async () => {
  const { preloadPhotos } = await import("../../src/modules/whatsapp/photos.service.js");
  const p = await two.client("11988880001"), gone = await two.client("11988880004"); const wa = await bot(two);
  await preloadPhotos(); for (let i = 0; i < 100 && (await saved(wa)).length < 3; i++) await new Promise((ok) => setTimeout(ok, 300));
  assert.deepEqual((await saved(wa)).map((r) => r.phone), ["551188880001", "551188880004", "558599990009"]);
  assert.equal((await photos(two, [p])).body.photos[p], url("5511988880001")); // pronta na primeira abertura; São Paulo começa com o 9
  await sql(`DELETE FROM reseller_clients WHERE id=:gone`, { gone }); await preloadPhotos(); assert.equal((await saved(wa)).length, 2);
  // Vencido vira iniciais e não é consultado de novo; quando o cliente escreve, volta.
  await sql(`UPDATE whatsapp_photos SET expires_at = now() - interval '1 minute', checked_at = now() - interval '40 days' WHERE bot_id=:id`, { id: wa.id }); const n = asked.length;
  assert.deepEqual((await photos(two, [p])).body, { enabled: true, connected: true, photos: { [p]: null }, pending: 0 }); await preloadPhotos(); await new Promise((ok) => setTimeout(ok, 1500)); assert.equal(asked.length, n);
  await tell(wa, { remoteJid: "5511988880001@s.whatsapp.net", profilePicUrl: url("voltou") }, "contacts.upsert"); assert.equal((await photos(two, [p])).body.photos[p], url("voltou"));
  // Consulta que falhou não conta como feita.
  down = true; const f = await two.client("11988880007"); await photos(two, [f]); for (let i = 0; i < 40 && !(await saved(wa)).some((r) => r.failed); i++) await new Promise((ok) => setTimeout(ok, 200)); down = false;
  await sql(`UPDATE whatsapp_photos SET next_check_at = now() WHERE failed`); await photos(two, [f]); for (let i = 0; i < 40 && (await saved(wa)).some((r) => r.failed); i++) await new Promise((ok) => setTimeout(ok, 200));
  assert.equal((await photos(two, [f])).body.photos[f], url("5511988880007"));
  // Atualizar fotos: não consulta na hora, passa pela fila e só uma vez por semana.
  const n2 = asked.length; assert.equal((await two.call("POST", "/whatsapp/photos/refresh")).status, 200); assert.equal(asked.length, n2);
  const st = (await two.call("GET", "/whatsapp")).body.bot.photoStats; assert.equal(st.waiting, 3); assert.ok(st.nextRefreshAt);
  assert.equal((await two.call("POST", "/whatsapp/photos/refresh")).status, 429);
  await preloadPhotos(); for (let i = 0; i < 60 && (await saved(wa)).some((r) => r.due); i++) await new Promise((ok) => setTimeout(ok, 200));
  assert.ok(asked.length >= n2 + 3); const n3 = asked.length; await preloadPhotos(); await new Promise((ok) => setTimeout(ok, 500)); assert.equal(asked.length, n3);
  await sql(`UPDATE whatsapp_bots SET photos_used = 100 WHERE id=:id`, { id: wa.id }); const late = await two.client("11988880008"); await photos(two, [late]); await new Promise((ok) => setTimeout(ok, 400)); assert.equal(asked.length, n3); // limite do dia
  await two.call("PUT", "/whatsapp/settings", { photos: false }); assert.equal((await two.call("POST", "/whatsapp/photos/refresh")).status, 409);
  assert.equal((await saved(wa)).length, 0); assert.equal((await photos(two, [p])).body.enabled, false);
  await tell(wa, [{ remoteJid: "551188880001@s.whatsapp.net", profilePicUrl: url("x") }]); await preloadPhotos(); assert.equal((await saved(wa)).length, 0);
});
