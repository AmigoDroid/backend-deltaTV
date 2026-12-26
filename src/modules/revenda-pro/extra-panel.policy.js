/** Contas do painel IPTV extra. Sem banco. Datas sempre no horário de Brasília; o painel vale até o fim do dia do vencimento. */
const DAY = 86_400_000;
export const NOTICE_DAYS = 10; // a primeira cobrança nunca vence antes disto
const ymdOf = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
export const endOfDay = (ymd) => new Date(`${ymd}T23:59:59-03:00`);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const withDay = (ymd, day, plus = 0) => { const [y, m] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + plus, day)).toISOString().slice(0, 10); };

/** Próximo dia `dueDay` (1 a 28) com pelo menos `min` dias de distância. */
export function nextDue(from, dueDay, min = NOTICE_DAYS) {
  const start = ymdOf(from);
  let plus = 0;
  while (daysBetween(start, withDay(start, dueDay, plus)) < min) plus += 1;
  return withDay(start, dueDay, plus);
}

/**
 * Quanto custa e até quando vale pagar `months` meses. Painel em dia (ou na tolerância) segue do vencimento dele; painel novo ou
 * pausado começa hoje. O primeiro período vai até o dia de vencimento da rede e é proporcional; os outros são meses cheios.
 */
export function quote({ until = null, active = false, dueDay, priceCents, months }, now = new Date()) {
  const base = active && until ? new Date(until) : now;
  const start = ymdOf(base);
  if (active && until && Number(start.slice(8)) === dueDay) return { amountCents: priceCents * months, until: endOfDay(withDay(start, dueDay, months)), days: null };
  const first = nextDue(base, dueDay), days = daysBetween(start, first);
  return { amountCents: Math.max(100, Math.round(priceCents * days / 30) + priceCents * (months - 1)), until: endOfDay(withDay(first, dueDay, months - 1)), days };
}

/** included | free | pending (nunca pago) | active | late (na tolerância) | suspended */
export function extraState({ index, exempt, charging, pending, until, graceDays }, now = new Date()) {
  if (index === 0) return "included";
  if (exempt || !charging) return "free";
  if (pending) return "pending";
  if (new Date(until) > now) return "active";
  return new Date(new Date(until).getTime() + graceDays * DAY) > now ? "late" : "suspended";
}
export const isUsable = (state) => !["pending", "suspended"].includes(state);
