/* Vigia do WhatsApp e mensagens que chegam, com uma Evolution API simulada (mesmo comportamento da 2.3.x). */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";

const URL_DB = process.env.DATABASE_URL_TEST; const skip = !URL_DB;
if (URL_DB) process.env.DATABASE_URL = URL_DB;
const E = { state: "open", saved: "open", dead: false, reason: "Connection Closed", restart: "ok", version: "2.3.8", calls: [], sent: [], business: true };
const evo = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const p = req.url.split("?")[0]; const b = raw ? JSON.parse(raw) : {}; const op = p.split("/").slice(1, 3).join("/"); E.calls.push(op);
    if (p === "/") return send({ status: 200, version: E.version });
    if (op === "instance/connectionState") return E.state === "missing" ? send({}, 404) : send({ instance: { state: E.state } });
    if (op === "instance/fetchInstances") return send([{ ownerJid: "5598900000000@s.whatsapp.net", profileName: "Loja", connectionStatus: E.saved }]);
    if (op === "chat/whatsappNumbers") return send([{ exists: true }]); // cache de 7 dias: responde mesmo com a conexão morta
    if (op === "chat/fetchBusinessProfile") return E.dead ? send({ status: 500, error: "Internal Server Error", response: { message: ["Error updating profile name", `Error: ${E.reason}`] } }, 500) : send({ isBusiness: E.business });
    if (op === "instance/restart") { if (E.restart === "erro") return send({ error: true, message: "BadRequestException: not connected" }); E.dead = false; return send({ instance: { status: "open" } }); }
    if (op === "instance/connect") { E.state = "open"; return send({ count: 0 }); }
    if (op === "webhook/set") return send({});
    if (op === "message/sendText") { E.sent.push(b); return send({ key: { id: `BOT${E.sent.length}` } }); }
    send({}, 404);
  });
});
let db, sequelize, bot, evoClient, partnerId; const n = { bot: null };
const sql = async (t, r = {}) => (await sequelize.query(t, { replacements: r }))[0];
const count = (op) => E.calls.filter((c) => c === op).length;
before(async () => {
  if (skip) return;
  await new Promise((r) => evo.listen(0, "127.0.0.1", r));
  process.env.EVOLUTION_API_URL = `http://127.0.0.1:${evo.address().port}`; process.env.EVOLUTION_API_KEY = "k";
  db = await import("../../src/db/models/index.js"); sequelize = db.sequelize;
  bot = await import("../../src/modules/whatsapp/bot.service.js"); evoClient = await import("../../src/modules/whatsapp/evolution.client.js");
});
after(async () => { evo.close(); await sequelize?.close(); });
// Um número novo por teste: o vigia espera 10 min entre dois consertos do mesmo número.
beforeEach(async () => {
  if (skip) return;
  Object.assign(E, { state: "open", saved: "open", dead: false, reason: "Connection Closed", restart: "ok", calls: [], sent: [], business: true });
  const s = randomUUID().slice(0, 8);
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('Loja', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid') RETURNING id`, { s: `wa-${s}` });
  [n.bot] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, phone) VALUES (:p, :i, :k, 'connected', '5598900000000') RETURNING id, partner_id AS "partnerId", instance_name AS "instanceName", webhook_secret AS secret, status, phone`, { p: partnerId, i: `wa-${s}`, k: "ab".repeat(16) });
});
const status = async () => (await sql(`SELECT status FROM whatsapp_bots WHERE id = :id`, { id: n.bot.id }))[0].status;
const alerts = async () => (await sql(`SELECT title FROM panel_alerts WHERE partner_id = :p ORDER BY created_at`, { p: partnerId })).map((a) => a.title);
const msg = (text, { ago = 0, id = randomUUID(), from = "5598911112222", fromMe = false } = {}) => bot.handleWebhook(n.bot.id, n.bot.secret, { event: "messages.upsert",
  data: { key: { remoteJid: `${from}@s.whatsapp.net`, id, fromMe }, pushName: "Zé", message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000 - ago * 3600) } });
const settle = () => new Promise((r) => setTimeout(r, 60));

test("vigia: conexão morta é percebida mesmo com a resposta guardada, e reinicia uma vez", { skip }, async () => {
  E.dead = true; assert.equal(await bot.syncBot(n.bot, { checkSocket: true }), "connected"); assert.equal(count("instance/restart"), 1); assert.equal(E.dead, false);
  E.dead = true; await bot.syncBot(n.bot, { checkSocket: true }); assert.equal(count("instance/restart"), 1, "não reinicia sem parar");
});
test("vigia: número vivo não é reiniciado, com ou sem perfil comercial, nem por outro tipo de erro", { skip }, async () => {
  await bot.syncBot(n.bot, { checkSocket: true }); E.business = false; await bot.syncBot(n.bot, { checkSocket: true });
  E.dead = true; E.reason = "item-not-found"; await bot.syncBot(n.bot, { checkSocket: true }); assert.equal(count("instance/restart"), 0);
});
test("vigia: erro dentro de uma resposta 200 não passa por sucesso", { skip }, async () => {
  E.restart = "erro"; await assert.rejects(evoClient.restartInstance("x"), /not connected/);
});
test("Evolution desistiu de reconectar: usa a sessão salva, sem QR; aparelho removido no celular: avisa a revenda", { skip }, async () => {
  E.state = "close"; assert.equal(await bot.syncBot(n.bot), "connected"); assert.equal(count("instance/connect"), 1); assert.equal(await status(), "connected");
  E.state = "close"; E.saved = "close"; E.calls = []; assert.equal(await bot.syncBot(n.bot), "disconnected"); await settle(); assert.equal(count("instance/connect"), 0); assert.deepEqual(await alerts(), ["WhatsApp desconectado"]);
});
test("mensagem nova é respondida; repetida, não; e corrige o estado que ficou errado", { skip }, async () => {
  await sql(`UPDATE whatsapp_bots SET status = 'disconnected' WHERE id = :id`, { id: n.bot.id });
  await msg("oi", { id: "M1" }); assert.equal(E.sent.length, 1); assert.match(E.sent[0].text, /Escolha uma opção/); assert.equal(await status(), "connected");
  await msg("oi", { id: "M1" }); await msg("menu", { id: "M1" }); assert.equal(E.sent.length, 1);
});
test("mensagens presas que chegam horas depois: o bot não responde em massa e avisa uma vez", { skip }, async () => {
  for (let i = 0; i < 5; i += 1) await msg("1", { ago: 5, from: `55989111100${i}0` });
  assert.equal(E.sent.length, 0); assert.deepEqual(await alerts(), ["Mensagens antigas chegaram agora"]);
  await msg("oi", { ago: 0.5 }); assert.equal(E.sent.length, 1, "meia hora de atraso ainda responde");
  // Resposta antiga da revenda pelo celular não silencia o bot agora.
  await msg("ok", { ago: 20, fromMe: true, from: "5598933334444" }); await msg("oi", { from: "5598933334444" }); assert.equal(E.sent.length, 2);
  await msg("ok", { ago: 2, fromMe: true, from: "5598955556666" }); await msg("oi", { from: "5598955556666" }); assert.equal(E.sent.length, 2, "a recente ainda silencia");
});
test("versões que ficam surdas", () => {
  for (const v of ["2.3.7", "2.2.3", "2.3.0", "1.8.7"]) assert.equal(evoClient?.goesDeaf(v) ?? true, true, v);
  for (const v of ["2.3.8", "2.4.0-rc3", "3.0.0", null, ""]) assert.equal(evoClient?.goesDeaf(v) ?? false, false, String(v));
});
