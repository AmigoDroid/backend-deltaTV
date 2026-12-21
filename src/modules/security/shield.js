/*
 * Escudo da API: detecta ataques pelo comportamento de cada IP e bloqueia automaticamente.
 * O Superadmin vê, desbloqueia, bloqueia à mão e libera IPs de confiança (painel admin → Segurança).
 *
 * Regras de ouro (para nunca derrubar clientes):
 *  - As rotas dos aparelhos (apps das TVs, reprodução, espelho Xtream, MSX, downloads de APK) NUNCA são bloqueadas
 *    nem contam para a detecção: muitas TVs dividem o mesmo IP (CGNAT) e cada uma já tem o seu limitador por token.
 *  - IPs locais/privados, a lista de confiança e os IPs de onde o Superadmin/suporte usou o painel (30 dias) nunca são bloqueados.
 *  - SECURITY_SHIELD=off desliga tudo; o bloqueio automático também pode ser desligado no painel (fica só "observando").
 *  - Cada bloqueio automático expira sozinho. Reincidentes (7 dias) ficam o dobro do tempo, até 7 dias.
 */
import net from "node:net";
import { QueryTypes } from "sequelize";
import { sequelize } from "../../db/sequelize.js";

const OFF = /^(0|off|false|no)$/i.test(process.env.SECURITY_SHIELD ?? "");
const MIN = 60_000;
const HOUR = 60 * MIN;

// Regras de detecção. window e limit: "limit ocorrências em window"; block: duração do 1º bloqueio.
export const RULES = {
  scan: { label: "Varredura de vulnerabilidades", window: 10 * MIN, limit: 6, block: 24 * HOUR },
  login: { label: "Força bruta no login", window: 15 * MIN, limit: 20, block: 1 * HOUR },
  token: { label: "Tentativas de adivinhar convite/código", window: 15 * MIN, limit: 25, block: 1 * HOUR },
  notfound: { label: "Muitas rotas inexistentes", window: 5 * MIN, limit: 150, block: 30 * MIN },
  ratelimit: { label: "Ignorando o limite de requisições", window: 5 * MIN, limit: 200, block: 30 * MIN },
  flood: { label: "Enxurrada de requisições", window: 1 * MIN, limit: 3000, block: 15 * MIN },
};
const MAX_BLOCK = 7 * 24 * HOUR;
const TRUST_DAYS = 30;

// Caminhos que só robôs de ataque procuram (o backend não tem nada disso). Os do Xtream (player_api.php, get.php,
// xmltv.php) são legítimos e ficam de fora.
const SCAN_RE = new RegExp([
  String.raw`/\.(env|git|svn|hg|aws|ssh|docker|vscode|idea|htaccess|htpasswd|DS_Store)(\b|/|$)`,
  String.raw`/(wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|wordpress)`,
  String.raw`/(phpmyadmin|pma|myadmin|adminer|phpinfo|server-status|server-info)`,
  String.raw`/(cgi-bin|boaform|HNAP1|GponForm|setup\.cgi|shell|cmd\.exe|bin/sh|etc/passwd|win\.ini)`,
  String.raw`/(vendor/phpunit|actuator|solr/|jenkins|manager/html|console/|_ignition|telescope|debug/default)`,
  String.raw`\.(asp|aspx|jsp|cgi|bak|old|sql|swp|ini|config|yml|yaml|tar|gz|zip|7z|rar)$`,
  String.raw`(\.\./|%2e%2e|%252e|<script|union(\s|%20|\+)+select|/etc/shadow)`,
].join("|"), "i");
const LEGIT_PHP = /^\/(player_api|get|xmltv)\.php$/i;
const isScanPath = (p) => !LEGIT_PHP.test(p) && (SCAN_RE.test(p) || (/\.php\d?$/i.test(p)));

const LOGIN_PATHS = new Set(["/api/v1/auth/login", "/api/v1/auth/admin/login", "/api/v1/device-access/login"]);
const TOKEN_RE = /^\/api\/v1\/(auth\/[\w-]*invite(\/[\w-]+)*\/(verify|complete|register)|auth\/password-reset\/complete|auth\/revenda-pro\/invite\/(verify|register)|revenda-pro\/pair\/resolve)$/;

// Rotas dos aparelhos: sempre passam (nem bloqueio, nem contagem).
const DEVICE_RE = /^\/(api\/v1\/(play|client|msx|player-apps|whatsapp\/(webhook|pix))(\/|$)|(dl|loja-dl|loja-arquivos|hls|live|movie|series|pair|msx)(\/|$)|(player_api|get|xmltv)\.php$|health$|$)/;
const JWT_SEG = /^\/[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\//;
const STATIC_FILE = /^\/[\w.-]+\.(html|js|css|json|png|jpg|svg|ico|webp|woff2?)$/i;
export function isDeviceLane(path) {
  return DEVICE_RE.test(path) || JWT_SEG.test(path) || (STATIC_FILE.test(path) && !isScanPath(path));
}

const PRIVATE = new net.BlockList();
for (const [a, p] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16]]) PRIVATE.addSubnet(a, p, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");
PRIVATE.addAddress("::1", "ipv6");

export function normalizeIp(raw) {
  const ip = String(raw || "").trim().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  return net.isIP(ip) ? ip : "";
}
const family = (ip) => (net.isIPv6(ip) ? "ipv6" : "ipv4");
export const isPrivateIp = (ip) => !ip || PRIVATE.check(ip, family(ip));

// IPv6: quem ataca troca de endereço dentro da mesma /64, então o bloqueio automático vale para a /64 inteira.
export function blockTarget(ip) {
  if (!net.isIPv6(ip)) return ip;
  const full = expandV6(ip);
  return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
function expandV6(ip) {
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
}

// Aceita "1.2.3.4", "2001:db8::1", "1.2.3.0/24" ou "2001:db8::/48". Devolve {addr, prefix, type} ou null.
export function parseTarget(value) {
  const text = String(value || "").trim();
  const [addrRaw, prefixRaw] = text.split("/");
  const addr = normalizeIp(addrRaw);
  if (!addr) return null;
  const type = family(addr);
  const max = type === "ipv6" ? 128 : 32;
  if (prefixRaw === undefined) return { addr, prefix: max, type, text: addr };
  if (!/^\d{1,3}$/.test(prefixRaw)) return null;
  const prefix = Number(prefixRaw);
  if (prefix < (type === "ipv6" ? 32 : 8) || prefix > max) return null; // nada de bloquear "meia internet"
  return { addr, prefix, type, text: prefix === max ? addr : `${addr}/${prefix}` };
}
function addTo(list, target) {
  const t = parseTarget(target);
  if (!t) return;
  if (t.prefix === (t.type === "ipv6" ? 128 : 32)) list.addAddress(t.addr, t.type);
  else list.addSubnet(t.addr, t.prefix, t.type);
}

// ---------------------------------------------------------------- estado em memória
const state = {
  loaded: false,
  dbOk: true,
  autoBlock: true,
  blocks: [], // ativos: {id, ip, reason, expiresAt}
  blockList: new net.BlockList(),
  allow: [],
  allowList: new net.BlockList(),
  trusted: new Map(), // ip -> timestamp (Superadmin/suporte usou o painel daqui)
  trustedDirty: false,
  pending: new Set(), // alvos sendo bloqueados agora (evita bloqueio duplicado)
};
const counters = new Map(); // `${rule}|${ip}` -> {start, cur, prev}
const suspects = new Map(); // ip -> {ip, counts:{}, lastAt, lastPath, wouldBlock}

function rebuildBlocks() {
  const list = new net.BlockList();
  for (const b of state.blocks) addTo(list, b.ip);
  state.blockList = list;
}
function rebuildAllow() {
  const list = new net.BlockList();
  for (const a of state.allow) addTo(list, a.cidr);
  state.allowList = list;
}

export function findActiveBlock(ip) {
  if (!ip || !state.blocks.length) return null;
  const now = Date.now();
  if (!state.blockList.check(ip, family(ip))) return null;
  const hit = state.blocks.find((b) => b.expiresAt > now && matches(b.ip, ip));
  return hit || null;
}
function matches(target, ip) {
  const l = new net.BlockList();
  addTo(l, target);
  return l.check(ip, family(ip));
}
const isAllowed = (ip) => state.allow.length > 0 && state.allowList.check(ip, family(ip));
function isTrusted(ip) {
  const t = state.trusted.get(ip);
  return !!t && Date.now() - t < TRUST_DAYS * 24 * HOUR;
}
export const isProtectedIp = (ip) => isPrivateIp(ip) || isAllowed(ip) || isTrusted(ip);

// Contador de janela deslizante (aproximação com duas janelas fixas): memória constante por IP.
function bump(rule, ip) {
  const { window } = RULES[rule];
  const key = `${rule}|${ip}`;
  const now = Date.now();
  let c = counters.get(key);
  if (!c) {
    if (counters.size > 200_000) trimMap(counters, 20_000);
    c = { start: now, cur: 0, prev: 0 };
    counters.set(key, c);
  }
  const elapsed = now - c.start;
  if (elapsed >= 2 * window) { c.start = now; c.cur = 0; c.prev = 0; }
  else if (elapsed >= window) { c.start += window; c.prev = c.cur; c.cur = 0; }
  c.cur += 1;
  const frac = Math.min(1, (now - c.start) / window);
  return Math.round(c.cur + c.prev * (1 - frac));
}
function trimMap(map, n) {
  let i = 0;
  for (const k of map.keys()) { if (i++ >= n) break; map.delete(k); }
}
const maskPath = (p) => p.replace(/[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, ":token").slice(0, 120);

function noteSuspect(ip, rule, count, path) {
  let s = suspects.get(ip);
  if (!s) {
    if (suspects.size > 2000) trimMap(suspects, 200);
    s = { ip, counts: {}, firstAt: Date.now(), lastAt: 0, lastPath: "", wouldBlock: null };
    suspects.set(ip, s);
  }
  s.counts[rule] = Math.max(s.counts[rule] || 0, count);
  s.lastAt = Date.now();
  s.lastPath = maskPath(path);
  return s;
}

// ---------------------------------------------------------------- observação das respostas
function observe(req, res, ip, path) {
  const role = req.impersonator ? "superadmin" : req.user?.role;
  if ((role === "superadmin" || role === "support") && res.statusCode < 400) trust(ip);
  if (isProtectedIp(ip) || findActiveBlock(ip)) return;
  const status = res.statusCode;
  const fire = (rule) => {
    const count = bump(rule, ip);
    const r = RULES[rule];
    if (count >= Math.ceil(r.limit / 3)) noteSuspect(ip, rule, count, path);
    if (count >= r.limit) void autoBlock(ip, rule, count, path);
  };
  fire("flood");
  if (isScanPath(path)) fire("scan");
  if (req.method === "POST" && LOGIN_PATHS.has(path) && [400, 401, 403, 423, 429].includes(status)) fire("login");
  if (TOKEN_RE.test(path) && [400, 401, 403, 404, 410, 429].includes(status)) fire("token");
  if (status === 404 && path.startsWith("/api/")) fire("notfound");
  if (status === 429 && !/\/auth\/refresh$/.test(path)) fire("ratelimit");
}

function trust(ip) {
  if (!ip || isPrivateIp(ip)) return;
  const prev = state.trusted.get(ip) || 0;
  state.trusted.set(ip, Date.now());
  if (Date.now() - prev > HOUR) { state.trustedDirty = true; void saveTrusted(); }
}

async function autoBlock(ip, rule, count, path) {
  const target = blockTarget(ip);
  if (state.pending.has(target) || findActiveBlock(ip)) return;
  const r = RULES[rule];
  const suspect = noteSuspect(ip, rule, count, path);
  if (!state.autoBlock) { suspect.wouldBlock = { rule, at: Date.now() }; return; }
  state.pending.add(target);
  try {
    const [{ prior }] = await sequelize.query(
      `SELECT count(*)::int AS prior FROM security_blocks WHERE ip=:target AND source='auto' AND created_at > now() - interval '7 days'`,
      { replacements: { target }, type: QueryTypes.SELECT });
    const ms = Math.min(MAX_BLOCK, r.block * 2 ** prior);
    const details = { rule, label: r.label, count, window: r.window / MIN, lastPath: maskPath(path), sourceIp: ip, repeat: prior };
    const [row] = await sequelize.query(
      `INSERT INTO security_blocks (ip, reason, details, source, hits, expires_at)
       VALUES (:target, :rule, CAST(:details AS jsonb), 'auto', :count, now() + (:ms || ' milliseconds')::interval)
       RETURNING id, ip, reason, expires_at AS "expiresAt"`,
      { replacements: { target, rule, details: JSON.stringify(details), count, ms: String(ms) }, type: QueryTypes.SELECT });
    state.blocks.push({ ...row, expiresAt: new Date(row.expiresAt).getTime() });
    rebuildBlocks();
    console.warn(`[escudo] IP ${target} bloqueado por ${Math.round(ms / MIN)} min: ${r.label} (${count} em ${r.window / MIN} min, último caminho ${maskPath(path)})`);
  } catch (err) {
    // Sem a tabela (migração ainda não rodou) ou banco fora: bloqueia só em memória por 15 min.
    state.dbOk = false;
    state.blocks.push({ id: null, ip: target, reason: rule, expiresAt: Date.now() + 15 * MIN, memoryOnly: true });
    rebuildBlocks();
    console.warn(`[escudo] IP ${target} bloqueado só em memória (${err?.name || "erro"}): ${r.label}`);
  } finally {
    state.pending.delete(target);
  }
}

async function saveTrusted() {
  if (!state.trustedDirty) return;
  state.trustedDirty = false;
  const cutoff = Date.now() - TRUST_DAYS * 24 * HOUR;
  const value = Object.fromEntries([...state.trusted].filter(([, t]) => t > cutoff).slice(-200).map(([ip, t]) => [ip, new Date(t).toISOString()]));
  try {
    await sequelize.query(
      `INSERT INTO security_settings (key, value, updated_at) VALUES ('trusted_ips', CAST(:v AS jsonb), now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      { replacements: { v: JSON.stringify(value) } });
  } catch { /* tabela ausente: fica só em memória */ }
}

// ---------------------------------------------------------------- recarga (outras instâncias, expiração, painel)
export async function reloadShield() {
  try {
    const [blocks, allow, settings] = await Promise.all([
      sequelize.query(`SELECT id, ip, reason, expires_at AS "expiresAt" FROM security_blocks WHERE unblocked_at IS NULL AND expires_at > now()`, { type: QueryTypes.SELECT }),
      sequelize.query(`SELECT id, cidr FROM security_allowlist`, { type: QueryTypes.SELECT }),
      sequelize.query(`SELECT key, value FROM security_settings`, { type: QueryTypes.SELECT }),
    ]);
    const memoryOnly = state.blocks.filter((b) => b.memoryOnly && b.expiresAt > Date.now());
    state.blocks = [...blocks.map((b) => ({ ...b, expiresAt: new Date(b.expiresAt).getTime() })), ...memoryOnly];
    state.allow = allow;
    const map = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    state.autoBlock = map.auto_block !== false;
    for (const [ip, at] of Object.entries(map.trusted_ips || {})) {
      const t = new Date(at).getTime();
      if (t > (state.trusted.get(ip) || 0)) state.trusted.set(ip, t);
    }
    state.dbOk = true;
  } catch {
    state.dbOk = false;
    state.blocks = state.blocks.filter((b) => b.expiresAt > Date.now());
  }
  rebuildBlocks();
  rebuildAllow();
  state.loaded = true;
}

let timer = null;
function startReload() {
  if (timer || OFF) return;
  void reloadShield();
  timer = setInterval(() => {
    void reloadShield();
    // limpa contadores velhos
    const now = Date.now();
    for (const [k, c] of counters) if (now - c.start > 2 * RULES[k.split("|")[0]].window) counters.delete(k);
    for (const [ip, s] of suspects) if (now - s.lastAt > 6 * HOUR) suspects.delete(ip);
  }, 30_000);
  timer.unref?.();
}

// ---------------------------------------------------------------- middleware
export function securityShield() {
  startReload();
  return function shield(req, res, next) {
    if (OFF) return next();
    const path = req.path;
    if (isDeviceLane(path)) return next();
    const ip = normalizeIp(req.ip);
    const block = !isProtectedIp(ip) && findActiveBlock(ip);
    if (block) {
      res.set("Retry-After", String(Math.max(60, Math.round((block.expiresAt - Date.now()) / 1000))));
      res.set("Cache-Control", "no-store");
      return res.status(403).json({
        code: "IP_BLOCKED",
        message: "Acesso temporariamente bloqueado por atividade suspeita. Se for um engano, fale com o suporte DeltaTV.",
        requestId: req.id,
      });
    }
    res.on("finish", () => { try { observe(req, res, ip, path); } catch { /* nunca derruba a requisição */ } });
    next();
  };
}

// ---------------------------------------------------------------- usado pelas rotas do painel
export function shieldSnapshot() {
  const now = Date.now();
  return {
    envDisabled: OFF,
    autoBlock: state.autoBlock,
    dbOk: state.dbOk,
    rules: Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, { label: r.label, limit: r.limit, windowMin: r.window / MIN, blockMin: r.block / MIN }])),
    suspects: [...suspects.values()].filter((s) => now - s.lastAt < 6 * HOUR).sort((a, b) => b.lastAt - a.lastAt).slice(0, 50)
      .map((s) => ({ ...s, blocked: !!findActiveBlock(s.ip), protected: isProtectedIp(s.ip), lastAt: new Date(s.lastAt).toISOString(), firstAt: new Date(s.firstAt).toISOString() })),
    trusted: [...state.trusted].filter(([, t]) => now - t < TRUST_DAYS * 24 * HOUR).sort((a, b) => b[1] - a[1]).slice(0, 30)
      .map(([ip, t]) => ({ ip, lastSeen: new Date(t).toISOString() })),
  };
}
// Ao desbloquear: zera os contadores dos IPs cobertos, senão o próximo acesso bloquearia de novo na hora.
export function forgetTarget(target) {
  const t = parseTarget(target);
  if (!t) return;
  const covered = (ip) => { try { return matches(t.text, ip); } catch { return false; } };
  for (const k of [...counters.keys()]) if (covered(k.slice(k.indexOf("|") + 1))) counters.delete(k);
  for (const ip of [...suspects.keys()]) if (covered(ip)) suspects.delete(ip);
}
export const _test = { state, counters, suspects, observe, bump };
