// "Personalizar Sistema": tema dos aplicativos, versão, herança na rede e o que a TV recebe.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync, crc32 } from "node:zlib";
if (!process.env.DATABASE_URL_TEST) throw new Error("Use DATABASE_URL_TEST de um banco descartável já migrado.");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST; process.env.RATE_LIMIT_DISABLED = "true";
const dir = mkdtempSync(path.join(os.tmpdir(), "tema-")); process.env.APP_THEME_DIR = dir;
const { createApp } = await import("../../src/app.js");
const db = await import("../../src/db/models/index.js");
const { sequelize } = await import("../../src/db/sequelize.js");
const { hashPassword } = await import("../../src/shared/crypto.js");
const { issueSession } = await import("../../src/modules/access/access.service.js");
const { imageInfo } = await import("../../src/modules/app-theme/theme.storage.js");
const { themeVersionFor, cleanupThemes } = await import("../../src/modules/app-theme/theme.service.js");
const sql = async (t, replacements = {}) => (await sequelize.query(t, { replacements }))[0];
const password = "Only-for-local-tests-2026!"; let server; let base;

function png(w, h) {
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]); const o = Buffer.alloc(8 + b.length); o.writeUInt32BE(data.length, 0); b.copy(o, 4); o.writeUInt32BE(crc32(b) >>> 0, 4 + b.length); return o; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk("IEND", Buffer.alloc(0))]);
}
const theme = (over = {}) => ({ appName: "Minha TV", logo: null, background: null, colors: { accent: "#0a7ba8", background: null, panel: null, card: null, text: null },
  effects: { blur: 30, dim: 50, saturation: 100, filter: "pb", gradient: "bottom" }, ...over });

async function account(role, parentId = null) {
  const sfx = randomUUID().slice(0, 8);
  const [{ id }] = await sql(`INSERT INTO partners (name, slug, starts_at, ends_at, kind, distribution_role, panel_plan, parent_partner_id) VALUES (:n, :s, now() - interval '1 day', now() + interval '60 days', 'reseller', :role, 'paid', :parentId) RETURNING id`, { n: `Conta ${sfx}`, s: `th-${sfx}`, role, parentId });
  await db.AdminUser.create({ name: "Dono", email: `th-${sfx}@example.test`, passwordHash: await hashPassword(password), role: "partner", partnerId: id });
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `th-${sfx}@example.test`, password, audience: "partner" }) }).then((r) => r.json());
  const call = async (method, p, body) => {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(`${base}/api/v1/revenda-pro/app-theme${p}`, { method, headers: { "Content-Type": raw ? "application/octet-stream" : "application/json", Authorization: `Bearer ${login.accessToken}` }, body: body && (raw ? body : JSON.stringify(body)) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { id, call };
}
async function tv(partnerId) {
  const mac = randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase().match(/../g).join(":");
  const device = await db.Device.create({ mac });
  const activation = await db.Activation.create({ deviceId: device.id, mac, partnerId });
  const s = await issueSession(activation, {});
  return { activation, get: async (v) => { const r = await fetch(`${base}/api/v1/client/theme${v ? `?v=${v}` : ""}`, { headers: { Authorization: `Bearer ${s.accessToken}` } }); return { status: r.status, body: await r.json() }; } };
}
before(async () => { server = createApp().listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server?.close(); await sequelize.close(); rmSync(dir, { recursive: true, force: true }); });

test("fundo pronto para o Roku: 1280 × 720, efeitos aplicados, só do tema em uso", async () => {
  const { default: sharp } = await import("sharp");
  const a = await account("reseller"); const t = await tv(a.id);
  const photo = sharp({ create: { width: 1920, height: 1200, channels: 3, background: { r: 200, g: 40, b: 40 } } });
  const bg = await a.call("POST", "/images/background", await photo.webp().toBuffer()); assert.equal(bg.status, 201, JSON.stringify(bg.body));
  const fx = { blur: 30, dim: 50, saturation: 100, filter: "pb", gradient: "bottom" };
  assert.equal((await a.call("PUT", "", theme({ background: bg.body.name, effects: fx }))).status, 200);
  const url = (await t.get("0")).body.theme.images.backgroundTv; assert.match(url, /\.webp\.tv-30-100-pb\.jpg$/);
  const get = (u) => fetch(base + new URL(u).pathname);
  const [one, two] = await Promise.all([get(url), get(url)]);
  assert.deepEqual([one.status, two.status, one.headers.get("content-type")], [200, 200, "image/jpeg"]);
  const bytes = Buffer.from(await one.arrayBuffer()); const info = imageInfo(bytes);
  assert.deepEqual([info.ext, info.width, info.height], ["jpg", 1280, 720]);
  const [r, g, b] = await sharp(bytes).raw().toBuffer(); // preto e branco, com o mesmo brilho
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 4 && Math.abs(g - 74) < 6, `${r} ${g} ${b}`);
  assert.equal((await get(url.replace("tv-30-", "tv-31-"))).status, 404); // efeito que nenhum tema usa
  // trocou o desfoque: outro endereço; excluiu a original: as prontas vão junto
  await a.call("PUT", "", theme({ background: bg.body.name, effects: { ...fx, blur: 0, filter: "sepia", saturation: 150 } }));
  assert.equal((await get((await t.get("0")).body.theme.images.backgroundTv)).status, 200);
  const { removeImage } = await import("../../src/modules/app-theme/theme.storage.js"); await removeImage(bg.body.name);
  assert.equal(existsSync(path.join(dir, path.basename(url))), false);
});

test("a TV recebe o tema, e só de novo quando a versão muda", async () => {
  const a = await account("reseller"); const t = await tv(a.id);
  let r = await t.get(); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.version, r.body.theme], ["0", null]);
  const up = await a.call("POST", "/images/logo", png(200, 80)); assert.equal(up.status, 201, JSON.stringify(up.body));
  const bg = await a.call("POST", "/images/background", png(1280, 720)); assert.equal(bg.status, 201);
  r = await a.call("PUT", "", theme({ logo: up.body.name, background: bg.body.name })); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.from, "own");
  r = await t.get("0"); const got = r.body.theme;
  assert.equal(got.appName, "Minha TV"); assert.equal(got.colors.accent, "#0A7BA8"); assert.equal(got.effects.filter, "pb"); assert.match(got.images.logo, /^http.*\/api\/v1\/app-theme\/files\/.+\.png$/);
  assert.equal(await themeVersionFor(t.activation), got.version);
  const img = await fetch(base + new URL(got.images.logo).pathname); assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png"); assert.match(img.headers.get("cache-control"), /immutable/);
  r = await t.get(got.version); assert.equal(r.body.unchanged, true); assert.equal(r.body.theme, undefined);
  await a.call("PUT", "", theme()); r = await t.get(got.version); assert.equal(r.body.unchanged, false); assert.notEqual(r.body.version, got.version);
  // voltar ao padrão e personalizar de novo nunca repete uma versão já usada
  const seen = new Set([got.version, r.body.version]);
  await a.call("DELETE", ""); r = await t.get(got.version); assert.deepEqual([r.body.version, r.body.theme], ["0", null]);
  await a.call("PUT", "", theme()); r = await t.get("0"); assert.ok(!seen.has(r.body.version));
});

test("quem não personalizou usa o tema da revenda de cima; o vizinho não", async () => {
  const master = await account("master"); const child = await account("reseller", master.id); const other = await account("reseller");
  await master.call("PUT", "", theme({ appName: "Do Master" }));
  let r = await child.call("GET", ""); assert.equal(r.body.from, "upline"); assert.equal(r.body.active, false); assert.equal(r.body.config.appName, null);
  assert.equal((await (await tv(child.id)).get()).body.theme.appName, "Do Master");
  assert.equal((await (await tv(other.id)).get()).body.theme, null);
  await child.call("PUT", "", theme({ appName: "Do Filho" }));
  assert.equal((await (await tv(child.id)).get()).body.theme.appName, "Do Filho"); assert.equal((await (await tv(master.id)).get()).body.theme.appName, "Do Master");
});

test("recusa o que não serve: imagem falsa, de outra revenda, enorme e cores ilegíveis", async () => {
  const a = await account("reseller"); const b = await account("reseller");
  assert.equal((await a.call("POST", "/images/logo", Buffer.from("<svg onload=alert(1)>".padEnd(64)))).status, 422);
  assert.equal((await a.call("POST", "/images/logo", png(1300, 10))).status, 422);
  assert.equal((await a.call("POST", "/images/background", Buffer.alloc(3 * 1024 * 1024))).status, 413);
  const up = await b.call("POST", "/images/logo", png(100, 100));
  assert.equal((await a.call("PUT", "", theme({ logo: up.body.name }))).status, 422);
  assert.equal((await b.call("PUT", "", theme({ background: up.body.name }))).status, 422); // logo não serve de fundo
  assert.equal((await a.call("PUT", "", theme({ logo: "../../../etc/passwd" }))).status, 400);
  assert.equal((await a.call("PUT", "", theme({ colors: { ...theme().colors, background: "#ffffff" } }))).status, 422);
  assert.equal((await a.call("PUT", "", theme({ colors: { ...theme().colors, accent: "#ffff00" } }))).status, 422);
  assert.equal((await a.call("GET", "")).body.active, false);
  assert.equal((await fetch(`${base}/api/v1/app-theme/files/${"a".repeat(24)}.png`)).status, 404);
  assert.equal((await fetch(`${base}/api/v1/client/theme`)).status, 401);
});

test("cor do cursor: chega ao app, é opcional e precisa aparecer", async () => {
  const a = await account("reseller"); const t = await tv(a.id);
  await a.call("PUT", "", theme()); assert.equal((await t.get()).body.theme.colors.cursor, null); // painel antigo, sem o campo
  const r = await a.call("PUT", "", theme({ colors: { ...theme().colors, cursor: "#edb417" } })); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await t.get()).body.theme.colors.cursor, "#EDB417");
  assert.equal((await a.call("PUT", "", theme({ colors: { ...theme().colors, cursor: "#101020" } }))).status, 422);
});

test("tema anterior: restaura, desfaz, vence em 30 dias; a limpeza só apaga o que ninguém usa", async () => {
  const a = await account("reseller"); const other = await account("reseller"); const t = await tv(a.id);
  const up = async (acc) => (await acc.call("POST", "/images/logo", png(60, 60))).body.name;
  const has = (n) => existsSync(path.join(dir, n));
  assert.equal((await a.call("POST", "/restore")).status, 404);
  const [one, two, unused, fresh, others] = [await up(a), await up(a), await up(a), await up(a), await up(other)];
  await other.call("PUT", "", theme({ logo: others }));
  await a.call("PUT", "", theme({ appName: "Um", logo: one }));
  let r = await a.call("PUT", "", theme({ appName: "Dois", logo: two })); assert.equal(r.body.previous.appName, "Um");
  r = await a.call("PUT", "", theme({ appName: "Dois", logo: two })); assert.equal(r.body.previous.appName, "Um"); // salvar igual não perde o anterior
  await sql(`UPDATE app_theme_files SET created_at = now() - interval '2 days' WHERE name IN (:n)`, { n: [one, two, unused, others] });
  const loose = `${"b".repeat(24)}.png`; writeFileSync(path.join(dir, loose), "x"); utimesSync(path.join(dir, loose), 1, 1);
  let c = await cleanupThemes(); assert.ok(c.images >= 1 && c.loose === 1, JSON.stringify(c));
  assert.deepEqual([one, two, unused, fresh, others, loose].map(has), [true, true, false, true, true, false]);
  const v = (await t.get()).body.version;
  r = await a.call("POST", "/restore"); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.config.appName, r.body.previous.appName], ["Um", "Dois"]);
  const now = (await t.get(v)).body; assert.equal(now.unchanged, false); assert.equal(now.theme.appName, "Um");
  await a.call("DELETE", ""); assert.equal((await t.get()).body.theme, null);
  r = await a.call("POST", "/restore"); assert.equal(r.body.config.logo, one); assert.equal(r.body.previous, null); assert.equal(r.body.active, true);
  await a.call("DELETE", ""); await sql(`UPDATE app_themes SET previous_at = now() - interval '31 days' WHERE partner_id = :id`, { id: a.id });
  assert.equal((await a.call("GET", "")).body.previous, null); assert.equal((await a.call("POST", "/restore")).status, 404);
  await cleanupThemes(); assert.deepEqual([one, two, fresh, others].map(has), [false, false, true, true]);
});

test("lê o tamanho de JPEG e WebP", () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x02, 0xd0, 0x05, 0x00]), Buffer.alloc(30)]);
  assert.deepEqual(imageInfo(jpg), { ext: "jpg", width: 1280, height: 720 });
  const webp = Buffer.alloc(40); webp.write("RIFF", 0); webp.write("WEBPVP8X", 8); webp.writeUIntLE(1279, 24, 3); webp.writeUIntLE(719, 27, 3);
  assert.deepEqual(imageInfo(webp), { ext: "webp", width: 1280, height: 720 });
});
