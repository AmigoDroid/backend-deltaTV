/*
 * InfinitePay — Checkout Integrado (https://www.infinitepay.io/checkout-documentacao).
 *  - POST /links cria um link de checkout (Pix ou cartão) para a InfiniteTag ("handle") da revenda; preço em centavos.
 *    A API devolve só o link: o QR do Pix aparece na página da InfinitePay (não há Pix copia e cola pela API).
 *  - O aviso de pagamento (webhook_url) NÃO é assinado: cada aviso é conferido em POST /payment_check
 *    com handle + order_nsu + transaction_nsu + slug antes de qualquer renovação.
 *  - API Key (X-Api-Key, começa com inchk_) é opcional; com ela o link vale só por um tempo e aceita um pagamento só.
 * O token nunca é registrado em log.
 */
import { AppError } from "../../shared/errors.js";

// Só para testes automáticos: INFINITEPAY_API_BASE aponta para uma InfinitePay falsa. Em produção fica o endereço oficial.
const BASE = () => (process.env.NODE_ENV !== "production" && process.env.INFINITEPAY_API_BASE) || "https://api.checkout.infinitepay.io";

export const cleanHandle = (h) => String(h || "").trim().replace(/^\$/, "").toLowerCase();
export const validHandle = (h) => /^[a-z0-9_.-]{2,60}$/.test(cleanHandle(h));

async function call(path, body, apiKey) {
  let res;
  try {
    res = await fetch(`${BASE()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(apiKey ? { "X-Api-Key": apiKey } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new AppError(502, "INFINITEPAY_UNREACHABLE", "Não consegui falar com a InfinitePay agora. Tente de novo em instantes.");
  }
  const data = await res.json().catch(() => null);
  const msg = String(data?.message || data?.error || "").slice(0, 200);
  if (/external_checkout_not_enabled/i.test(msg))
    throw new AppError(422, "INFINITEPAY_CHECKOUT_OFF", "A InfinitePay recusou: ative “Habilitar checkout integrado” nas Configurações do Checkout no app da InfinitePay e confira a InfiniteTag.");
  if (res.status === 403) throw new AppError(422, "INFINITEPAY_KEY_MISMATCH", "A API Key não é da mesma conta da InfiniteTag informada.");
  if (!res.ok) throw new AppError(502, "INFINITEPAY_ERROR", `A InfinitePay recusou${msg ? `: ${msg}` : ` (HTTP ${res.status})`}.`);
  return data || {};
}

/** Cria o link de pagamento. Devolve { url, slug }. */
export async function createLink({ handle, apiKey, orderNsu, cents, description, webhookUrl, customer, validHours = 24 }) {
  const body = {
    handle: cleanHandle(handle), order_nsu: orderNsu, webhook_url: webhookUrl,
    items: [{ quantity: 1, price: cents, description: String(description).slice(0, 120) }],
    ...(customer?.name || customer?.phone ? { customer: { ...(customer.name ? { name: String(customer.name).slice(0, 80) } : {}),
      ...(customer.phone ? { phone_number: `+${customer.phone}` } : {}) } } : {}),
    // Com API Key: um pagamento só e link com validade (sem ela o link não vence; a renovação ainda só vale 1 vez).
    ...(apiKey ? { options: { single_payment: true, valid_until: new Date(Date.now() + validHours * 3600e3).toISOString() } } : {}),
  };
  const data = await call("/links", body, apiKey);
  const url = data.url || data.link || data.checkout_url || data.data?.url;
  if (!url || !/^https:\/\//.test(url)) throw new AppError(502, "INFINITEPAY_ERROR", "A InfinitePay não devolveu o link de pagamento.");
  return { url, slug: data.slug || data.invoice_slug || null };
}

/** Confere o pagamento na InfinitePay. Devolve { paid, paidCents }. */
export async function checkPayment({ handle, apiKey, orderNsu, transactionNsu, slug }) {
  const data = await call("/payment_check", { handle: cleanHandle(handle), order_nsu: orderNsu, transaction_nsu: transactionNsu, slug }, apiKey);
  const paidCents = Number(data.paid_amount ?? data.amount ?? 0);
  return { paid: data.success === true && data.paid === true, paidCents: Number.isFinite(paidCents) ? paidCents : 0 };
}
