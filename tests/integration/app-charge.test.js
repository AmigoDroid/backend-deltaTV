// "Cobrar na TV" (Revenda Pro): a revenda gera a cobrança pelo painel e a TV recebe o QR.
// Mercado Pago e InfinitePay falsos, com a regra real de validade (o Mercado Pago recusa Pix com menos de 30 minutos).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
process.env.RATE_LIMIT_DISABLED = "true";

let paidRef = null; let mpFail = null; let lastMp = null; let lastIp = null; let seq = 1000;
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const provider = http.createServer((req, res) => {
  let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === "/links") { lastIp = body; return json(res, 200, { url: "https://checkout.example.test/abc", slug: "abc" }); }
    if (req.method === "GET") return json(res, 200, { id: Number(req.url.split("/").pop()), status: paidRef ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paidRef });
    lastMp = body;
    if (mpFail) return json(res, 401, { message: mpFail });
    // Relógio e rede: chega sempre um pouco depois de a data ter sido calculada.
    if (new Date(body.date_of_expiration).getTime() - Date.now() < 30 * 60_000) return json(res, 400, { message: "Invalid date_of_expiration" });
    return json(res, 201, { id: ++seq, date_of_expiration: body.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "00020126PIXTESTE" } } });
  });
});
await new Promise((r) => provider.listen(0, "127.0.0.1", r));
process.env.MP_API_BASE = process.env.INFINITEPAY_API_BASE = `http://127.0.0.1:${provider.address().port}`;

const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret } = await import("../../src/shared/crypto.js");
const { attachRealtime } = await import("../../src/realtime/socket.js");
const { issueSession } = await import("../../src/modules/access/access.service.js");
const { signJwt } = await import("../../src/shared/crypto.js");
const { WebSocket } = await import("ws");
const { offerFor } = await import("../../src/modules/whatsapp/app-renew.service.js");
const sql = async (text, replacements = {}) => (await sequelize.query(text, { replacements }))[0];

const sfx = randomUUID().slice(0, 8); const password = "Only-for-local-tests-2026!";
let server, stopRealtime, base, token, partnerId, n = 0;
const mac = () => { n += 1; return `AA:${sfx.slice(0, 2)}:${sfx.slice(2, 4)}:${sfx.slice(4, 6)}:${sfx.slice(6, 8)}:${n.toString(16).padStart(2, "0")}`.toUpperCase(); };
const call = async (path, method = "GET", body) => {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const day = (d) => new Date(Date.now() + d * 86400e3).toISOString().slice(0, 10);
async function client({ price = 3500, due = day(10), activation = "active", group = null } = {}) {
  const m = mac(); const deviceId = randomUUID(); let activationId = null;
  await sql(`INSERT INTO devices (id, mac, created_at, updated_at) VALUES (:deviceId, :m, now(), now())`, { deviceId, m });
  if (activation) [{ id: activationId }] = await sql(`INSERT INTO activations (device_id, mac, partner_id, status) VALUES (:deviceId, :m, :partnerId, :activation) RETURNING id`, { deviceId, m, partnerId, activation });
  const [{ id }] = await sql(`INSERT INTO reseller_clients (partner_id, mac, device_id, name, price_cents, due_date, group_id) VALUES (:partnerId, :m, :deviceId, 'Cliente Teste', :price, :due, :group) RETURNING id`,
    { partnerId, m, deviceId, price, due, group });
  return { id, activationId, url: `/revenda-pro/clients/${id}/app-charge` };
}
const pay = (settings, token = "TESTE") => sql(`UPDATE whatsapp_bots SET settings = CAST(:s AS jsonb), mp_token_enc = :t WHERE partner_id = :partnerId`,
  { s: JSON.stringify({ renew: settings }), t: token ? encryptSecret(token) : null, partnerId });

before(async () => {
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, app_renew_fee_cents)
    VALUES ('Revenda Teste', :slug, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, 0) RETURNING id`, { slug: `rp-${sfx}` });
  await db.AdminUser.create({ name: "Dono", email: `rp-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret) VALUES (:partnerId, :i, 'x')`, { partnerId, i: `rp-${sfx}` });
  await pay({ prices: {} });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  stopRealtime = attachRealtime(server);
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await call("/auth/login", "POST", { email: `rp-${sfx}@example.test`, password, audience: "partner" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); token = r.body.accessToken;
});
after(async () => { stopRealtime?.(); server?.close(); provider.close(); await sequelize.close(); });

const mustCharge = async (c, body = { option: 0 }) => {
  const info = await call(c.url); assert.equal(info.status, 200, JSON.stringify(info.body)); assert.equal(info.body.ready, true, info.body.reason);
  const r = await call(c.url, "POST", body); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.status, "pending");
  return { info: info.body, charge: r.body };
};

test("Mercado Pago: gera a cobrança e a TV recebe o QR direto", async () => {
  const c = await client(); const { charge } = await mustCharge(c);
  assert.equal(charge.pixCode, "00020126PIXTESTE"); assert.equal(charge.amountCents, 3500);
  const offer = await offerFor(c.activationId); assert.equal(offer.visible, true); assert.equal(offer.charge.id, charge.id);
  const png = await fetch(`${base}${new URL(charge.qrUrl).pathname}${new URL(charge.qrUrl).search}`); assert.equal(png.status, 200);
  const st = await call(`${c.url}/${charge.id}`); assert.equal(st.body.status, "pending");
  assert.equal((await call(`${c.url}/${charge.id}`, "DELETE")).status, 200);
  assert.equal((await offerFor(c.activationId)).charge, undefined);
});
test("InfinitePay: gera o link", async () => {
  await pay({ provider: "infinitepay", ipHandle: "minhaloja", prices: { 1: 3000 } }, null);
  const { charge } = await mustCharge(await client()); assert.equal(charge.payUrl, "https://checkout.example.test/abc"); assert.ok(lastIp);
  await pay({ prices: {} });
});
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Fortaleza" });
const plus = (d) => new Date(Date.parse(`${today()}T12:00:00Z`) + d * 86400e3).toISOString().slice(0, 10);
const dueOf = async (id) => (await sql(`SELECT to_char(due_date, 'YYYY-MM-DD') AS d FROM reseller_clients WHERE id = :id`, { id }))[0].d;
const payNow = async (c, charge) => { paidRef = charge.id; const r = await call(`${c.url}/${charge.id}`); paidRef = null; assert.equal(r.body.status, "paid"); return r.body; };
test("cliente sem vencimento: pede confirmação; confirmado e pago, conta de hoje + 30 dias", async () => {
  const c = await client({ due: null });
  assert.equal((await call(c.url)).body.noDueDate, true);
  const no = await call(c.url, "POST", { option: 0 }); assert.equal(no.status, 409); assert.equal(no.body.code, "CLIENT_NO_DUE_DATE");
  assert.equal((await call(c.url)).body.open, null);
  const { charge } = await mustCharge(c, { option: 0, confirmNoDue: true });
  assert.equal(charge.renewedUntil, undefined); assert.equal(await dueOf(c.id), null); // só muda quando o Pix cair
  const paid = await payNow(c, charge); assert.equal(paid.renewedUntil, plus(30)); assert.equal(await dueOf(c.id), plus(30));
});
test("cliente sem vencimento, 3 meses: 90 dias", async () => {
  const c = await client({ due: null }); const { charge } = await mustCharge(c, { custom: { months: 3, amountCents: 9000 }, confirmNoDue: true });
  await payNow(c, charge); assert.equal(await dueOf(c.id), plus(90));
});
test("vencimento cadastrado depois da cobrança é respeitado; e cliente com vencimento segue somando mês", async () => {
  const c = await client({ due: null }); const { charge } = await mustCharge(c, { option: 0, confirmNoDue: true });
  await sql(`UPDATE reseller_clients SET due_date = '2031-01-10' WHERE id = :id`, { id: c.id });
  await payNow(c, charge); assert.equal(await dueOf(c.id), "2031-02-10");
  const d = await client({ due: "2031-01-31" }); const info = await mustCharge(d); assert.equal(info.info.noDueDate, false);
  await payNow(d, info.charge); assert.equal(await dueOf(d.id), "2031-02-28");
});
test("cliente sem valor e sem tabela: a revenda digita o valor", async () => {
  const c = await client({ price: null }); const { info, charge } = await mustCharge(c, { custom: { months: 2, amountCents: 5990 } });
  assert.deepEqual(info.options, []); assert.equal(charge.amountCents, 5990); assert.equal(charge.months, 2);
});
test("cliente vencido pode ser cobrado", async () => { await mustCharge(await client({ due: day(-20) })); });
test("TV bloqueada: diz o motivo certo", async () => {
  const r = await call((await client({ activation: "blocked" })).url); assert.equal(r.body.ready, false); assert.match(r.body.reason, /bloquead/i);
});
test("cliente com várias TVs: usa a TV ativa do mesmo cliente", async () => {
  const main = await client({ activation: null });
  await sql(`UPDATE reseller_clients SET group_id = id WHERE id = :id`, { id: main.id });
  const other = await client({ group: main.id });
  const { charge } = await mustCharge(main);
  assert.equal((await offerFor(other.activationId)).charge?.id, charge.id);
  assert.equal((await call(`${main.url}/${charge.id}`)).status, 200);
  assert.equal((await call(`${main.url}/${charge.id}`, "DELETE")).status, 200);
});
test("Mercado Pago recusou: a revenda vê o motivo e a cobrança não fica aberta", async () => {
  mpFail = "invalid access token"; const c = await client(); const r = await call(c.url, "POST", { option: 0 }); mpFail = null;
  assert.equal(r.status, 502); assert.match(r.body.message, /Mercado Pago/);
  assert.equal((await call(c.url)).body.open, null);
});
test("cinco cobranças abertas não travam a revenda: a nova substitui a anterior", async () => {
  const c = await client(); let last;
  for (let i = 1; i <= 7; i += 1) { const r = await call(c.url, "POST", { custom: { months: 1, amountCents: 1000 + i } }); assert.equal(r.status, 201, `${i}: ${JSON.stringify(r.body)}`); last = r.body; }
  assert.equal((await offerFor(c.activationId)).charge.id, last.id);
});

/** TV com sessão: token do app (oferta/pagamento) e token de telemetria (canal de avisos). */
async function tvSession(c) {
  const s = await issueSession({ id: c.activationId });
  return { access: s.accessToken, link: signJwt({ typ: "telemetry", sid: s.sessionId, aid: c.activationId }, 3600) };
}
const tvGet = async (path, bearer) => (await fetch(`${base}/api/v1/client${path}`, { headers: { Authorization: `Bearer ${bearer}` } })).json();

test("TV ligada (WebSocket): recebe o aviso na hora, só ela, e abre o QR", async () => {
  const c = await client(); const other = await client(); const heard = { c: [], other: [] }; const sockets = [];
  const connect = async (who, key) => {
    const t = await tvSession(who); const ws = new WebSocket(`${base.replace("http", "ws")}/ws/device`); sockets.push(ws);
    await new Promise((ok, fail) => { ws.on("error", fail); ws.on("close", (n, r) => fail(new Error(`${n} ${r}`))); ws.on("open", () => ws.send(JSON.stringify({ type: "auth", token: t.link, build: "63" })));
      ws.on("message", (m) => { const p = JSON.parse(m); heard[key].push(p.topic); if (p.type === "ready") ok(); }); });
    return t;
  };
  const tv = await connect(c, "c"); await connect(other, "other");
  const { charge } = await mustCharge(c); assert.equal(charge.online, true);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(heard.c.includes("renew-charge")); assert.ok(!heard.other.includes("renew-charge"));
  const offer = await tvGet("/renew/offer", tv.access); assert.equal(offer.charge.id, charge.id);
  assert.equal((await tvGet(`/renew/${charge.id}`, tv.access)).status, "pending");
  for (const ws of sockets) ws.terminate();
});
test("TV que consulta por HTTPS (Roku antigo): também recebe o aviso", async () => {
  const c = await client(); const other = await client(); const a = await tvSession(c); const b = await tvSession(other);
  const { sequence } = await tvGet("/heartbeat/realtime/poll", a.link); await mustCharge(c);
  const topics = async (t) => (await tvGet(`/heartbeat/realtime/poll?since=${sequence}`, t.link)).hints.map((h) => h.topic);
  assert.ok((await topics(a)).includes("renew-charge")); assert.ok(!(await topics(b)).includes("renew-charge"));
});
