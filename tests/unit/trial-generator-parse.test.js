import test from "node:test";
import assert from "node:assert/strict";
import { parseCredentials as p } from "../../src/modules/revenda-pro/trial-generator.service.js";

test("lê usuário e senha das respostas dos painéis IPTV", () => {
  assert.deepEqual(p('{"replies":[{"message":"✅ *Teste criado!*\\n👤 *Usuário:* 84512\\n🔑 *Senha:* x7k2p_9"}]}'), { username: "84512", password: "x7k2p_9" });
  assert.deepEqual(p('{"status":"STATUS_SUCCESS","data":{"line_id":"456","username":"newuser","password":"securepass123"}}'), { username: "newuser", password: "securepass123" });
  assert.deepEqual(p("Usuário: joao123\nSenha: abc45"), { username: "joao123", password: "abc45" });
  assert.deepEqual(p("http://dns.com/get.php?username=aa11&password=bb22&type=m3u_plus"), { username: "aa11", password: "bb22" });
  assert.deepEqual(p('{"user":{"login":"9988","pass":"7766"}}'), { username: "9988", password: "7766" });
  assert.deepEqual(p("<p>User: <b>t01</b><br>Password: <b>pw01</b></p>"), { username: "t01", password: "pw01" });
  assert.deepEqual(p("*USUÁRIO* : 555 *SENHA* : 666"), { username: "555", password: "666" });
});

test("não inventa credenciais quando a resposta não tem", () => {
  assert.equal(p("Passo 1: abra o app. Login realizado"), null);
  assert.equal(p('{"ok":true,"msg":"Teste gerado"}'), null);
});

test("link de chatbot recebe o número e o MAC do cliente (phone/mac) sem apagar o que já está no link", async () => {
  const { chatbotIdentity, withIdentity } = await import("../../src/modules/revenda-pro/trial-generator.service.js");
  const who = chatbotIdentity({ phone: "(85) 98822-0145", mac: "aa:bb:cc:00:34:01" });
  assert.equal(who.phone, "5585988220145");
  assert.equal(who.mac, "AA:BB:CC:00:34:01");
  assert.equal(chatbotIdentity({ phone: "5585988220145@s.whatsapp.net" }).phone, "5585988220145");
  const url = new URL(withIdentity("https://painel.exemplo/api/chatbot/t/TOKEN?format=json", who));
  assert.equal(url.searchParams.get("phone"), "5585988220145");
  assert.equal(url.searchParams.get("mac"), "AA:BB:CC:00:34:01");
  assert.equal(url.searchParams.get("format"), "json");
  const kept = new URL(withIdentity("https://painel.exemplo/t/X?phone=111", who));
  assert.equal(kept.searchParams.get("phone"), "111");
});

test("link de chatbot também leva o nome do cliente (name e nome), limpo e curto", async () => {
  const { chatbotIdentity, withIdentity } = await import("../../src/modules/revenda-pro/trial-generator.service.js");
  const who = chatbotIdentity({ phone: "5585988220145", name: "  Ivo\nSilva 😎  " });
  assert.equal(who.name, "Ivo Silva 😎");
  const url = new URL(withIdentity("https://painel.exemplo/api/chatbot/t/TOKEN", who));
  assert.equal(url.searchParams.get("name"), "Ivo Silva 😎");
  assert.equal(url.searchParams.get("nome"), "Ivo Silva 😎");
  assert.equal(url.searchParams.get("phone"), "5585988220145");
  assert.equal(chatbotIdentity({ name: "Teste DeltaTV" }).name, undefined);
  assert.equal(chatbotIdentity({ name: "x".repeat(100) }).name.length, 60);
});
