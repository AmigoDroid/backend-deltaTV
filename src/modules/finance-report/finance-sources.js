/**
 * De onde vem o dinheiro: cada consulta traduz um registro do sistema para o mesmo formato. Aqui nada é somado.
 *
 * layer = quem recebeu: deltatv, admin (dono da rede) ou reseller (uma revenda que vende para a de baixo).
 * status: paid | refunded | review (o provedor confirmou, mas algo não bateu) | claimed (o cliente avisou que pagou) | open | void.
 */
const ZERO = "'00000000-0000-0000-0000-000000000000'::uuid";
const OPEN = (status, expires) => `CASE WHEN ${status} AND (${expires} IS NULL OR ${expires} > now()) THEN 'open' ELSE 'void' END`;
const months = (n) => `${n} || CASE WHEN ${n} = 1 THEN ' mês' ELSE ' meses' END`;

export const SOURCES_SQL = `
  SELECT 'revenda_pro'::varchar AS source, o.id AS source_id,
    CASE WHEN o.seller_partner_id IS NOT NULL THEN 'reseller' WHEN o.network_id = ${ZERO} THEN 'deltatv' ELSE 'admin' END AS layer,
    NULLIF(o.network_id, ${ZERO}) AS admin_id, o.seller_partner_id AS receiver_partner_id, NULL::uuid AS payer_admin_id, o.partner_id AS payer_partner_id,
    NULL::varchar AS raw_name, NULL::varchar AS raw_email,
    CASE WHEN o.kind = 'credits' THEN 'credits' ELSE 'panel' END AS category,
    CASE WHEN o.kind = 'credits' THEN o.credits || CASE WHEN o.credits = 1 THEN ' crédito' ELSE ' créditos' END WHEN o.kind = 'panel_extra' THEN 'Painel IPTV extra, ' || ${months("o.credits")} ELSE 'Painel Revenda Pro, ' || ${months("o.credits")} END AS description,
    CASE WHEN o.kind = 'credits' THEN o.credits ELSE 0 END AS credits, o.credits AS quantity, o.amount_cents::bigint AS amount_cents, o.method::varchar AS method,
    left(o.id::text, 8)::varchar AS reference, o.decided_by AS confirmed_id,
    CASE WHEN o.status IN ('paid','waiting') THEN 'paid' WHEN o.status = 'claimed' THEN 'claimed' ELSE ${OPEN("o.status = 'pending'", "o.expires_at")} END AS status,
    COALESCE(o.paid_at, o.created_at) AS paid_at
  FROM revenda_pro_orders o
  UNION ALL
  SELECT 'pix', c.id, 'deltatv', p.owner_admin_id, NULL, NULL, c.partner_id,
    CASE WHEN c.purpose = 'license' THEN COALESCE(c.payer_email, 'TV ' || c.mac) END, c.payer_email,
    CASE c.purpose WHEN 'credit' THEN 'credits' WHEN 'extra' THEN 'panel' ELSE c.purpose END,
    CASE c.purpose WHEN 'credit' THEN c.quantity || CASE WHEN c.quantity = 1 THEN ' crédito' ELSE ' créditos' END
      WHEN 'extra' THEN 'Painel IPTV extra, ' || ${months("c.quantity")} WHEN 'panel' THEN 'Painel Revenda Pro, ' || ${months("c.quantity")} WHEN 'stock' THEN c.quantity || ' licença(s) de ' || ${months("c.months")}
      WHEN 'license' THEN 'Licença de TV, ' || ${months("c.months")} ELSE 'Fatura ' || COALESCE(i.competence, '') END,
    CASE WHEN c.purpose = 'credit' THEN c.quantity ELSE 0 END, COALESCE(c.quantity, 1), COALESCE(c.paid_amount_cents, c.amount_cents)::bigint, c.provider,
    COALESCE(c.provider_ref, left(c.id::text, 8)), NULL,
    CASE WHEN c.status IN ('paid','refunded','review') THEN c.status ELSE ${OPEN("c.status = 'pending'", "c.expires_at")} END, COALESCE(c.paid_at, c.created_at)
  FROM pix_charges c LEFT JOIN partners p ON p.id = c.partner_id LEFT JOIN invoices i ON i.id = c.invoice_id
  UNION ALL
  SELECT 'network', c.id, 'admin', c.owner_admin_id, NULL, NULL, c.partner_id, NULL, NULL, CASE WHEN c.kind = 'one_off' THEN 'one_off' ELSE 'plan' END,
    CASE c.kind WHEN 'renewal' THEN 'Renovação do plano ' || COALESCE(c.plan_to, '') WHEN 'upgrade' THEN 'Upgrade para ' || COALESCE(c.plan_to, '') ELSE 'Cobrança avulsa' END,
    0, 1, COALESCE(c.paid_amount_cents, c.amount_cents), COALESCE(c.provider, 'manual'), COALESCE(c.manual_reference, c.provider_ref, left(c.id::text, 8)), NULL,
    CASE WHEN c.status = 'paid' THEN 'paid' WHEN c.status IN ('review','needs_review') THEN 'review' ELSE ${OPEN("c.status = 'pending'", "c.expires_at")} END, COALESCE(c.paid_at, c.created_at)
  FROM admin_network_charges c
  UNION ALL
  SELECT 'payment', y.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'deltatv' END, CASE WHEN u.role = 'admin' THEN u.id ELSE p.owner_admin_id END, NULL, NULL, p.id,
    cu.name, cu.email, CASE WHEN y.invoice_id IS NULL THEN 'license' ELSE 'invoice' END,
    CASE WHEN y.invoice_id IS NULL THEN 'Licença de TV' ELSE 'Fatura ' || COALESCE(i.competence, '') END, 0, 1, y.amount_cents::bigint,
    COALESCE(NULLIF(y.provider, 'manual'), NULLIF(lower(trim(y.method)), ''), 'manual'), COALESCE(y.provider_ref, left(y.id::text, 8)), y.confirmed_by,
    CASE WHEN y.status = 'refunded' THEN 'refunded' ELSE 'paid' END, COALESCE(y.paid_at, y.created_at)
  FROM payments y LEFT JOIN invoices i ON i.id = y.invoice_id LEFT JOIN licenses l ON l.id = y.license_id LEFT JOIN customers cu ON cu.id = l.customer_id
    LEFT JOIN partners p ON p.id = COALESCE(i.partner_id, l.owner_partner_id) LEFT JOIN admin_users u ON u.id = y.confirmed_by
  WHERE NOT EXISTS (SELECT 1 FROM pix_charges c WHERE c.payment_id = y.id)
  UNION ALL
  SELECT 'admin_payment', a.id, 'deltatv', a.admin_user_id, NULL, a.admin_user_id, NULL, a.admin_name, a.admin_email, 'admin_payment', COALESCE(a.note, 'Pagamento à DeltaTV'),
    0, 1, COALESCE(a.paid_amount_cents, a.amount_cents)::bigint, a.provider, COALESCE(a.provider_ref, left(a.id::text, 8)), NULL,
    CASE WHEN a.status IN ('paid','refunded','review') THEN a.status ELSE ${OPEN("a.status = 'pending'", "a.expires_at")} END, COALESCE(a.paid_at, a.created_at)
  FROM admin_payments a
  UNION ALL
  SELECT 'manual_sale', s.id, 'admin', s.admin_user_id, NULL, NULL, NULL, COALESCE(s.customer, 'Cliente não informado'), NULL, 'manual', COALESCE(s.description, 'Venda por fora'),
    0, 1, s.amount_cents, 'manual', left(s.id::text, 8), NULL, CASE WHEN s.status = 'active' THEN 'paid' ELSE 'void' END, s.sold_at
  FROM admin_sales s WHERE s.source = 'manual'
  UNION ALL
  SELECT 'portal_stock', o.id, 'deltatv', p.owner_admin_id, NULL, NULL, o.seller_partner_id, NULL, NULL, 'stock', o.quantity_months || ' licença(s)-mês do plano ' || o.plan_code,
    0, o.quantity_months, o.total_cents, o.payment_gateway, COALESCE(o.settlement_ref, left(o.id::text, 8)), o.approved_by,
    CASE WHEN o.status = 'paid' THEN 'paid' ELSE ${OPEN("o.status = 'pending' AND o.payment_expires_at IS NOT NULL", "o.payment_expires_at")} END, COALESCE(o.settled_at, o.created_at)
  FROM partner_portal_stock_orders o LEFT JOIN partners p ON p.id = o.seller_partner_id
  UNION ALL
  SELECT 'master_pix', o.id, 'reseller', p.owner_admin_id, o.seller_partner_id, NULL, o.buyer_partner_id, NULL, NULL, 'stock', o.quantity || ' licença(s) de ' || ${months("o.months")},
    0, o.quantity, o.total_cents, CASE WHEN o.provider = 'manual_pix' THEN 'pix_key' ELSE o.provider END, COALESCE(o.provider_ref, left(o.id::text, 8)), o.confirmed_by_user_id,
    CASE WHEN o.status IN ('paid','refunded','review') THEN o.status ELSE ${OPEN("o.status = 'pending'", "o.expires_at")} END, COALESCE(o.paid_at, o.created_at)
  FROM reseller_master_pix_orders o LEFT JOIN partners p ON p.id = o.buyer_partner_id
  UNION ALL
  SELECT 'portal_invite', v.id, 'reseller', p.owner_admin_id, v.seller_partner_id, NULL, v.accepted_partner_id, v.invited_name, v.invited_email, 'plan', 'Plano ' || COALESCE(v.plan_code, ''),
    0, 1, COALESCE(v.payment_total_cents, 0), COALESCE(v.payment_gateway, 'manual'), COALESCE(v.payment_provider_ref, v.payment_reference, left(v.id::text, 8)), NULL,
    CASE WHEN v.payment_status = 'paid' THEN 'paid' ELSE 'void' END, COALESCE(v.paid_at, v.created_at)
  FROM partner_portal_sales_invitations v LEFT JOIN partners p ON p.id = v.seller_partner_id
  UNION ALL
  SELECT 'white_label', w.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'deltatv' END, CASE WHEN u.role = 'admin' THEN u.id ELSE p.owner_admin_id END, NULL, NULL, a.partner_id, a.name, NULL,
    'white_label', 'App ' || a.name || ', ' || ${months("w.months")}, 0, w.months, w.amount_cents::bigint, 'manual', COALESCE(w.reference, left(w.id::text, 8)), w.created_by, 'paid', w.paid_at
  FROM white_label_app_payments w JOIN white_label_apps a ON a.id = w.app_id LEFT JOIN partners p ON p.id = a.partner_id LEFT JOIN admin_users u ON u.id = w.created_by`;

/** O mesmo, já com os nomes de quem pagou e de quem recebeu. */
export const NAMED_SQL = `SELECT s.source, s.source_id, s.layer, s.admin_id, s.receiver_partner_id,
    left(CASE s.layer WHEN 'deltatv' THEN 'DeltaTV' WHEN 'admin' THEN COALESCE(owner.name, 'Admin removido') ELSE COALESCE(rec.name, 'Revenda removida') END, 160) AS receiver_name,
    s.payer_admin_id, s.payer_partner_id, left(COALESCE(payadm.name, pay.name, s.raw_name, 'Não identificado'), 160) AS payer_name, left(COALESCE(payadm.email, pay.contact_email, s.raw_email), 200) AS payer_email,
    s.category, left(trim(s.description), 200) AS description, s.credits, s.quantity, s.amount_cents, left(s.method, 30) AS method, left(s.reference, 160) AS reference, left(conf.name, 160) AS confirmed_by, s.status, s.paid_at
  FROM (${SOURCES_SQL}) s LEFT JOIN admin_users owner ON owner.id = s.admin_id LEFT JOIN partners rec ON rec.id = s.receiver_partner_id
    LEFT JOIN partners pay ON pay.id = s.payer_partner_id LEFT JOIN admin_users payadm ON payadm.id = s.payer_admin_id LEFT JOIN admin_users conf ON conf.id = s.confirmed_id`;
