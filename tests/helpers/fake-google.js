import fs from "node:fs"; import path from "node:path"; import vm from "node:vm";
/**
 * Google de mentira: executa o MESMO código que a pessoa cola no Apps Script, com um Drive que é uma pasta no disco,
 * e responde como o Google responde (POST → desvio 302 → GET com o resultado). `mode()` simula os problemas de verdade.
 */
export function fakeGoogle({ code, dir, mode = () => "ok", limit = () => Infinity }) {
  fs.mkdirSync(dir, { recursive: true }); const props = new Map(); const folders = new Map(); let n = 0; const answers = new Map(); const log = [];
  const iterate = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };
  const folder = (id, name) => {
    const files = [];
    const createFile = (blob) => {
      const to = path.join(dir, blob.name); fs.writeFileSync(to, Buffer.from(blob.bytes));
      const f = { trashed: false, created: new Date(), getName: () => blob.name, getSize: () => blob.bytes.length, getDateCreated: () => f.created, setTrashed: () => { f.trashed = true; if (!files.some((x) => x !== f && !x.trashed && x.getName() === blob.name)) fs.rmSync(to, { force: true }); } };
      files.push(f); return f;
    };
    return { getId: () => id, isTrashed: () => false, name, getFiles: () => iterate(files.filter((f) => !f.trashed)), createFile, files };
  };
  const sandbox = () => vm.createContext({
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (text) => ({ text, setMimeType() { return this; } }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    Utilities: { base64Decode: (t) => new Int8Array(Buffer.from(t, "base64")), newBlob: (bytes, type, name) => ({ bytes, type, name }) },
    DriveApp: { getFolderById: (id) => { if (!folders.has(id)) throw new Error("não encontrada"); return folders.get(id); }, createFolder: (name) => { const id = `pasta${++n}`; folders.set(id, folder(id, name)); return folders.get(id); } },
  });
  const html = (status, text) => new Response(`<!doctype html><title>${text}</title>`, { status, headers: { "content-type": "text/html" } }); const go = (to) => new Response(null, { status: 302, headers: { location: to } });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "script.googleusercontent.com") return init.method && init.method !== "GET" ? html(405, "Método") : new Response(answers.get(u.searchParams.get("user_content_key")), { status: 200, headers: { "content-type": "application/json" } });
    if (init.redirect !== "manual") throw new Error("o desvio precisa ser conferido"); const m = mode(); log.push({ size: init.body?.length, mode: m });
    if (m === "offline") throw new TypeError("fetch failed"); if (m === "login") return go("https://accounts.google.com/ServiceLogin?continue=x"); if (m === "apagado") return html(404, "Página não encontrada"); if (init.body.length > limit()) return html(200, "Exceeded memory limit");
    const ctx = sandbox(); vm.runInContext(code(), ctx);
    if (m === "cheio") ctx.DriveApp.createFolder = () => { throw new Error("A cota de armazenamento do Drive foi excedida"); };
    if (m === "sem-permissao") ctx.DriveApp.createFolder = ctx.DriveApp.getFolderById = () => { throw new Error("Você não tem permissão para chamar DriveApp.createFolder"); };
    const key = String(answers.size + 1); answers.set(key, ctx.doPost({ postData: { contents: init.body } }).text); return go(`https://script.googleusercontent.com/macros/echo?user_content_key=${key}`);
  };
  return { fetch, folders, props, log };
}
