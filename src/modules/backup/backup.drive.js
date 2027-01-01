/*
 * Manda o backup para o Google Drive sem conta no Google Cloud, por um script do Apps Script publicado na conta Google do dono.
 * O servidor só conhece o endereço do script e a chave que vai dentro dele; não recebe acesso ao Drive. A cada backup o script abre um
 * "envio" (um endereço do Google que só serve para aquele arquivo) e o servidor manda o arquivo inteiro para lá, na pasta do dia.
 * Com o script antigo, ou sem o serviço Drive API ligado nele, o backup ainda vai, mas dividido.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { BackupError } from "./backup.file.js";
import { sendParts } from "./backup.parts.js";

const MB = 1024 * 1024; const CHUNK = 8 * MB; // múltiplo de 256 KB, como o Google exige
const SIZES = [10 * MB, 4 * MB]; // só no modo dividido: o Apps Script estoura a memória com envios grandes
export const DRIVE_URL = /^https:\/\/script\.google\.com\/(a\/macros\/[a-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{20,200}\/exec$/;
export const DRIVE_FOLDER = "Backups DeltaTV"; const KEEP_DAYS = 30;
const fail = (code, message) => new BackupError(code, message);
const PERMISSION = "Falta dar uma permissão ao script. Abra o endereço dele no navegador, clique em Dar permissão e marque todas as caixinhas.";
const PUBLISH = "Publique de novo com \"Quem pode acessar: Qualquer pessoa\" e cole o endereço novo.";

/** O código que a pessoa cola no script.google.com. A chave é só letras e números, então entra direto no texto. */
export const driveScript = (key) => `// Backup do DeltaTV no seu Google Drive.
// Cole tudo, sem mudar nada. A chave abaixo é secreta: não mande este código para ninguém.
const CHAVE = "${key}";
const PASTA = "${DRIVE_FOLDER}";
const GUARDAR_DIAS = ${KEEP_DAYS};

// Abra o endereço do script no navegador: esta página diz se está tudo certo e, se faltar permissão, mostra o botão.
function doGet() {
  const s = situacao();
  const limpo = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const botao = s.link ? '<p><a class="b" target="_blank" href="' + limpo(s.link) + '">Dar permissão</a></p><p>Marque todas as caixinhas. Depois volte aqui e recarregue a página.</p>' : "";
  const textos = {
    ok: "<h1>TUDO CERTO</h1><p>Cole na tela de backup do DeltaTV o endereço que você copiou em Implantar.</p>",
    api: "<h1>Falta o Drive API</h1><p>No editor do script, em Serviços, clique no +, escolha Drive API e Adicionar. Espere um minuto e recarregue esta página.</p>",
    permissao: "<h1>Falta uma permissão</h1>" + (botao || "<p>No editor do script, publique outra Nova implantação e abra o endereço novo.</p>"),
    erro: "<h1>O Google recusou</h1>" + botao,
  };
  const detalhe = s.motivo ? "<p><small>" + limpo(s.motivo) + "</small></p>" : "";
  return HtmlService.createHtmlOutput("<style>body{font:18px/1.5 sans-serif;max-width:560px;margin:40px auto;padding:0 16px}.b{display:inline-block;background:#1a73e8;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none}small{color:#666}</style>" + textos[s.nome] + detalhe).setTitle("Backup DeltaTV");
}

// O mesmo teste, pelo botão Executar do editor.
function autorizar() {
  const s = situacao();
  if (s.nome === "ok") console.log("TUDO CERTO. Agora publique em Implantar e cole o endereço no painel.");
  else if (s.nome === "api") console.log("FALTA O DRIVE API: na lateral esquerda, em Serviços, clique no +, escolha Drive API e Adicionar. Depois execute de novo.");
  else console.log("FALTA PERMISSÃO. Abra este endereço no navegador, marque tudo e execute de novo: " + (s.link || "(sem endereço) " + s.motivo));
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
}

function situacao() {
  let link = null;
  try { link = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL).getAuthorizationUrl(); } catch (erro) { /* segue sem o botão */ }
  try {
    return { nome: abrirEnvio(abrirPasta(), "teste", 1) ? "ok" : "api" };
  } catch (erro) {
    const motivo = String((erro && erro.message) || erro);
    return { nome: /permiss|autoriza|authoriz/i.test(motivo) ? "permissao" : "erro", link: link, motivo: motivo };
  }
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
  if (p.teste) {
    const s = situacao();
    return { ok: true, versao: 2, inteiro: s.nome === "ok", falta: s.nome, motivo: s.motivo, link: s.link };
  }
  const dia = pastaDoDia(pasta, p.dia);

  // Arquivo inteiro: abre o envio e, no fim, confere e arruma a casa.
  if (p.acao === "inicio") {
    // Sem a permissão ou sem o Drive API, o painel manda em partes, para a mesma pasta do dia.
    const s = situacao();
    if (s.nome === "permissao" || s.nome === "api") return { ok: false, codigo: "API", falta: s.nome };
    return { ok: true, envio: abrirEnvio(dia, p.nome, p.tamanho) };
  }
  if (p.acao === "fim") {
    const novo = DriveApp.getFileById(p.id);
    if (novo.getSize() !== p.tamanho) {
      novo.setTrashed(true);
      return { ok: false, erro: "O arquivo chegou incompleto" };
    }
    // O mesmo backup enviado antes, inteiro ou em partes, sai: fica só este.
    const repetido = (arquivo) => arquivo.getName().indexOf(p.base) === 0 && arquivo.getId() !== p.id;
    limpar(dia.getFiles(), repetido);
    limpar(pasta.getFiles(), repetido);
    limparAntigos(pasta, dia);
    return { ok: true };
  }

  // Arquivo em partes: só quando o envio inteiro não está disponível.
  if (p.parte === 1) limpar(dia.getFiles(), (arquivo) => arquivo.getName().indexOf(p.base) === 0);
  const arquivo = dia.createFile(Utilities.newBlob(Utilities.base64Decode(p.dados), "application/octet-stream", p.nome));
  if (arquivo.getSize() !== p.tamanho) {
    arquivo.setTrashed(true);
    return { ok: false, erro: "O arquivo chegou incompleto" };
  }
  if (p.parte === p.partes) limparAntigos(pasta, dia);
  return { ok: true };
}

// Pede ao Drive um endereço que só serve para receber este arquivo. Precisa do serviço Drive API ligado.
function abrirEnvio(pasta, nome, tamanho) {
  const resposta = UrlFetchApp.fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id", {
    method: "post",
    contentType: "application/json; charset=UTF-8",
    headers: {
      Authorization: "Bearer " + ScriptApp.getOAuthToken(),
      "X-Upload-Content-Type": "application/octet-stream",
      "X-Upload-Content-Length": String(tamanho),
    },
    payload: JSON.stringify({ name: nome, parents: [pasta.getId()] }),
    muteHttpExceptions: true,
  });
  const codigo = resposta.getResponseCode();
  const texto = resposta.getContentText();
  if (codigo === 403 && /has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(texto)) return null;
  if (codigo !== 200) throw new Error("Drive " + codigo + ": " + texto.slice(0, 150));
  const cabecalhos = resposta.getHeaders();
  return cabecalhos.Location || cabecalhos.location;
}

function pastaDoDia(pasta, dia) {
  const achadas = pasta.getFoldersByName(dia);
  while (achadas.hasNext()) {
    const achada = achadas.next();
    if (!achada.isTrashed()) return achada;
  }
  return pasta.createFolder(dia);
}

function limparAntigos(pasta, hoje) {
  const limite = Date.now() - GUARDAR_DIAS * 24 * 60 * 60 * 1000;
  limpar(pasta.getFolders(), (dia) => dia.getId() !== hoje.getId() && /^\\d{4}-\\d{2}-\\d{2}$/.test(dia.getName()) && dia.getDateCreated().getTime() < limite);
  limpar(pasta.getFiles(), (arquivo) => arquivo.getName().indexOf("deltatv-") === 0 && arquivo.getDateCreated().getTime() < limite);
}

function limpar(itens, escolher) {
  while (itens.hasNext()) {
    const item = itens.next();
    if (!item.isTrashed() && escolher(item)) item.setTrashed(true);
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
  if (data?.codigo === "API") throw data.falta === "permissao" ? fail("DRIVE_PERMISSION", PERMISSION) : fail("DRIVE_API", "Falta ligar o serviço Drive API no script.");
  if (data?.codigo === "CHAVE") throw fail("DRIVE_KEY", "O script está com uma chave antiga. Copie o código de novo, cole no script e publique uma nova implantação.");
  if (data?.erro) { const why = String(data.erro).replace(/\s+/g, " ").slice(0, 200); if (/permiss|autoriza|authoriz/i.test(why)) throw fail("DRIVE_PERMISSION", PERMISSION); throw fail( /quota|armazenamento|storage|space/i.test(why) ? "DRIVE_FULL" : "DRIVE_SCRIPT", `O Google recusou: ${why}`); }
  if ([401, 403, 404].includes(r.status) || /accounts\.google\.com|ServiceLogin/.test(text)) throw fail("DRIVE_ACCESS", `O Google não deixou abrir o script. ${PUBLISH}`);
  throw fail("DRIVE_SCRIPT", `O script do Google não respondeu como esperado (código ${r.status}).`);
}

/** Manda o arquivo inteiro para o endereço que o script abriu. Se a internet falhar, pergunta ao Google até onde chegou e continua dali. */
async function putWhole(session, file, total, onPercent) {
  let to; try { to = new URL(session); } catch { to = null; }
  if (to?.protocol !== "https:" || !/^([a-z0-9-]+\.)?googleapis\.com$/.test(to.hostname) || !to.pathname.startsWith("/upload/drive/")) throw fail("DRIVE_SCRIPT", "O script devolveu um endereço de envio estranho.");
  const fd = await fsp.open(file, "r"); let at = 0; let misses = 0; let ask = false;
  try {
    for (;;) {
      const size = ask ? 0 : Math.min(CHUNK, total - at); const body = Buffer.alloc(size);
      if (size) { const { bytesRead } = await fd.read(body, 0, size, at); if (bytesRead !== size) throw fail("BACKUP_CHANGED", "O arquivo do backup mudou no meio do envio."); }
      const r = await fetch(to, { method: "PUT", redirect: "manual", headers: { "Content-Range": ask ? `bytes */${total}` : `bytes ${at}-${at + size - 1}/${total}` }, body, signal: AbortSignal.timeout(300_000) }).catch(() => null);
      const text = r ? await r.text().catch(() => "") : "";
      if (r?.status === 200 || r?.status === 201) { let id; try { ({ id } = JSON.parse(text)); } catch { /* sem resposta útil */ } if (!id) throw fail("DRIVE_SCRIPT", "O Google recebeu o arquivo mas não confirmou."); return id; }
      if (r?.status === 308) { const next = Number(/-(\d+)$/.exec(r.headers.get("range") || "")?.[1] ?? -1) + 1; if (next > at) misses = 0; else misses += 1; at = next; ask = false; onPercent(Math.floor((at / total) * 100)); if (misses <= 8) continue; }
      else if (!r || r.status >= 500 || r.status === 429) { misses += 1; ask = true; }
      else throw fail(/storageQuota|quota/i.test(text) ? "DRIVE_FULL" : "DRIVE_SCRIPT", /storageQuota|quota/i.test(text) ? "O Google Drive está sem espaço." : `O Google recusou o arquivo (código ${r.status}).`);
      if (misses > 8) throw fail("DRIVE_NETWORK", "O envio ao Google parou no meio. Ele será tentado de novo."); await new Promise((ok) => setTimeout(ok, process.env.NODE_ENV === "test" ? 5 : 1500 * misses));
    }
  } finally { await fd.close(); }
}

/** Testa o endereço antes de ligar. `link`: a página do Google que dá a permissão que falta. `mode`: "whole" (arquivo inteiro), "api" (falta o serviço Drive API), "permission" (falta permissão) ou "old" (código antigo). Só "whole" vai inteiro; os outros vão em partes. */
export async function testDrive({ url, key }) { const r = await call(url, { chave: key, teste: true }); const mode = r.versao !== 2 ? "old" : r.inteiro ? "whole" : r.falta === "permissao" ? "permission" : "api"; return { mode, link: mode === "permission" && /^https:\/\/(script|accounts)\.google\.com\//.test(r.link) ? r.link : null }; }
export async function driveBackup(file, { url, key, onStep = () => {}, sizes = SIZES }) {
  const name = path.basename(file); const base = name.replace(/\.[a-z]+$/, ""); const day = /(\d{4}-\d\d-\d\d)/.exec(name)?.[1]; const total = (await fsp.stat(file)).size; const title = "Enviando ao Google Drive"; const common = { chave: key, base, nome: name, dia: day, tamanho: total };
  onStep(title, 0); let mode;
  try {
    const { envio } = await call(url, { ...common, acao: "inicio" }); const id = await putWhole(envio, file, total, (percent) => onStep(percent < 100 ? title : "Conferindo no Google Drive", percent));
    onStep("Conferindo no Google Drive", 100); await call(url, { ...common, acao: "fim", id }); return { parts: 1, size: total, mode: "whole" };
  } catch (e) { if (!["DRIVE_API", "DRIVE_SCRIPT", "DRIVE_PERMISSION"].includes(e.code)) throw e; mode = e.code === "DRIVE_API" ? "api" : e.code === "DRIVE_PERMISSION" ? "permission" : await testDrive({ url, key }).then((r) => r.mode, () => "old"); console.warn(`[backup] Drive: envio inteiro não deu (${e.message}); indo em partes`); }
  return { mode, ...await sendParts(file, {
    sizes, max: 60, tooBig: (e) => e.code === "DRIVE_SCRIPT", // memória ou tempo estourado no Google: tenta com partes menores
    sendOne: async ({ content, name: nome, number, parts }) => {
      onStep(parts > 1 ? `${title}, parte ${number} de ${parts}` : title, parts > 1 ? Math.round(((number - 1) / parts) * 100) : null);
      await call(url, { ...common, nome, parte: number, partes: parts, tamanho: content.length, dados: content.toString("base64") });
    },
  }) };
}
