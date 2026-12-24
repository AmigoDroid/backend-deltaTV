// "Ativar canais na TV": o bot ensina por aparelho e manda um link; no link o cliente lê o QR (ou digita o MAC) e a lista sobe pelo WebSocket.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { fakeSigma } from "./fake-sigma.js";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true"; process.env.ALLOW_PRIVATE_SOURCES = "true";
const S = fakeSigma(); const sent = []; const pays = []; let paid = null;
const srv = http.createServer((req, res) => { let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
  const u = new URL(req.url, "http://x"); const send = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (S.handle(req, res, raw)) return;
  if (u.pathname.startsWith("/message/sendText")) { sent.push(JSON.parse(raw).text); return send({ key: { id: `B${sent.length}` } }); }
  if (u.pathname.startsWith("/chatbot")) { const c = S.add({ package_id: "PkTA", expires_at: new Date(Date.now() + 4 * 3600e3).toISOString() }); return send({ username: c.username, password: c.password }); }
  if (u.pathname === "/player_api.php") { const c = S.customers.find((x) => x.username === u.searchParams.get("username") && x.password === u.searchParams.get("password")); return send({ user_info: c ? { auth: 1, status: "Active", username: c.username, password: c.password, exp_date: String(Math.floor(Date.parse(c.expires_at) / 1000)) } : { auth: 0 }, server_info: {} }); }
  if (u.pathname.startsWith("/v1/payments")) { if (req.method === "GET") return send({ id: 1, status: paid ? "approved" : "pending", payment_method_id: "pix", transaction_amount: 9999, external_reference: paid }); const b = JSON.parse(raw); pays.push(b); return send({ id: 1000 + pays.length, date_of_expiration: b.date_of_expiration, point_of_interaction: { transaction_data: { qr_code: "PIXCOPIA" } } }, 201); }
  return send({}, 404);
}); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const P = `http://127.0.0.1:${srv.address().port}`;
process.env.MP_API_BASE = P; process.env.EVOLUTION_API_URL = P; process.env.EVOLUTION_API_KEY = "k";
const { createApp } = await import("../../src/app.js"); const db = await import("../../src/db/models/index.js"); const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword, encryptSecret, decryptSecret } = await import("../../src/shared/crypto.js"); const bot = await import("../../src/modules/whatsapp/bot.service.js"); const { checkRenewal } = await import("../../src/modules/whatsapp/renew.service.js"); const { attachRealtime } = await import("../../src/realtime/socket.js"); const { systemOf } = await import("../../src/modules/whatsapp/tv-guide.js"); const { WebSocket } = await import("ws");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0]; const password = "Only-for-local-tests-2026!";
let stopRt; const socks = []; let server; let base; let token; let partnerId; let providerId; let B; let from; let n = 0; const CODE = `T${randomUUID().slice(0, 7)}`.toUpperCase();
const call = async (path, method = "GET", body, tk = token) => { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", ...(tk ? { Authorization: `Bearer ${tk}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const say = async (text) => { sent.length = 0; await bot.handleWebhook(B.id, B.secret, { event: "messages.upsert", data: { key: { remoteJid: `${from}@s.whatsapp.net`, id: randomUUID(), fromMe: false }, pushName: "Zé Silva", message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) } }); return sent.join("\n---\n"); };
const alerts = async () => (await sql(`SELECT title, message FROM panel_alerts WHERE partner_id = :p ORDER BY created_at DESC`, { p: partnerId }));
/** TV ligada na tela do QR: aparelho registrado, sem lista, com o canal aberto pelo MAC. */
const tvOn = async ({ online = true } = {}) => { const h = randomUUID().replace(/-/g, "").toUpperCase(); const mac = `AA:${h.slice(0, 2)}:${h.slice(2, 4)}:${h.slice(4, 6)}:${h.slice(6, 8)}:${h.slice(8, 10)}`; const heard = [];
  await sql(`INSERT INTO devices (id, mac, platform, last_seen_at, created_at, updated_at) VALUES (gen_random_uuid(), :mac, 'android', now() - interval '1 hour', now(), now())`, { mac });
  if (online) { const ws = new WebSocket(`${base.replace("http", "ws")}/ws/device`); socks.push(ws); await new Promise((ok, no) => { ws.on("error", no); ws.on("close", (n, r) => no(new Error(`${n} ${r}`))); ws.on("open", () => ws.send(JSON.stringify({ type: "auth", mode: "device", token: "x", mac, build: "70" }))); ws.on("message", (m) => { const p = JSON.parse(m); heard.push(p.topic || p.type); if (p.type === "ready") ok(); }); }); heard.length = 0; }
  return { mac, heard }; };
const act = (link, body) => call2("POST", link, body); const call2 = async (method, url, body) => { const r = await fetch(url.replace(/^https?:\/\/[^/]+/, base), { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const live = async (mac) => (await sql(`SELECT status, credentials_enc AS enc FROM activations WHERE partner_id = :p AND trim(mac) = :mac AND status <> 'revoked'`, { p: partnerId, mac })).map((a) => JSON.parse(decryptSecret(a.enc)).username);
const trial = async () => { await say("1"); return S.customers.at(-1); };
const linkIn = (t) => t.match(/https?:\/\/\S+\/ativar\/[\w-]{22}/)?.[0];
const card = async (mac) => (await sql(`SELECT name, phone, is_trial AS trial, due_date::text AS due, trial_ends_at AS ends FROM reseller_clients WHERE partner_id = :p AND trim(mac) = :mac`, { p: partnerId, mac }))[0];
const pay = async () => { const [r] = await sql(`SELECT id FROM whatsapp_renewals WHERE partner_id = :p ORDER BY created_at DESC LIMIT 1`, { p: partnerId }); paid = r.id; await checkRenewal(r.id); paid = null; return (await sql(`SELECT status, line_status AS line, line_error AS err FROM whatsapp_renewals WHERE id = :id`, { id: r.id }))[0]; };
const waitFor = async (f) => { for (let i = 0; i < 60; i += 1) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } };
before(async () => {
  const s = randomUUID().slice(0, 8);
  [{ id: partnerId }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, app_renew_enabled, app_renew_fee_cents) VALUES ('Loja', :s, now() - interval '1 day', now() + interval '60 days', 'reseller', 'master', 'paid', true, 0) RETURNING id`, { s: `tb-${s}` });
  await db.AdminUser.create({ name: "D", email: `tb-${s}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId });
  providerId = (await db.PartnerProvider.create({ partnerId, name: "DNS", baseUrl: P, playlistTemplate: "{base}/get.php?username={username}&password={password}", status: "active" })).id;
  await sql(`INSERT INTO partner_codes (partner_id, provider_id, code, status) VALUES (:p, :v, :c, 'active')`, { p: partnerId, v: providerId, c: CODE });
  [B] = await sql(`INSERT INTO whatsapp_bots (partner_id, instance_name, webhook_secret, status, phone, mp_token_enc, settings) VALUES (:p, :i, :k, 'connected', '5598900000000', :t, CAST(:s AS jsonb)) RETURNING id, webhook_secret AS secret`,
    { p: partnerId, i: `tb-${s}`, k: "ab".repeat(16), t: encryptSecret("T"), s: JSON.stringify({ renew: { enabled: true, prices: { 1: 3500, 3: 9000 } } }) });
  server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); stopRt = attachRealtime(server); base = `http://127.0.0.1:${server.address().port}`;
  token = (await call("/auth/login", "POST", { email: `tb-${s}@example.test`, password, audience: "partner" }, null)).body.accessToken;
  let r = await call(`/revenda-pro/trial-generators/${providerId}`, "PUT", { panelType: "chatbot", url: `${P}/chatbot/x`, hours: 4, dailyLimit: 100 }); assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await call("/revenda-pro/panels", "POST", { name: "Sigma", config: { type: "sigma", url: P, apiKey: "TOK-SIGMA", packages: { 1: "Pk1A" } }, providerIds: [providerId] }); assert.equal(r.status, 201, JSON.stringify(r.body));
});
after(async () => { socks.forEach((w) => w.terminate()); stopRt?.(); server?.close(); srv.close(); await sequelize.close(); });
beforeEach(() => { from = `55989${String(Date.now()).slice(-4)}${String(1000 + (n += 1)).slice(-4)}`; paid = null; pays.length = 0; });

test("menu 2: pergunta o aparelho, ensina e manda o link; o cliente digita o MAC e a TV recebe na hora", async () => {
  const c = await trial(); assert.match(sent.join(" "), /Digite \*2\*/); assert.match(await say("menu"), /2️⃣ Ativar canais na TV/);
  const ask = await say("2"); assert.match(ask, /Qual é o seu aparelho/); assert.match(ask, /3️⃣ TV Samsung/); assert.match(ask, /5️⃣ TV Roku/);
  const sam = await say("3"); assert.match(sam, /Media Station X/); assert.match(sam, /x\.deltatv\.com\.br/); const link = linkIn(sam); assert.ok(link, sam); assert.ok(!sam.includes(c.password) && !link.includes(c.username));
  assert.equal(linkIn(await say("roku")), link, "o mesmo link serve para outro aparelho"); assert.match(sent.join(" "), /Buscar/);
  const page = await fetch(link.replace(/^https?:\/\/[^/]+/, base)); assert.equal(page.status, 200); assert.match(page.headers.get("content-security-policy"), /default-src 'none'/); assert.ok(!(await page.text()).includes(c.username));
  assert.equal((await call2("GET", `${link}/info`)).body.store, "Loja");
  const t = await tvOn(); sent.length = 0; const r = await act(link, { mac: t.mac.toLowerCase().replaceAll(":", "") }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.live, true);
  await waitFor(() => t.heard.includes("devices")); assert.ok(t.heard.includes("devices")); assert.deepEqual(await live(t.mac), [c.username]); assert.equal((await card(t.mac)).trial, true);
  await waitFor(() => sent.length); assert.match(sent.join(" "), /canais já estão na sua TV[\s\S]*digite \*5\*/); assert.match(await say("5"), /Escolha o período/); // e não o 5º aparelho
  assert.equal((await act(link, { mac: t.mac })).status, 200); // tocou de novo na mesma TV: tudo certo
});

test("QR com código da TV; e mudar de TV tira da anterior e leva a ficha", async () => {
  const c = await trial(); await say("2"); const link = linkIn(await say("1")); const a = await tvOn(); const b = await tvOn();
  const pair = randomUUID().replaceAll("-", ""); await sql(`INSERT INTO device_pairing_tokens (id, device_id, token_hash, registration_hash, registration_enc, token_enc, expires_at, created_at, updated_at) SELECT gen_random_uuid(), id, :h, :h, :e, :e, now() + interval '5 minutes', now(), now() FROM devices WHERE mac = :m`, { h: createHash("sha256").update(pair).digest("hex"), e: encryptSecret(pair), m: a.mac });
  let r = await act(link, { pair }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.mac, a.mac);
  r = await act(link, { mac: b.mac }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(await live(b.mac), [c.username]); assert.deepEqual(await live(a.mac), []); assert.equal((await card(b.mac)).trial, true); assert.equal(await card(a.mac), undefined);
});

test("não mexe na TV dos outros, nem em TV desligada, e o link inválido não abre", async () => {
  await trial(); await say("2"); const link = linkIn(await say("lg")); const old = from; const t = await tvOn(); assert.equal((await act(link, { mac: t.mac })).status, 200);
  from = `${from.slice(0, -4)}7777`; const c2 = await trial(); await say("2"); const link2 = linkIn(await say("1")); assert.notEqual(link2, link);
  let r = await act(link2, { mac: t.mac }); assert.equal(r.status, 409); assert.match(JSON.stringify(r.body), /já tem uma lista/); assert.ok(!(await live(t.mac)).includes(c2.username));
  const off = await tvOn({ online: false }); r = await act(link2, { mac: off.mac }); assert.equal(r.status, 404); assert.match(JSON.stringify(r.body), /Deixe o DeltaTV aberto/); assert.deepEqual(await live(off.mac), []);
  assert.equal((await act(link2, { mac: "AA:BB" })).status, 422); assert.equal((await act(link2, { mac: t.mac, pair: "x".repeat(30) })).status, 400); assert.equal((await act(`${base}/ativar/${"A".repeat(22)}`, { mac: t.mac })).status, 404);
  from = old;
});

test("teste vencido não ativa; quem já tem TV ativa recebe a orientação certa; assunto novo sai do passo a passo", async () => {
  await trial(); await say("2"); const link = linkIn(await say("1")); await sql(`UPDATE tv_links SET trial_ends_at = now() - interval '1 minute' WHERE phone = :f`, { f: from }); const t = await tvOn();
  let r = await act(link, { mac: t.mac }); assert.equal(r.status, 409); assert.match(JSON.stringify(r.body), /mande 5/); assert.match(await say("1"), /Ainda não tenho um acesso liberado/);
  await sql(`UPDATE tv_links SET trial_ends_at = now() + interval '1 hour' WHERE phone = :f`, { f: from }); assert.equal((await act(link, { mac: t.mac })).status, 200); await sql(`DELETE FROM tv_links WHERE phone = :f`, { f: from });
  await say("2"); assert.match(await say("1"), /já tem uma TV ativa/); await say("2"); assert.match(await say("quero falar com atendente"), /atendente/i);
});

test("nome do aparelho escrito pelo cliente", () => {
  for (const [t, id] of [["Samsung", "samsung"], ["minha tv é LG", "lg"], ["fire stick", "firetv"], ["TCL roku", "roku"], ["tcl google tv", "androidtv"], ["tv box", "androidtv"], ["notebook", "computer"], ["não sei", "unknown"], ["9", undefined], ["tcl", undefined], ["bom dia", undefined]]) assert.equal(systemOf(t)?.id, id, t);
});

test("DeltaTV no próprio celular: a conversa pede o print, e o link vale com o app em segundo plano", async () => {
  await trial(); await say("2"); const t = await say("6"); assert.match(t, /Tire um print/); assert.match(t, /Abrir o print do QR Code/); assert.match(t, /[\w-]{22}\?c=1/); const link = linkIn(t);
  const { mac } = await tvOn({ online: false }); const seen = (m) => sql(`UPDATE devices SET last_seen_at = now() - interval '${m} minutes' WHERE trim(mac) = :mac`, { mac });
  await seen(20); assert.equal((await act(link, { mac })).status, 404); await seen(90); const late = await act(link, { mac, phone: true }); assert.equal(late.status, 404); assert.match(JSON.stringify(late.body), /tire outro print/);
  await seen(20); sent.length = 0; assert.equal((await act(link, { mac, phone: true })).status, 200); await waitFor(() => sent.length); assert.match(sent.join(" "), /Abra o app \*DeltaTV\* de novo/); assert.equal((await live(mac)).length, 1);
});

test("celular e computador recebem a página da loja, nunca o link da API", async () => {
  const { stepsFor, systemOf } = await import("../../src/modules/whatsapp/tv-guide.js"); const { env } = await import("../../src/config/env.js"); const ids = ["android", "windows", "androidtv"].map((p) => [p, `t-${p}-${randomUUID().slice(0, 6)}`]);
  const rest = async () => { const o = {}; for (const id of ["androidtv", "firetv", "samsung", "lg", "roku", "android", "computer"]) o[id] = (await stepsFor(id)).join("\n"); for (const [k, v] of Object.entries(o)) assert.ok(!v.includes(new URL(env.publicBaseUrl).host) && !/loja-dl|\/dl\//.test(v), `${k}: ${v}`); return o; };
  for (const [platform, slug] of ids) await db.StoreApp.create({ slug, name: "Delta TV", platform, published: true, featured: true, sortOrder: -9, fileName: `${randomUUID().replace(/-/g, "").slice(0, 24)}.apk`, fileExt: "apk" });
  try { const o = await rest(); assert.match(o.android, new RegExp(`https://loja.deltatv.com.br/app/${ids[0][1]}`)); assert.match(o.computer, new RegExp(`Windows:\\* https://loja.deltatv.com.br/app/${ids[1][1]}`)); assert.match(o.androidtv, /digite \*loja.deltatv.com.br\*/); }
  finally { await db.StoreApp.destroy({ where: { slug: ids.map((x) => x[1]) } }); }
  await rest(); assert.equal(systemOf("6").id, "android"); assert.equal(systemOf("7").id, "computer"); assert.equal(systemOf("é no notebook").id, "computer"); assert.equal(systemOf("smartphone").id, "android");
});
test("o código do Downloader publicado na Loja entra no passo a passo da TV Box e do Fire TV", async () => {
  const { stepsFor } = await import("../../src/modules/whatsapp/tv-guide.js"); const slug = `t-${randomUUID().slice(0, 8)}`;
  await db.StoreApp.create({ slug, name: "Delta TV", platform: "androidtv", published: true, featured: true, downloaderCode: "5551234", externalUrl: "https://loja.example.test/tv.apk" });
  try { for (const id of ["androidtv", "firetv"]) assert.match((await stepsFor(id)).join(" "), /digite \*5551234\*/); for (const id of ["samsung", "lg", "roku", "android", "computer"]) assert.ok((await stepsFor(id)).length >= 3, id); }
  finally { await db.StoreApp.destroy({ where: { slug } }); }
});

test("revenda vê e apaga os não usados; o usado vai para a lixeira do admin e o link fecha em 1 hora", async () => {
  await sql(`DELETE FROM tv_links`); const L = "/revenda-pro/whatsapp/links";
  const c1 = await trial(); await say("2"); const link = linkIn(await say("1")); const t = await tvOn(); await act(link, { mac: t.mac });
  from = `${from.slice(0, -4)}8888`; await trial(); await say("2"); const wait = linkIn(await say("1")); from = `${from.slice(0, -4)}9999`; await trial(); await sql(`UPDATE tv_links SET trial_ends_at = now() - interval '1 hour' WHERE phone = :f`, { f: from });
  const [{ id: other }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind) VALUES ('Outra', :s, now(), now() + interval '9 days', 'reseller') RETURNING id`, { s: `o-${randomUUID().slice(0, 8)}` });
  const [{ id: alien }] = await sql(`INSERT INTO tv_links (partner_id, provider_id, phone, username, credentials_enc, token_hash, token_enc, expires_at) VALUES (:o, :v, '1', 'x', 'x', :h, 'x', now() + interval '1 day') RETURNING id`, { o: other, v: providerId, h: randomUUID() });
  let r = await call(L); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body.data.map((x) => x.status), ["over", "waiting"]); assert.deepEqual([r.body.meta.total, r.body.meta.over, r.body.meta.waiting], [2, 1, 1]);
  assert.equal(r.body.data[1].url, wait); assert.equal(r.body.data[0].url, null); assert.equal(r.body.data[1].name, "Zé Silva"); assert.ok(!JSON.stringify(r.body).includes(c1.password));
  assert.equal((await call(`${L}/${alien}`, "DELETE")).status, 404); assert.equal((await call(`${L}/${r.body.data[1].id}`, "DELETE")).body.deleted, 1); assert.equal((await act(wait, { mac: t.mac })).status, 404);
  assert.equal((await call(`${L}/over`, "DELETE")).body.deleted, 1); assert.equal((await call(L)).body.meta.total, 0);
  // admin
  const mail = `adm-${randomUUID().slice(0, 8)}@example.test`; await db.AdminUser.create({ name: "Super", email: mail, passwordHash: await hashPassword(password), role: "superadmin" });
  const adm = (await call("/auth/login", "POST", { email: mail, password }, null)).body.accessToken; assert.ok(adm);
  assert.ok((await call("/admin/tv-links")).status >= 401); // a revenda não entra na lixeira do admin
  r = await call("/admin/tv-links?q=zé", "GET", null, adm); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.meta.total, 1); const u = r.body.data[0]; assert.deepEqual([u.partner, u.mac, u.username], ["Loja", t.mac, c1.username]);
  assert.ok(!/ativar|token|enc/.test(JSON.stringify(r.body))); assert.ok(!JSON.stringify(r.body).includes(c1.password));
  // 1 hora depois o link não abre mais
  await sql(`UPDATE tv_links SET used_at = now() - interval '61 minutes' WHERE id = :id`, { id: u.id }); const b = await tvOn(); r = await act(link, { mac: b.mac }); assert.equal(r.status, 410); assert.match(JSON.stringify(r.body), /já foi usado/); assert.deepEqual(await live(b.mac), []);
  assert.equal((await call(`/admin/tv-links/${alien}`, "DELETE", undefined, adm)).status, 404); assert.equal((await call(`/admin/tv-links/${u.id}`, "DELETE", undefined, adm)).body.deleted, 1); assert.deepEqual(await live(t.mac), [c1.username]); // a TV continua com os canais
  assert.equal((await call("/admin/tv-links", "DELETE", { confirm: true }, adm)).body.deleted, 0); assert.equal((await call("/admin/tv-links", "DELETE", {}, adm)).status, 400);
  await sql(`UPDATE tv_links SET expires_at = now() - interval '8 days'`); from = `${from.slice(0, -4)}6666`; await trial(); assert.equal((await sql(`SELECT count(*)::int AS n FROM tv_links`))[0].n, 1); // vencido antigo some sozinho
});
