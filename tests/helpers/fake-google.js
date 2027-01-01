import fs from "node:fs"; import path from "node:path"; import vm from "node:vm";
/**
 * Google de mentira: executa o MESMO código que a pessoa cola no Apps Script, com um Drive que é uma pasta no disco,
 * e responde como o Google responde (POST → desvio 302 → GET com o resultado; envio inteiro em pedaços com 308 e Range).
 * `mode()` simula os problemas de verdade; `api()` diz se o serviço Drive API está ligado; `put()` estraga a resposta de um pedaço.
 */
export function fakeGoogle({ code, dir, mode = () => "ok", limit = () => Infinity, api = () => true, put = () => null, scopes = () => ({ rede: true, drive: true }) }) {
  fs.mkdirSync(dir, { recursive: true }); const props = new Map(); const byId = new Map(); const answers = new Map(); const sessions = new Map(); const log = []; const said = []; let n = 0;
  const iterate = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; }; const alive = (x) => !x.trashed;
  const file = (parent, name, bytes) => { const id = `arquivo${++n}`; const to = path.join(parent.dir, name); fs.writeFileSync(to, bytes); const f = { id, trashed: false, created: new Date(), path: to, getId: () => id, getName: () => name, getSize: () => bytes.length, isTrashed: () => f.trashed, getDateCreated: () => f.created, setTrashed: () => { f.trashed = true; if (!parent.files.some((x) => x !== f && !x.trashed && x.getName() === name)) fs.rmSync(to, { force: true }); } }; parent.files.push(f); byId.set(id, f); return f; };
  const folder = (parentDir, name) => {
    const id = `pasta${++n}`; const at = path.join(parentDir, name); fs.mkdirSync(at, { recursive: true });
    const d = { id, dir: at, trashed: false, created: new Date(), files: [], folders: [], getId: () => id, getName: () => name, isTrashed: () => d.trashed, getDateCreated: () => d.created, setTrashed: () => { d.trashed = true; fs.rmSync(at, { recursive: true, force: true }); },
      getFiles: () => iterate(d.files.filter(alive)), getFolders: () => iterate(d.folders.filter(alive)), getFoldersByName: (x) => iterate(d.folders.filter((y) => y.getName() === x)), createFolder: (x) => { const y = folder(at, x); d.folders.push(y); return y; }, createFile: (blob) => file(d, blob.name, Buffer.from(blob.bytes)) };
    byId.set(id, d); return d;
  };
  const roots = []; const get = (id) => { if (!scopes().drive) throw new Error("You do not have permission to call DriveApp.getFolderById."); if (!byId.has(id)) throw new Error("não encontrado"); return byId.get(id); };
  const answer = (status, text, headers = {}) => ({ getResponseCode: () => status, getContentText: () => text, getHeaders: () => headers });
  const open = (url, o) => {
    if (url !== "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id" || o.method !== "post" || o.headers.Authorization !== "Bearer token-do-dono") return answer(400, "pedido errado");
    if (!api()) return answer(403, '{"error":{"code":403,"message":"Google Drive API has not been used in project 1 before or it is disabled."}}');
    const meta = JSON.parse(o.payload); const key = `s${++n}`; sessions.set(key, { meta, total: Number(o.headers["X-Upload-Content-Length"]), got: Buffer.alloc(0) }); return answer(200, "", { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${key}` });
  };
  const sandbox = () => vm.createContext({
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (text) => ({ text, setMimeType() { return this; } }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    Utilities: { base64Decode: (t) => new Int8Array(Buffer.from(t, "base64")), newBlob: (bytes, type, name) => ({ bytes, type, name }) },
    console: { log: (x) => said.push(x) }, HtmlService: { createHtmlOutput: (text) => ({ text, setTitle() { return this; } }) },
    ScriptApp: { AuthMode: { FULL: "FULL" }, getAuthorizationInfo: () => ({ getAuthorizationUrl: () => (scopes().rede && scopes().drive ? null : "https://script.google.com/macros/d/x/auth?a=1&b=\"2") }), getOAuthToken: () => "token-do-dono", requireAllScopes: (m) => { if (m !== "FULL") throw new Error("modo errado"); if (!scopes().rede || !scopes().drive) throw new Error("PEDIDO DE AUTORIZAÇÃO"); } },
    UrlFetchApp: { fetch: (...a) => { if (!scopes().rede) throw new Error("Você não tem permissão para chamar UrlFetchApp.fetch. Permissões necessárias: https://www.googleapis.com/auth/script.external_request."); return open(...a); } },
    DriveApp: { getFolderById: get, getFileById: get, createFolder: (name) => { if (!scopes().drive) throw new Error("You do not have permission to call DriveApp.createFolder."); const d = folder(dir, name); roots.push(d); return d; } },
  });
  const html = (status, text) => new Response(`<!doctype html><title>${text}</title>`, { status, headers: { "content-type": "text/html" } }); const go = (to) => new Response(null, { status: 302, headers: { location: to } });
  const receive = (u, init) => {
    const s = sessions.get(u.searchParams.get("upload_id")); if (!s) return html(404, "sessão vencida"); const [, from, to, total] = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(init.headers["Content-Range"]); const so = () => new Response(null, { status: 308, headers: s.got.length ? { range: `bytes=0-${s.got.length - 1}` } : {} });
    if (Number(total) !== s.total) return html(400, "tamanho errado");
    if (from !== undefined) {
      if (Number(from) !== s.got.length || Number(to) - Number(from) + 1 !== init.body.length) return html(400, "pedaço fora do lugar"); if (Number(to) + 1 < s.total && init.body.length % (256 * 1024)) return html(400, "pedaço que não é múltiplo de 256 KB");
      const trouble = put(s); if (trouble === "caiu") throw new TypeError("fetch failed"); if (trouble === "503") return html(503, "ocupado"); if (trouble === "cheio") return new Response('{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}', { status: 403 });
      s.got = Buffer.concat([s.got, trouble === "metade" ? init.body.subarray(0, Math.floor(init.body.length / 2)) : init.body]); if (trouble === "gravou-e-caiu") throw new TypeError("fetch failed");
    }
    if (s.got.length < s.total) return so(); s.id ||= file(get(s.meta.parents[0]), s.meta.name, s.got).id; return new Response(JSON.stringify({ id: s.id }), { status: 200 });
  };
  const fetch = async (url, init = {}) => {
    const u = new URL(url); if (u.hostname === "www.googleapis.com") return receive(u, init);
    if (u.hostname === "script.googleusercontent.com") return init.method && init.method !== "GET" ? html(405, "Método") : new Response(answers.get(u.searchParams.get("user_content_key")), { status: 200, headers: { "content-type": "application/json" } });
    if (init.redirect !== "manual") throw new Error("o desvio precisa ser conferido"); const m = mode(); log.push({ size: init.body?.length, mode: m });
    if (m === "offline") throw new TypeError("fetch failed"); if (m === "login") return go("https://accounts.google.com/ServiceLogin?continue=x"); if (m === "apagado") return html(404, "Página não encontrada"); if (init.body.length > limit()) return html(200, "Exceeded memory limit");
    const ctx = sandbox(); vm.runInContext(code(), ctx);
    if (m === "cheio") ctx.DriveApp.createFolder = () => { throw new Error("A cota de armazenamento do Drive foi excedida"); };
    if (m === "sem-permissao") ctx.DriveApp.createFolder = ctx.DriveApp.getFolderById = () => { throw new Error("Você não tem permissão para chamar DriveApp.createFolder"); };
    const key = String(answers.size + 1); answers.set(key, ctx.doPost({ postData: { contents: init.body } }).text); return go(`https://script.googleusercontent.com/macros/echo?user_content_key=${key}`);
  };
  /** O que a pessoa vê na pasta: caminho → arquivo. */
  const tree = () => roots.filter(alive).flatMap((d) => [...d.files.filter(alive).map((f) => f.getName()), ...d.folders.filter(alive).flatMap((x) => x.files.filter(alive).map((f) => `${x.getName()}/${f.getName()}`))]).sort();
  /** O botão Executar do editor do Google. */
  const run = (name) => { said.length = 0; const ctx = sandbox(); vm.runInContext(code(), ctx); vm.runInContext(`${name}()`, ctx); return said.join("\n"); };
  const page = () => { const ctx = sandbox(); vm.runInContext(code(), ctx); return ctx.doGet().text; };
  return { fetch, roots, props, log, tree, run, page, said };
}
