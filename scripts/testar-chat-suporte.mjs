/** Confere a ligação com o DeltaChat: node scripts/testar-chat-suporte.mjs (na pasta do backend). Não cria nada. */
import { env } from "../src/config/env.js";
import { chatProblem } from "../src/modules/revenda-pro/tickets.service.js";

const fail = (message) => { console.error(`FALHOU: ${message}`); process.exit(1); };
if (!env.deltaChatSecret) fail("falta DELTACHAT_SECRET (32 caracteres ou mais) no .env do backend.");
console.log(`Testando ${env.deltaChatUrl} ...`);
let response, data;
try {
  response = await fetch(`${env.deltaChatUrl}/api/integration/support`, { method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.deltaChatSecret}` }, body: "{}" });
  data = await response.json();
} catch { /* sem resposta ou resposta que não é do DeltaChat */ }
// Pedido vazio de propósito: com a chave certa o DeltaChat recusa só o conteúdo.
if (response?.status !== 400 || data?.error !== "Chamado inválido") fail(chatProblem(response?.status, data?.error));
console.log("OK: chat do suporte ligado. Reinicie o backend com pm2 --update-env se ainda não reiniciou.");
process.exit(0);
