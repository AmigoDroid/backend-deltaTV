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
