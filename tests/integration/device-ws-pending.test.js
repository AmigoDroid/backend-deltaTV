// Muitas TVs entrando ao mesmo tempo (servidor reiniciou, internet voltou): ninguém é derrubado e a fila não perde vagas.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import WebSocket from "ws";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.DEVICE_WS_MAX_PENDING = "400"; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const { createApp } = await import("../../src/app.js");
const { attachRealtime } = await import("../../src/realtime/socket.js");
const { currentDeviceChannelStats } = await import("../../src/realtime/device-channel.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const db = await import("../../src/db/models/index.js");
const { signJwt } = await import("../../src/shared/crypto.js");
const hex = randomUUID().replace(/-/g, "").toUpperCase(); const macOf = (i) => `AA:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}:${[i >> 8, i & 255].map((x) => x.toString(16).padStart(2, "0")).join(":")}`.toUpperCase();
let server; let stop; let url;
before(async () => {
  await sequelize.query(`INSERT INTO devices (id, device_key, mac, platform, created_at, updated_at) SELECT gen_random_uuid(), 'android:' || m, m, 'android', now(), now() FROM unnest(ARRAY[:macs]) m`, { replacements: { macs: Array.from({ length: 400 }, (_, i) => macOf(i)) } });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); stop = attachRealtime(server); url = `ws://127.0.0.1:${server.address().port}/ws/device`;
});
after(async () => { stop?.(); server?.close(); await sequelize.close(); });
/** Abre uma conexão. `mac` nulo: conecta e não se identifica. Devolve { on: "ready"|"open"|"503"|código de fechamento, ws }. */
const tv = (mac, { quit = false } = {}) => new Promise((done) => { const ws = new WebSocket(url);
  ws.on("open", () => { if (!mac) return done({ on: "open", ws }); ws.send(JSON.stringify({ type: "auth", mode: "device", token: "x", mac, build: "70" })); if (quit) { ws.terminate(); done({ on: "quit", ws }); } return undefined; });
  ws.on("message", (m) => { if (JSON.parse(m).type === "ready") done({ on: "ready", ws }); }); ws.on("error", (e) => done({ on: /503/.test(e.message) ? "503" : e.message, ws })); ws.on("close", (c) => done({ on: c, ws })); });
const close = async (list) => { list.forEach((x) => x.ws.terminate()); await new Promise((r) => setTimeout(r, 200)); };

test("400 TVs no mesmo instante: todas entram de primeira", async () => {
  const all = await Promise.all(Array.from({ length: 400 }, (_, i) => tv(macOf(i)))); assert.equal(all.filter((x) => x.on === "ready").length, 400, JSON.stringify([...new Set(all.map((x) => x.on))])); assert.equal(currentDeviceChannelStats().websocket, 400);
  await close(all); assert.equal(currentDeviceChannelStats().websocket, 0);
});
test("acima do limite recebe 503, e a vaga volta quando as paradas saem", async () => {
  const idle = []; for (let i = 0; i < 4; i += 1) idle.push(...await Promise.all(Array.from({ length: 100 }, () => tv(null)))); assert.ok(idle.every((x) => x.on === "open"));
  assert.equal((await tv(macOf(1))).on, "503"); await close(idle); const ok = await tv(macOf(1)); assert.equal(ok.on, "ready"); await close([ok]);
});
test("TV recusada ou que desiste na fila não prende a vaga de ninguém", async () => {
  const bad = await Promise.all(Array.from({ length: 150 }, () => tv("FF:FF:FF:FF:FF:FF"))); assert.ok(bad.every((x) => x.on === 1008), JSON.stringify(bad[0].on));
  await Promise.all(Array.from({ length: 150 }, (_, i) => tv(macOf(i), { quit: true }))); await new Promise((r) => setTimeout(r, 300));
  const ok = await Promise.all(Array.from({ length: 50 }, (_, i) => tv(macOf(i)))); assert.ok(ok.every((x) => x.on === "ready"), JSON.stringify([...new Set(ok.map((x) => x.on))])); await close(ok); assert.equal(currentDeviceChannelStats().websocket, 0);
});

test("TV que entra pela sessão da lista: reconhece as válidas e recusa a revogada, no mesmo grupo", async () => {
  const origin = http.createServer((q, r) => { const u = new URL(q.url, "http://x"); r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ user_info: { auth: 1, status: "Active", username: u.searchParams.get("username"), password: "p", exp_date: String(Math.floor(Date.now() / 1000) + 9e5) }, server_info: {} })); }); await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const [[{ id: partnerId }]] = await sequelize.query(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan) VALUES ('WS', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid') RETURNING id`, { replacements: { s: `ws-${hex.slice(0, 8).toLowerCase()}` } });
  const p = await db.PartnerProvider.create({ partnerId, name: "DNS", baseUrl: `http://127.0.0.1:${origin.address().port}`, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" }); const code = `W${hex.slice(0, 7)}`;
  await sequelize.query(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:partnerId, :v, :code, 'active')`, { replacements: { partnerId, v: p.id, code } });
  const http1 = url.replace("ws:", "http:").replace("/ws/device", "/api/v1/client/activate/partner"); const sessions = [];
  for (let i = 0; i < 6; i += 1) { const r = await fetch(http1, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, username: `u${i}`, password: "p", mac: macOf(300 + i).replace(/^AA/, "AC"), installationId: randomUUID(), platform: "android" }) }); assert.equal(r.status, 201, await r.clone().text()); }
  const [rows] = await sequelize.query(`SELECT s.id AS sid, a.id AS aid FROM device_sessions s JOIN activations a ON a.id = s.activation_id WHERE a.partner_id = :partnerId ORDER BY s.id`, { replacements: { partnerId } }); assert.equal(rows.length, 6); sessions.push(...rows);
  await sequelize.query(`UPDATE device_sessions SET revoked_at = now() WHERE id = :id`, { replacements: { id: sessions[0].sid } });
  const enter = (claims) => new Promise((done) => { const ws = new WebSocket(url); ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: signJwt({ typ: "telemetry", ...claims }, 600), build: "70" }))); ws.on("message", (m) => { if (JSON.parse(m).type === "ready") done({ on: "ready", ws }); }); ws.on("close", (c) => done({ on: c, ws })); });
  const all = await Promise.all([...sessions.map((x) => enter({ sid: x.sid, aid: x.aid })), enter({ sid: sessions[1].sid, aid: sessions[2].aid }), enter({ sid: randomUUID(), aid: sessions[1].aid })]);
  assert.deepEqual(all.map((x) => x.on), [1008, "ready", "ready", "ready", "ready", "ready", 1008, 1008]); await close(all); origin.close(); // revogada, sessão de outra lista e sessão que não existe
});
