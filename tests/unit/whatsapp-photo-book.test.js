import test from "node:test";
import assert from "node:assert/strict";
import { addressesOf, afterLookup, createPhotoQueue, expiryOf, phoneKey, safePhotoUrl } from "../../src/modules/whatsapp/photo-book.js";

const URL1 = "https://pps.whatsapp.net/v/t61/1.jpg?oh=x"; const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 30, 12);
const settle = () => new Promise((r) => setTimeout(r, 10));
const item = (...l) => l.map((phone) => ({ phone, forms: [phone] }));
const setup = (over = {}) => {
  const calls = [], got = new Map(), clock = { t: T0 };
  const book = createPhotoQueue({ now: () => clock.t, wait: async () => {}, save: async (b, p, r) => { got.set(`${b}:${p}`, r); }, lookup: async (b, n) => { calls.push(`${b}:${n}`); return URL1; }, ...over });
  return { book, calls, got, clock };
};

test("só aceita imagem do WhatsApp por HTTPS", () => {
  assert.equal(safePhotoUrl(URL1), URL1);
  for (const bad of ["http://pps.whatsapp.net/a", "https://whatsapp.net.evil.com/a", "https://evilwhatsapp.net/a", "https://a:b@pps.whatsapp.net/a", "javascript:alert(1)", "", null]) assert.equal(safePhotoUrl(bad), null);
});

test("celular do Brasil com e sem o nono dígito é a mesma pessoa", () => {
  const w = (...l) => l.map((n) => `${n}@s.whatsapp.net`);
  assert.equal(phoneKey("5585999990001"), "558599990001"); assert.equal(phoneKey("558599990001"), "558599990001"); assert.equal(phoneKey("558533330001"), "558533330001"); assert.equal(phoneKey("351912345678"), "351912345678");
  assert.deepEqual(addressesOf("558599990001"), w("558599990001", "5585999990001"));
  assert.deepEqual(addressesOf("551199990001"), w("5511999990001", "551199990001"));
  assert.deepEqual(addressesOf("558533330001"), w("558533330001"));
  assert.deepEqual(addressesOf("558599990001", w("5585999990001")[0]), w("5585999990001", "558599990001")); // o que já funcionou vem antes
});

test("consulta uma vez só; a que falhou tenta mais duas vezes", () => {
  const u = `${URL1}&oe=${Math.floor((T0 + HOUR) / 1000).toString(16).toUpperCase()}&x=1`;
  assert.equal(expiryOf(URL1), null); assert.deepEqual(afterLookup(null, { url: u, jid: "j" }, T0), { url: u, jid: "j", expiresAt: T0 + HOUR, misses: 0, failed: false, nextCheckAt: null });
  assert.equal(afterLookup(null, {}, T0).nextCheckAt, null);
  const f1 = afterLookup(null, { failed: true }, T0), f2 = afterLookup(f1, { failed: true }, T0), f3 = afterLookup(f2, { failed: true }, T0);
  assert.deepEqual([f1, f2, f3].map((f) => f.nextCheckAt), [T0 + HOUR / 2, T0 + 24 * HOUR, null]);
});

test("um aviso vazio ou uma falha não apaga a foto; o segundo vazio seguido apaga", () => {
  const had = afterLookup(null, { url: URL1, jid: "j" }, T0), first = afterLookup(had, {}, T0);
  assert.equal(first.url, URL1); assert.equal(afterLookup(first, {}, T0).url, null);
  assert.equal(afterLookup(had, { failed: true }, T0).url, URL1); assert.equal(afterLookup(first, { url: URL1 }, T0).misses, 0);
});

test("quem está na tela passa na frente, e a página nova na frente da antiga", async () => {
  let free; const seen = []; const { book } = setup({ lookup: async (_b, n) => { seen.push(n); if (n === "0") await new Promise((r) => { free = r; }); return URL1; } });
  book.add("a", item("0", "x", "y"), { ahead: true }); await settle();
  book.add("a", item("1", "2")); book.add("a", item("3", "y")); free(); await settle();
  assert.deepEqual(seen, ["0", "3", "y", "1", "2", "x"]);
});

test("a busca adiantada acorda logo quando alguém abre a tela", async () => {
  let waits = 0, atNine = 0, book; const seen = [];
  ({ book } = setup({ lookup: async (_b, n) => { seen.push(n); if (n === "9") atNine = waits; return URL1; }, wait: async () => { waits += 1; if (waits === 3) book.add("a", item("9")); } }));
  book.add("a", item("1", "2"), { ahead: true }); await settle();
  assert.deepEqual(seen, ["1", "9", "2"]); assert.equal(atNine, 3); // sem esperar o resto do intervalo longo
});

test("um número por vez, e um robô não atrasa o outro", async () => {
  let now = 0, max = 0; const { book, got } = setup({ lookup: async (bot) => { if (bot === "a") { now += 1; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 1)); now -= 1; } return null; } });
  book.add("a", item("1", "2")); book.add("a", item("3")); book.add("b", item("1"));
  await new Promise((r) => setTimeout(r, 40)); assert.equal(max, 1); assert.equal(got.size, 4);
});

test("limite por dia: sobra para quem está na tela e volta no dia seguinte", async () => {
  const { book, calls, clock } = setup({ perDay: 3, aheadPerDay: 2 });
  book.add("a", item("1", "2", "3"), { ahead: true }); await settle(); assert.equal(calls.length, 2); assert.equal(book.stats("a").dayLimit, true);
  book.add("a", item("4", "5")); await settle(); assert.equal(calls.length, 3);
  assert.equal(book.add("a", item("6")).size, 0); book.usedToday("b", 3); assert.equal(book.add("b", item("1")).size, 0); // já usou tudo antes de reiniciar
  clock.t += 24 * HOUR; assert.equal(book.add("a", item("6")).size, 1);
});

test("um número sem resposta não para os outros; quatro falhas seguidas pausam 10 minutos", async () => {
  let bad = ["1"]; const seen = [];
  const { book, got, clock } = setup({ lookup: async (_b, n) => { seen.push(n); if (bad.includes(n)) throw Object.assign(new Error("x"), { httpStatus: 503 }); if (n === "9") throw Object.assign(new Error("y"), { httpStatus: 400 }); return URL1; } });
  book.add("a", item("1", "9", "2")); await settle();
  assert.deepEqual(seen, ["1", "9", "2"]); assert.equal(got.get("a:1").failed, true); assert.deepEqual(got.get("a:9"), { url: null, jid: null, failed: false }); assert.equal(got.get("a:2").url, URL1);
  bad = ["3", "4", "5", "6"]; book.add("a", item("3", "4", "5", "6", "7")); await settle();
  assert.equal(seen.includes("7"), false); assert.equal(book.stats("a").paused, true); assert.equal(book.add("a", item("7")).size, 0);
  clock.t += 601_000; book.add("a", item("7")); await settle(); assert.equal(seen.at(-1), "7");
});

test("ao desligar, para a fila e não guarda a consulta do meio do caminho", async () => {
  let free; const { book, got } = setup({ lookup: () => new Promise((r) => { free = r; }) });
  book.add("a", item("1", "2")); await settle(); book.forget("a"); free(URL1); await settle(); assert.equal(got.size, 0); assert.equal(book.stats("a").waiting, 0);
});
