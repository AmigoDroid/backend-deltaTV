import test from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL ||= "postgres://x:x@127.0.0.1:1/x";
const { addressBook } = await import("../../src/modules/provider-monitor/probe-address.js");
const { lasting, looksLocal, outageMail, reasonText } = await import("../../src/modules/provider-monitor/outage-alerts.js");
const { createFastHttp } = await import("../../src/modules/provider-monitor/fast-http.js"); const { fastSchedule } = await import("../../src/modules/provider-monitor/fast-schedule.js");
const err = (code) => Object.assign(new Error(code), { code }); const ip = (a) => [{ address: a, family: 4 }]; const settle = () => new Promise((r) => setImmediate(r));
const setup = () => {
  const clock = { t: 1_000_000 }, waiting = []; const book = addressBook((host, _o, cb) => waiting.push({ host, cb }), { now: () => clock.t });
  return { clock, waiting, book, answer: async (e, rows) => { waiting.shift().cb(e, rows); await settle(); } };
};

test("endereço conhecido responde na hora, mesmo com a consulta de nome travada", async () => {
  const { clock, waiting, book, answer } = setup();
  const first = book.get("a"); book.get("a").catch(() => {}); assert.equal(waiting.length, 1); await answer(null, ip("1.1.1.1")); assert.equal((await first)[0].address, "1.1.1.1");
  clock.t += 30_000; await book.get("a"); assert.equal(waiting.length, 0); // 1 min sem consultar de novo
  clock.t += 40_000; assert.equal((await book.get("a"))[0].address, "1.1.1.1"); assert.equal(waiting.length, 1); // atualiza por trás e não espera
  await answer(err("EAI_AGAIN")); assert.equal((await book.get("a"))[0].address, "1.1.1.1"); assert.equal(waiting.length, 0); // sem resposta: mantém e não insiste
  clock.t += 4000; await book.get("a"); assert.equal(waiting.length, 1); await answer(null, ip("2.2.2.2")); assert.equal((await book.get("a"))[0].address, "2.2.2.2");
  clock.t += 700_000; const late = assert.rejects(book.get("a"), /EAI_AGAIN/); await answer(err("EAI_AGAIN")); await late; // velho demais: não serve mais
});
test("domínio que deixou de existir e endereço bloqueado são falha de verdade", async () => {
  for (const e of [err("ENOTFOUND"), Object.assign(new Error("Destino não permitido."), { status: 400 })]) {
    const { clock, book, answer } = setup(); const p = book.get("a"); await answer(null, ip("1.1.1.1")); await p;
    clock.t += 61_000; await book.get("a"); await answer(e); await assert.rejects(book.get("a"));
  }
});
test("depois de uma falha espera o endereço novo, mas só um instante", async () => {
  const { book, waiting, answer } = setup(); const p = book.get("a"); await answer(null, ip("1.1.1.1")); await p;
  book.failed("a"); const next = book.get("a"); await answer(null, ip("9.9.9.9")); assert.equal((await next)[0].address, "9.9.9.9");
  book.failed("a"); assert.equal((await book.get("a"))[0].address, "9.9.9.9"); assert.equal(waiting.length, 1); // consulta travada: segue com o que tem
});
test("sem resposta nenhuma: espera cada vez mais antes de consultar de novo", async () => {
  const { clock, waiting, book, answer } = setup(); let asked = 0;
  for (let s = 0; s < 240; s += 4) { const p = book.get("a").catch(() => {}); if (waiting.length) { asked += 1; await answer(err("EAI_AGAIN")); } await p; clock.t += 4000; }
  assert.ok(asked >= 5 && asked <= 9, `consultou ${asked} vezes em 4 min`);
});
test("e-mail: diz qual DNS, desde quando, códigos, TVs e motivo", () => {
  const now = Date.UTC(2026, 11, 30, 10, 30), i = { account: "Luciano", names: ["NEEY IMPORTS 03"], codes: ["1234", "736537"], since: now - 12 * 60_000, tvs: 23, error: "Timeout da sondagem HTTP" };
  const m = outageMail([i], { now, accounts: 1, link: "https://painel.test/#/codigos/saude" });
  assert.equal(m.subject, "DNS fora do ar há 12 minutos: NEEY IMPORTS 03");
  for (const t of ["Sem resposta desde 07:18 (há 12 minutos)", "Códigos: 1234 e 736537", "TVs usando: 23", "ele não respondeu", "https://painel.test/#/codigos/saude"]) assert.ok(m.body.includes(t), t);
  assert.ok(!m.body.includes("Conta:"));
  const two = outageMail([i, { ...i, account: "Outra", names: ["A", "B"], codes: ["9"], since: null }], { now, accounts: 2, link: "x" });
  assert.equal(two.subject, "2 DNS fora do ar"); assert.ok(two.body.includes("Conta: Outra") && two.body.includes("A e B (todos os DNS do código)") && two.body.includes("Nunca respondeu"));
  assert.equal(lasting(60_000), "1 minuto"); assert.equal(lasting(125 * 60_000), "2 h e 5 min"); assert.equal(lasting(3 * 86_400_000), "3 dias");
  assert.match(reasonText("HTTP 429"), /acessos demais/); assert.match(reasonText("HTTP 502"), /HTTP 502/); assert.match(reasonText("getaddrinfo ENOTFOUND x"), /não existe mais/); assert.match(reasonText(null), /não respondeu/);
});
test("vários DNS caindo juntos: suspeita da internet da VPS", () => {
  const now = Date.now(), s = (n, state, min) => ({ baseUrl: `http://d${n}.test`, state, lastGoodAt: new Date(now - min * 60_000) });
  assert.deepEqual(looksLocal([s(1, "down", 11), s(2, "down", 11), s(3, "down", 12), s(4, "healthy", 0)], now), { down: 3, total: 4 });
  assert.equal(looksLocal([s(1, "down", 11), s(2, "healthy", 0), s(3, "healthy", 0), s(4, "healthy", 0)], now), null);
  assert.equal(looksLocal([s(1, "down", 999), s(2, "down", 999), s(3, "down", 999), s(4, "healthy", 0)], now), null); // mortos há dias não contam
  assert.equal(looksLocal([s(1, "down", 11), s(1, "down", 11), s(1, "down", 11), s(2, "healthy", 0)], now), null); // o mesmo endereço em 3 contas é um só
});
test("acabou de reiniciar e o nome ainda não respondeu: não é queda; domínio morto é", async () => {
  let cb; const probe = createFastHttp((_h, _o, done) => { cb = done; }, 1200);
  const waiting = await probe("http://a.test", 30); assert.equal(waiting.pending, true); assert.equal(waiting.good, false);
  cb(err("ENOTFOUND")); await settle(); const dead = await probe("http://a.test", 200); assert.equal(dead.pending, undefined); assert.match(dead.error, /ENOTFOUND/);
  const seen = []; let next = { pending: true, good: false }; const clock = { t: 0 }; const engine = fastSchedule(async () => next, (_t, s) => seen.push(s), { now: () => clock.t, random: () => 0 });
  engine.configure([{ id: "1", baseUrl: "http://a.test" }]); const [t] = engine.targets.values();
  engine.tick(); await settle(); assert.equal(seen.length, 0); assert.equal(t.failures, 0); assert.equal(t.due, 1000);
  next = { good: false, sampledAt: new Date() }; clock.t = 1000; engine.tick(); await settle(); assert.equal(seen.length, 1); assert.equal(t.failures, 1); engine.stop();
});
