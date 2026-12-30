import test from "node:test";
import assert from "node:assert/strict";
import { addressesOf, createPhotoBook, keepUntil, safePhotoUrl } from "../../src/modules/whatsapp/photo-book.js";

const URL1 = "https://pps.whatsapp.net/v/t61/1.jpg?oh=x";
const settle = () => new Promise((r) => setTimeout(r, 5));
const setup = (over = {}) => {
  const calls = []; const clock = { t: Date.UTC(2026, 11, 30, 12) };
  const book = createPhotoBook({ now: () => clock.t, wait: async () => {}, lookup: async (bot, n) => { calls.push(`${bot}:${n}`); return `https://pps.whatsapp.net/${n}.jpg`; }, ...over });
  return { book, calls, clock };
};

test("só aceita imagem do WhatsApp por HTTPS", () => {
  assert.equal(safePhotoUrl(URL1), URL1);
  for (const bad of ["http://pps.whatsapp.net/a", "https://whatsapp.net.evil.com/a", "https://evilwhatsapp.net/a", "https://a:b@pps.whatsapp.net/a", "javascript:alert(1)", "", null]) assert.equal(safePhotoUrl(bad), null);
});

test("respeita a validade que vem no link", () => {
  const now = Date.UTC(2026, 11, 30); const oe = Math.floor((now + 3_600_000) / 1000).toString(16);
  assert.equal(keepUntil(`${URL1}&oe=${oe.toUpperCase()}&x=1`, now), now + 3_000_000);
  assert.equal(keepUntil(URL1, now), now + 12 * 3_600_000);
});

test("devolve na hora o que falta e depois não pergunta de novo", async () => {
  const { book, calls, clock } = setup();
  assert.equal(book.ask("a", ["1", "2", "1"]).pending, 2);
  await settle();
  const r = book.ask("a", ["1", "2"]);
  assert.equal(r.pending, 0); assert.equal(r.photos.get("2"), "https://pps.whatsapp.net/2.jpg"); assert.deepEqual(calls, ["a:1", "a:2"]);
  clock.t += 13 * 3_600_000;
  assert.equal(book.ask("a", ["1"]).pending, 1); await settle(); assert.equal(calls.length, 3);
});

test("sem foto: confere de novo em 30 min e só então espera 24 h", async () => {
  let n = 0; const { book, clock } = setup({ lookup: async () => { n += 1; return null; } });
  const again = async (ms) => { clock.t += ms; book.ask("a", ["1"]); await settle(); return n; };
  assert.equal(await again(0), 1); assert.equal(book.ask("a", ["1"]).photos.get("1"), null);
  assert.equal(await again(60_000), 1); assert.equal(await again(1_800_000), 2);
  assert.equal(await again(3_600_000), 2); assert.equal(await again(24 * 3_600_000), 3);
});

test("celular do Brasil é tentado com e sem o nono dígito", async () => {
  const w = (...l) => l.map((n) => `${n}@s.whatsapp.net`);
  assert.deepEqual(addressesOf("5585999990001"), w("558599990001", "5585999990001"));
  assert.deepEqual(addressesOf("558599990001"), w("558599990001", "5585999990001"));
  assert.deepEqual(addressesOf("5511999990001"), w("5511999990001", "551199990001"));
  assert.deepEqual(addressesOf("558533330001"), w("558533330001")); assert.deepEqual(addressesOf("351912345678"), w("351912345678"));
  const seen = []; const { book } = setup({ forms: addressesOf, lookup: async (_b, n) => { seen.push(n); return n.startsWith("55859999900") && n.length === 28 ? URL1 : null; } });
  book.ask("a", ["5585999990001"]); await settle();
  assert.equal(book.ask("a", ["5585999990001"]).photos.get("5585999990001"), seen.length === 2 ? URL1 : "?");
  assert.deepEqual(book.stats("a"), { found: 1, none: 0, failed: 0, waiting: 0, paused: false, dayLimit: false });
});

test("um número por vez, e um robô não atrasa o outro", async () => {
  let now = 0, max = 0; const { book } = setup({ lookup: async (bot) => { if (bot === "a") { now += 1; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 1)); now -= 1; } return null; } });
  book.ask("a", ["1", "2"]); book.ask("a", ["3"]); book.ask("b", ["1"]);
  await new Promise((r) => setTimeout(r, 30)); assert.equal(max, 1); assert.equal(book.ask("b", ["1"]).photos.has("1"), true);
});

test("limite por dia para e volta no dia seguinte", async () => {
  const { book, calls, clock } = setup({ perDay: 2 });
  book.ask("a", ["1", "2", "3"]); await settle();
  assert.equal(calls.length, 2); assert.equal(book.ask("a", ["3"]).pending, 0);
  clock.t += 24 * 3_600_000; assert.equal(book.ask("a", ["3"]).pending, 1);
});

test("um número sem resposta não para os outros; quatro falhas seguidas pausam 10 minutos", async () => {
  let bad = ["1"]; const seen = [];
  const { book, clock } = setup({ lookup: async (_b, n) => { seen.push(n); if (bad.includes(n)) throw Object.assign(new Error("x"), { httpStatus: 503 }); if (n === "9") throw Object.assign(new Error("y"), { httpStatus: 400 }); return URL1; } });
  book.ask("a", ["1", "9", "2"]); await settle();
  assert.deepEqual(seen, ["1", "9", "2"]); assert.equal(book.stats("a").paused, false); assert.equal(book.stats("a").failed, 1); assert.equal(book.stats("a").none, 1);
  bad = ["3", "4", "5", "6"]; book.ask("a", ["3", "4", "5", "6", "7"]); await settle();
  assert.equal(seen.includes("7"), false); assert.equal(book.stats("a").paused, true); assert.equal(book.ask("a", ["7"]).pending, 0);
  clock.t += 601_000; book.ask("a", ["7"]); await settle(); assert.equal(seen.at(-1), "7");
});

test("ao desligar, esquece tudo, inclusive a consulta no meio do caminho", async () => {
  let free; const { book } = setup({ lookup: () => new Promise((r) => { free = r; }) });
  book.ask("a", ["1", "2"]); book.forget("a"); free(URL1); await settle();
  const r = book.ask("a", []); assert.equal(r.photos.size, 0);
  assert.equal(book.ask("a", ["1"]).photos.has("1"), false);
});
