import { Op } from "sequelize";
import { sequelize, Activation, License, Partner, PartnerProvider, DeviceSession, ContentPartnerTerms, PartnerCode, Device } from "../../db/models/index.js";
import { env } from "../../config/env.js";
import { DB_POOL_MAX } from "../../db/sequelize.js";
import { AppError } from "../../shared/errors.js";
import { signJwt, randomToken, sha256 } from "../../shared/crypto.js";
import { evaluateAccess } from "./access.policy.js";
import { sessionsToRevoke } from "./session-cap.js";
import { dropMirrorAuth } from "../mirror/mirror.cache.js";
import { sameInstallation } from "../devices/device-identity.js";
import { bindingForDevice } from "../client-apps/client-app.service.js";

// Cache pequeno, com expiração curta. A TV consulta acesso frequentemente; não queremos SELECT
// adicional a cada segmento ou refresh. Admin invalida ao alterar política (ver serviço de contratos).
const policyCache=new Map(), codeCache=new Map();
function lruPut(map,key,value,max=1200){map.delete(key);map.set(key,{value,at:Date.now()});if(map.size>max)map.delete(map.keys().next().value);}
export function clearContractAccessCache(){policyCache.clear();codeCache.clear();}
async function partnerPolicy(partnerId,transaction){
 if(!transaction){const cached=policyCache.get(partnerId);if(cached&&Date.now()-cached.at<15_000)return cached.value;}
 const row=await ContentPartnerTerms.findByPk(partnerId,{attributes:["licensePolicy"],transaction});
 const policy=row?.licensePolicy||"standard";
 if(!transaction)lruPut(policyCache,partnerId,policy);
 return policy;
}
async function codeStillActive(id,transaction,now){
 if(!id)return false;
 if(!transaction){const cached=codeCache.get(id);if(cached&&Date.now()-cached.at<15_000)return cached.value===true;}
 const code=await PartnerCode.findByPk(id,{attributes:["status","expiresAt"],transaction});
 const good=code?.status==="active" && (!code.expiresAt||new Date(code.expiresAt)>now);
 if(!transaction)lruPut(codeCache,id,good);
 return good;
}
// Fatura vencida mais antiga ainda não quitada (data em UTC) — base da política de inadimplência.
export async function overdueSinceFor(partnerId, transaction) {
  const [rows] = await sequelize.query(
    `SELECT to_char(MIN(due_date), 'YYYY-MM-DD') AS d FROM invoices
      WHERE partner_id = :partnerId AND status IN ('open','partial','overdue')
        AND due_date < (now() AT TIME ZONE 'UTC')::date`,
    { replacements: { partnerId }, transaction },
  );
  return rows[0]?.d ?? null;
}

/** Carrega o estado ATUAL no banco e aplica a política. Chamado em toda requisição protegida. */
export async function checkActivation(activationId, { now = new Date(), transaction } = {}) {
  const activation = await Activation.findByPk(activationId, {
    include: [License, Partner, PartnerProvider, { model: License, as: "GrantedLicense" }, { model: Device, attributes: ["id", "platform", "appId", "clientAppId"], required: false }], transaction,
  });
  if (!activation) return { activation: null, decision: evaluateAccess({ activation: null }) };
  if (activation.Device?.clientAppId) {
    const binding = await bindingForDevice(activation.Device, { transaction });
    if (String(activation.partnerId) !== String(binding.partner.id) ||
        !activation.partnerCodeId) {
      return { activation, decision: { allowed: false, code: 'APP_NOT_AVAILABLE', message: 'Aplicativo indisponível. Fale com seu provedor.', expiresAt: null } };
    }
  }
  // Com licença concedida pelo estoque do revendedor, o prazo é o da licença: a inadimplência do portal não é consultada.
  const overdueSince = activation.partnerId && !activation.GrantedLicense ? await overdueSinceFor(activation.partnerId, transaction) : null;
  let decision = evaluateAccess({
    activation, license: activation.License, grantedLicense: activation.GrantedLicense, partner: activation.Partner, now, overdueSince,
  });
  // partner_only: acesso depende da parceria e de o código continuar ativo.
  // Não interfere em outras ativações nem apaga licenças independentes.
  if(decision.allowed && activation.partnerId && await partnerPolicy(activation.partnerId,transaction)==="partner_only"){
    if(!await codeStillActive(activation.partnerCodeId,transaction,now)){
      decision={allowed:false,code:"PARTNER_CODE_REVOKED",message:"Vínculo com a parceria encerrado.",reason:null,expiresAt:null};
    }else if(activation.GrantedLicense){
      const dependent=evaluateAccess({activation,partner:activation.Partner,now,
        overdueSince:await overdueSinceFor(activation.partnerId,transaction)});
      if(!dependent.allowed)decision=dependent;
    }
  }
  return { activation, decision };
}

export const denialError = (decision) => new AppError(403, decision.code, decision.message);

/* ---------- Tokens e sessões de dispositivo ---------- */

export const accessTokenFor = (activationId, sessionId) =>
  signJwt({ typ: "device", sid: sessionId, aid: activationId }, env.deviceAccessTtl);

export const playTokenFor = (activationId, sessionId) =>
  signJwt({ typ: "play", sid: sessionId, aid: activationId }, env.playTokenTtl);

/**
 * Credencial da rota espelho Xtream: vai no lugar do "usuário" do painel. Revalidada a cada requisição (ver mirror.service).
 * DETERMINÍSTICA: o app compara usuário/URL entre consultas para decidir se descarta o catálogo em cache; por isso o mesmo
 * token é devolvido enquanto durar a janela (iat arredondado para meio TTL; exp = iat + TTL, sempre ≥ meio TTL de validade).
 */
export const mirrorTokenFor = (activationId, sessionId, nowSec = Math.floor(Date.now() / 1000)) => {
  const ttl = env.mirrorTokenTtlDays * 86400;
  const bucket = Math.max(1, Math.floor(ttl / 2));
  return signJwt({ typ: "mirror", sid: sessionId, aid: activationId }, ttl, { iat: Math.floor(nowSec / bucket) * bucket });
};

export async function issueSession(activation, meta = {}, transaction) {
  const refreshToken = randomToken(48);
  const session = await DeviceSession.create(
    {
      activationId: activation.id,
      refreshHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + env.deviceRefreshTtlDays * 86400000),
      ip: meta.ip,
      userAgent: (meta.userAgent || "").slice(0, 300),
    },
    { transaction },
  );
  return {
    accessToken: accessTokenFor(activation.id, session.id),
    refreshToken,
    expiresIn: env.deviceAccessTtl,
    sessionId: session.id,
  };
}

// Refresh = revalidação: se o acesso foi bloqueado/expirou, não emite novos tokens.
// Retentativas da TV com o mesmo token, enquanto a primeira ainda está em andamento, compartilham o resultado
// (antes: 2ª rotação concorrente → 401). E os refreshes nunca ocupam o pool inteiro.
const inFlightRefresh = new Map();
const refreshSlots = Math.max(2, Math.floor(DB_POOL_MAX / 2));
const refreshQueue = [];
let refreshActive = 0;
async function withRefreshSlot(task) {
  if (refreshActive >= refreshSlots) {
    if (refreshQueue.length >= 100) throw new AppError(503, "SERVER_BUSY", "Servidor ocupado. Tente novamente em instantes.");
    await new Promise((resolve) => refreshQueue.push(resolve)); // a vaga é repassada diretamente
  } else refreshActive++;
  try { return await task(); }
  finally {
    const next = refreshQueue.shift();
    if (next) next(); else refreshActive--;
  }
}

export function refreshSession(refreshToken, { installationId } = {}) {
  const key = `${sha256(refreshToken)}:${installationId ?? ""}`;
  let pending = inFlightRefresh.get(key);
  if (!pending) {
    pending = withRefreshSlot(() => rotateSession(refreshToken, { installationId }))
      .finally(() => inFlightRefresh.delete(key));
    inFlightRefresh.set(key, pending);
  }
  return pending;
}

async function rotateSession(refreshToken, { installationId } = {}) {
  const session = await DeviceSession.findOne({
    where: { refreshHash: sha256(refreshToken), revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
  });
  if (!session) throw new AppError(401, "INVALID_REFRESH_TOKEN", "Sessão inválida ou expirada.");
  const { activation, decision } = await checkActivation(session.activationId);
  if (!decision.allowed) throw denialError(decision);
  if (activation.installationId && installationId && !sameInstallation(activation.installationId, installationId)) {
    throw new AppError(403, "INSTALLATION_MISMATCH", "Instalação não reconhecida.");
  }
  const next = randomToken(48);
  const [updated] = await DeviceSession.update(
    { refreshHash: sha256(next), lastUsedAt: new Date(), expiresAt: new Date(Date.now() + env.deviceRefreshTtlDays * 86400000) },
    { where: { id: session.id, refreshHash: sha256(refreshToken), revokedAt: null } },
  );
  if (updated !== 1) throw new AppError(401, "REFRESH_ALREADY_USED", "Esta sessão já foi renovada. Entre novamente se o token atualizado não estiver disponível.");
  return {
    activation, decision,
    tokens: { accessToken: accessTokenFor(activation.id, session.id), refreshToken: next, expiresIn: env.deviceAccessTtl },
  };
}

/** Revoga as sessões mais antigas além do teto, para abrir espaço a uma nova. Chamar dentro da transação que cria a sessão. */
export async function enforceSessionCap(activationId, transaction) {
  const rows = await DeviceSession.findAll({
    where: { activationId, revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
    attributes: ["id", "createdAt", "revokedAt", "expiresAt"], transaction, lock: transaction.LOCK.UPDATE,
  });
  const activation=await Activation.findByPk(activationId,{include:[License,{model:License,as:"GrantedLicense"}],transaction});
  const cap=activation?.GrantedLicense?.maxSessionsPerActivation ?? activation?.License?.maxSessionsPerActivation ?? env.maxSessionsPerActivation;
  const ids = sessionsToRevoke(rows.map((r) => r.toJSON()), cap);
  if (ids.length) await DeviceSession.update({ revokedAt: new Date() }, { where: { id: { [Op.in]: ids } }, transaction });
  return ids.length;
}

export async function revokeSessionsOf(activationId, transaction) {
  await DeviceSession.update({ revokedAt: new Date() }, { where: { activationId, revokedAt: null }, transaction });
  dropMirrorAuth(activationId);
}
