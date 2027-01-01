/*
 * Manda o backup para o Google Drive sem conta no Google Cloud: quem grava é um script do Apps Script publicado na conta Google do dono.
 * O servidor só conhece o endereço do script e a chave que vai dentro dele; não recebe acesso ao Drive.
 */
import { BackupError } from "./backup.file.js";
import { sendParts } from "./backup.parts.js";

const MB = 1024 * 1024; const SIZES = [10 * MB, 4 * MB]; // o Apps Script estoura a memória com envios grandes
export const DRIVE_URL = /^https:\/\/script\.google\.com\/(a\/macros\/[a-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{20,200}\/exec$/;
export const DRIVE_FOLDER = "Backups DeltaTV"; const KEEP_DAYS = 30;
const fail = (code, message) => new BackupError(code, message);
const PUBLISH = "Publique de novo com \"Quem pode acessar: Qualquer pessoa\" e cole o endereço novo.";

/** O código que a pessoa cola no script.google.com. A chave é só letras e números, então entra direto no texto. */
export const driveScript = (key) => `// Backup do DeltaTV no seu Google Drive.
// Cole tudo, sem mudar nada. A chave abaixo é secreta: não mande este código para ninguém.
const CHAVE = "${key}";
const PASTA = "${DRIVE_FOLDER}";
const GUARDAR_DIAS = ${KEEP_DAYS};

function doGet() {
  return ContentService.createTextOutput("Tudo certo. Copie este endereço e cole na tela de backup do DeltaTV.");
}

function doPost(e) {
  let resposta;
  try {
    resposta = receber(JSON.parse(e.postData.contents));
  } catch (erro) {
    resposta = { ok: false, erro: String((erro && erro.message) || erro) };
  }
  return ContentService.createTextOutput(JSON.stringify(resposta)).setMimeType(ContentService.MimeType.JSON);
}

function receber(p) {
  if (p.chave !== CHAVE) return { ok: false, codigo: "CHAVE" };
  const pasta = abrirPasta();
  if (p.teste) return { ok: true, pasta: PASTA };
  // Envio repetido do mesmo backup: o anterior sai, para não ficar parte sobrando.
  if (p.parte === 1) limpar(pasta, (arquivo) => arquivo.getName().indexOf(p.base) === 0);
  const arquivo = pasta.createFile(Utilities.newBlob(Utilities.base64Decode(p.dados), "application/octet-stream", p.nome));
  if (arquivo.getSize() !== p.tamanho) {
    arquivo.setTrashed(true);
    return { ok: false, erro: "O arquivo chegou incompleto" };
  }
  if (p.parte === p.partes) {
    const limite = Date.now() - GUARDAR_DIAS * 24 * 60 * 60 * 1000;
    limpar(pasta, (antigo) => antigo.getName().indexOf("deltatv-") === 0 && antigo.getDateCreated().getTime() < limite);
  }
  return { ok: true };
}

function limpar(pasta, escolher) {
  const arquivos = pasta.getFiles();
  while (arquivos.hasNext()) {
    const arquivo = arquivos.next();
    if (escolher(arquivo)) arquivo.setTrashed(true);
  }
}

// Só mexe na pasta que ele mesmo criou.
function abrirPasta() {
  const memoria = PropertiesService.getScriptProperties();
  const id = memoria.getProperty("pasta");
  if (id) {
    try {
      const pasta = DriveApp.getFolderById(id);
      if (!pasta.isTrashed()) return pasta;
    } catch (erro) { /* apagada: cria outra */ }
  }
  const nova = DriveApp.createFolder(PASTA);
  memoria.setProperty("pasta", nova.getId());
  return nova;
}
`;

/** O Google responde ao POST com um desvio: a resposta do script é lida com um GET em script.googleusercontent.com. */
async function call(url, body) {
  if (!DRIVE_URL.test(url)) throw fail("DRIVE_URL", "O endereço do script está errado. Ele começa com https://script.google.com/macros/s/ e termina com /exec.");
  let r; let text;
  try {
    const signal = AbortSignal.timeout(330_000); r = await fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
    for (let hop = 0; hop < 3 && r.status >= 300 && r.status < 400; hop += 1) {
      const to = new URL(r.headers.get("location") || "", url); await r.body?.cancel().catch(() => {});
      if (to.protocol !== "https:" || to.hostname !== "script.googleusercontent.com") throw fail("DRIVE_ACCESS", `O Google pediu login para abrir o script. ${PUBLISH}`);
      r = await fetch(to, { redirect: "manual", signal });
    }
    text = await r.text();
  } catch (e) { if (e instanceof BackupError) throw e; throw fail("DRIVE_NETWORK", e.name === "TimeoutError" ? "O Google demorou demais para responder." : "Não deu para falar com o Google agora."); }
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (data?.ok) return data;
  if (data?.codigo === "CHAVE") throw fail("DRIVE_KEY", "O script está com uma chave antiga. Copie o código de novo, cole no script e publique uma nova implantação.");
  if (data?.erro) { const why = String(data.erro).replace(/\s+/g, " ").slice(0, 200); throw fail(/permiss/i.test(why) ? "DRIVE_ACCESS" : /quota|armazenamento|storage|space/i.test(why) ? "DRIVE_FULL" : "DRIVE_SCRIPT", `O Google recusou: ${why}`); }
  if ([401, 403, 404].includes(r.status) || /accounts\.google\.com|ServiceLogin/.test(text)) throw fail("DRIVE_ACCESS", `O Google não deixou abrir o script. ${PUBLISH}`);
  throw fail("DRIVE_SCRIPT", `O script do Google não respondeu como esperado (código ${r.status}).`);
}

export const testDrive = ({ url, key }) => call(url, { chave: key, teste: true });
export const driveBackup = (file, { url, key, onStep = () => {}, sizes = SIZES }) => sendParts(file, {
  sizes, max: 60, tooBig: (e) => e.code === "DRIVE_SCRIPT", // memória ou tempo estourado no Google: tenta com partes menores
  sendOne: async ({ content, base, name, number, parts }) => {
    onStep(parts > 1 ? `Enviando ao Google Drive, parte ${number} de ${parts}` : "Enviando ao Google Drive");
    await call(url, { chave: key, base, nome: name, parte: number, partes: parts, tamanho: content.length, dados: content.toString("base64") });
  },
});
