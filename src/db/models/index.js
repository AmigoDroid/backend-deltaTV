import { DataTypes as T } from "sequelize";
import { sequelize } from "../sequelize.js";

const uuid = () => ({ type: T.UUID, primaryKey: true, defaultValue: T.UUIDV4 });
const def = (name, table, attrs, options = {}) =>
  sequelize.define(name, { id: uuid(), ...attrs }, { tableName: table, ...options });
const str = (n, extra = {}) => ({ type: T.STRING(n), ...extra });
const ts = () => ({ type: T.DATE });
const int = (def, extra = {}) => ({ type: T.INTEGER, allowNull: false, defaultValue: def, ...extra });

export const Plan = def("Plan", "plans", {
  code: str(40, { allowNull: false }), name: str(120, { allowNull: false }),
  durationMonths: { type: T.INTEGER, allowNull: false }, maxDevices: int(1),
  priceCents: int(0), active: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
});

export const Partner = def("Partner", "partners", {
  name: str(160, { allowNull: false }), slug: str(60, { allowNull: false }),
  contactName: str(160), contactEmail: str(200), contactPhone: str(40),
  supportWhatsapp: str(40), supportTelegram: str(64),
  revendaHouse: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  status: str(20, { allowNull: false, defaultValue: "active" }), statusReason: str(500),
  startsAt: { ...ts(), allowNull: false }, endsAt: { ...ts(), allowNull: false },
  billingModel: str(20, { allowNull: false, defaultValue: "fixed" }),
  monthlyFeeCents: int(0), perDeviceCents: int(0), minFeeCents: int(0),
  tiers: { type: T.JSONB, allowNull: false, defaultValue: [] },
  deviceLimit: { type: T.INTEGER }, dueDay: int(10), graceDays: int(5),
  suspendPolicy: str(20, { allowNull: false, defaultValue: "auto_after_grace" }), notes: T.TEXT,
  // content = fornece conteúdo; reseller = compra/distribui licenças e edita dispositivos por MAC; both = os dois.
  kind: str(10, { allowNull: false, defaultValue: "content" }),
  distributionRole: str(12, { allowNull: false, defaultValue: "reseller" }),
  parentPartnerId: { type: T.UUID },
  // Conta comercial dona desta rede. NULL identifica a rede original da DeltaTV.
  ownerAdminId: { type: T.UUID },
  // Painel de Revenda (migration 20270121000001): NULL = conta que não é do painel; trial | paid.
  panelPlan: str(8), panelGraceDays: int(0), panelPriceCents: { type: T.INTEGER, allowNull: true }, panelFeeCents: { type: T.INTEGER, allowNull: true }, panelMarkup: { type: T.JSONB, allowNull: true }, panelCanPrice: { type: T.BOOLEAN, allowNull: true }, panelPriceRule: { type: T.JSONB, allowNull: true }, panelPriceTiers: { type: T.JSONB, allowNull: true }, panelInviteToken: str(64),
  // Renovação pelo app (migration 20270121000024): ligada no Master principal, vale para a árvore toda.
  appRenewEnabled: { type: T.BOOLEAN, allowNull: false, defaultValue: false }, appRenewFeeCents: { type: T.INTEGER, allowNull: true },
  appRenewChangedAt: { type: T.DATE, allowNull: true }, appRenewChangedBy: { type: T.UUID, allowNull: true },
});

export const AdminUser = def("AdminUser", "admin_users", {
  name: str(160, { allowNull: false }), email: str(200, { allowNull: false }),
  passwordHash: { type: T.TEXT, allowNull: false }, role: str(20, { allowNull: false }),
  partnerId: { type: T.UUID }, status: str(20, { allowNull: false, defaultValue: "active" }),
  permissionRoleId: { type: T.UUID }, deletedAt: ts(),
  // Delegações da DeltaTV para administradores de rede; não reutilizar PermissionRole global.
  delegatedPermissions: { type: T.JSONB, allowNull: false, defaultValue: [] },
  networkLimits: { type: T.JSONB, allowNull: false, defaultValue: {} },
  failedLogins: int(0), lockedUntil: ts(), tokenVersion: int(0), lastLoginAt: ts(), lastActivityAt: ts(),
  passwordResetHash: str(64), passwordResetExpiresAt: ts(), passwordResetIssuedAt: ts(),
});

// Perfil privado; carregado apenas pelas rotas de conta, nunca na verificação JWT.
// Central de Ajuda: catálogo global e progresso individual. Não mistura usuários de parceiros.
export const HelpArticle = def("HelpArticle", "help_articles", {
  slug: str(80, { allowNull: false, unique: true }),
  title: str(160, { allowNull: false }), summary: str(360, { allowNull: false }),
  category: str(60, { allowNull: false }), audience: str(16, { allowNull: false, defaultValue: "both" }),
  body: { type: T.TEXT, allowNull: false }, imageUrl: str(800), videoUrl: str(800),
  steps: { type: T.JSONB, allowNull: false, defaultValue: [] },
  status: str(16, { allowNull: false, defaultValue: "draft" }),
  isOnboarding: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  sortOrder: int(0),
});
export const HelpUserProgress = sequelize.define("HelpUserProgress", {
  adminUserId: { type: T.UUID, primaryKey: true, allowNull: false },
  articleId: { type: T.UUID, primaryKey: true, allowNull: false },
  stepIndex: int(0), completedAt: ts(),
}, { tableName: "help_user_progress" });
export const HelpUserState = sequelize.define("HelpUserState", {
  adminUserId: { type: T.UUID, primaryKey: true, allowNull: false }, welcomeSeenAt: ts(),
}, { tableName: "help_user_states" });

export const AdminUserProfile = sequelize.define("AdminUserProfile", {
  adminUserId: { type: T.UUID, primaryKey: true, allowNull: false },
  phone: str(40), avatarData: T.TEXT,
  showUnreadBanner: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
  showNotificationBadge: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
}, { tableName: "admin_user_profiles" });

// Registro de convite: ainda NÃO é uma conta ou uma parceria ativa.
export const PartnerPreRegistration = def("PartnerPreRegistration", "partner_pre_registrations", {
  name: str(160, { allowNull: false }), email: str(200, { allowNull: false }),
  status: str(20, { allowNull: false, defaultValue: "draft" }),
  tokenHash: { type: T.CHAR(64) }, expiresAt: ts(), emailSentAt: ts(),
  completedAt: ts(), configuredAt: ts(), completedPartnerId: { type: T.UUID }, createdBy: { type: T.UUID },
});

// Convites de um Admin: não são vendas de estoque nem licença de TV.
// O token íntegro é entregue uma vez ao emissor; no banco fica apenas SHA-256.
export const AdminNetworkInvitation = def("AdminNetworkInvitation", "admin_network_invitations", {
  ownerAdminId: {type:T.UUID,allowNull:true},
  invitedById: {type:T.UUID,allowNull:false},
  email: str(200), // null: link compartilhável, destinatário escolhe e-mail
  kind: str(10,{allowNull:false,defaultValue:"content"}),
  label: str(120),
  maxUses: {type:T.INTEGER,allowNull:true,defaultValue:1}, // null: ilimitado
  useCount: int(0),
  lastUsedAt: ts(),
  planKey: str(32,{allowNull:false}),
  planFingerprint: {type:T.CHAR(64),allowNull:false},
  tokenHash: {type:T.CHAR(64),allowNull:false},
  expiresAt: {...ts(),allowNull:false},
  acceptedAt: ts(), revokedAt: ts(), deletedAt: ts(),
  partnerId: {type:T.UUID},
}, { indexes:[{fields:['owner_admin_id','created_at']},{unique:true,fields:['token_hash']}] });

// Cada conclusão de link compartilhável possui auditoria individual por parceiro e e-mail.
export const AdminNetworkInviteRedemption = def("AdminNetworkInviteRedemption", "admin_network_invite_redemptions", {
  invitationId: {type:T.UUID,allowNull:false},
  partnerId: {type:T.UUID,allowNull:true},
  email: str(200,{allowNull:false}),
}, { updatedAt:false, indexes:[{fields:['invitation_id','created_at']},{unique:true,fields:['partner_id']}] });

export const LoginHistory = def("LoginHistory", "login_history", {
  adminUserId: { type: T.UUID }, userEmail: str(200), role: str(20), partnerId: { type: T.UUID },
  outcome: str(12, { allowNull: false }), reason: str(60), ip: str(64), isp: str(160),
  country: str(90), region: str(90), city: str(90), userAgent: str(500),
  browser: str(90), os: str(90), device: str(90),
}, { updatedAt: false });

export const NotificationCampaign = def("NotificationCampaign", "notification_campaigns", {
  senderId: { type: T.UUID }, title: str(140, { allowNull: false }),
  message: { type: T.TEXT, allowNull: false }, severity: str(16, { allowNull: false, defaultValue: "info" }),
});

export const PartnerNotification = def("PartnerNotification", "partner_notifications", {
  partnerId: { type: T.UUID, allowNull: false }, senderId: { type: T.UUID }, batchId: { type: T.UUID }, campaignId: { type: T.UUID, allowNull: false },
  readAt: ts(),
});

PartnerNotification.belongsTo(NotificationCampaign, { foreignKey: "campaignId", as: "campaign" });
NotificationCampaign.hasMany(PartnerNotification, { foreignKey: "campaignId", as: "recipients" });

export const AuthSession = def("AuthSession", "auth_sessions", {
  adminUserId: { type: T.UUID, allowNull: false }, refreshHash: { type: T.CHAR(64), allowNull: false },
  expiresAt: { ...ts(), allowNull: false }, revokedAt: ts(), ip: str(64), userAgent: str(300),
  audience: str(20, { allowNull: false, defaultValue: "legacy" }),
  portalPartnerId: { type: T.UUID }, // conta operacional escolhida por sessao Admin
});

export const Customer = def("Customer", "customers", {
  name: str(160, { allowNull: false }), email: str(200), phone: str(40), notes: T.TEXT,
});

export const License = def("License", "licenses", {
  codeHash: { type: T.CHAR(64), allowNull: false }, codeLast4: str(4, { allowNull: false }),
  planId: { type: T.UUID, allowNull: false }, customerId: { type: T.UUID },
  status: str(20, { allowNull: false, defaultValue: "active" }), statusReason: str(500),
  isTrial: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  startsAt: ts(), expiresAt: ts(), maxDevices: int(1), notes: T.TEXT, createdBy: { type: T.UUID },
  // Revendedor dono do estoque (NULL = licença da plataforma). Migration 20261018000004.
  ownerPartnerId: { type: T.UUID }, assignedAt: ts(), maxSessionsPerActivation: {type:T.INTEGER},
});

export const PartnerCode = def("PartnerCode", "partner_codes", {
  partnerId: { type: T.UUID, allowNull: false }, code: str(12, { allowNull: false }), label: str(120),
  status: str(20, { allowNull: false, defaultValue: "active" }),
  maxActivations: { type: T.INTEGER }, expiresAt: ts(), createdBy: { type: T.UUID },
  // Servidor (partner_providers) para o qual este código aponta. NULL = código antigo: testa os servidores do parceiro.
  providerId: { type: T.UUID },
  // Duração (meses) da licença do ESTOQUE do dono que este código consome ao ativar um dispositivo. NULL = código sem licença.
  licenseMonths: { type: T.INTEGER },
  allowWebIssuance: {type:T.BOOLEAN,allowNull:false,defaultValue:false},
  deletedAt: ts(),
});

export const ClientApp = def("ClientApp", "client_apps", {
  identifier: str(64, { allowNull: false, unique: true }), name: str(120, { allowNull: false }),
  platform: str(20, { allowNull: false, defaultValue: "roku" }),
  status: str(20, { allowNull: false, defaultValue: "active" }),
  claimCodeHash: { type: T.CHAR(64) }, claimCodeExpiresAt: ts(), createdBy: { type: T.UUID },
  logoUrl: T.TEXT, theme: T.JSONB,
});
export const PartnerApp = def("PartnerApp", "partner_apps", {
  clientAppId: { type: T.UUID, allowNull: false, unique: true }, partnerId: { type: T.UUID, allowNull: false },
  partnerCodeId: { type: T.UUID, allowNull: false },
  status: str(20, { allowNull: false, defaultValue: "active" }), linkedAt: { ...ts(), allowNull: false, defaultValue: T.NOW },
});

export const PartnerServicePlan = sequelize.define("PartnerServicePlan", {
  partnerId:{type:T.UUID,primaryKey:true},
  tier:str(32,{allowNull:false}),
  maxServersOverride:{type:T.INTEGER},
  maxAppsOverride:{type:T.INTEGER},
  autoFailoverOverride:{type:T.BOOLEAN},
  autoPriorityOverride:{type:T.BOOLEAN},
  emailAlertsOverride:{type:T.BOOLEAN},
  detailedHistoryOverride:{type:T.BOOLEAN},
},{tableName:"partner_service_plans"});

export const ServicePlanCatalog = sequelize.define("ServicePlanCatalog", {
  key:{type:T.STRING(32),primaryKey:true,allowNull:false},
  name:str(120,{allowNull:false}), description:str(500,{allowNull:false,defaultValue:""}),
  audience:str(16,{allowNull:false}), monthlyPriceCents:{type:T.INTEGER,allowNull:true},
  maxServers:{type:T.INTEGER,allowNull:true,defaultValue:1},
  maxApps:{type:T.INTEGER,allowNull:false,defaultValue:0},
  activationLimit:{type:T.INTEGER,allowNull:true,defaultValue:100},
  validityDays:{type:T.INTEGER,allowNull:false,defaultValue:30},
  autoFailover:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  autoPriority:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  emailAlerts:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  detailedHistory:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  canResellPanel:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  canCreateSubmasters:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  canViewFinance:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  canManageGateways:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  active:{type:T.BOOLEAN,allowNull:false,defaultValue:true},
  hiddenFromNetwork:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
  system:{type:T.BOOLEAN,allowNull:false,defaultValue:false},sortOrder:int(100),
  ownerAdminId: { type: T.UUID },
  deletedAt:{type:T.DATE,allowNull:true},
},{tableName:"service_plan_catalogs"});

export const ContentPartnerTerms = sequelize.define("ContentPartnerTerms", {
  partnerId: {type:T.UUID,primaryKey:true},mode: str(24,{allowNull:false,defaultValue:"legacy"}),
  fixedFeeCents:int(0),activationLimit:{type:T.INTEGER},
  licensePolicy:str(20,{allowNull:false,defaultValue:"standard"}),
  creditsPerActivation:int(1),autoPriority:{type:T.BOOLEAN,allowNull:false,defaultValue:true},
  allowWebIssuance:{type:T.BOOLEAN,allowNull:false,defaultValue:false},
},{tableName:"content_partner_terms"});
export const ContentCodeBalance = sequelize.define("ContentCodeBalance", {
  codeId:{type:T.UUID,primaryKey:true},allocated:int(0),spent:int(0),
},{tableName:"content_code_balances"});
export const ContentActivationCharge = def("ContentActivationCharge", "content_activation_charges", {
  activationId:{type:T.UUID,allowNull:true},codeId:{type:T.UUID,allowNull:false},credits:int(1),
},{updatedAt:false});

export const PartnerProvider = def("PartnerProvider", "partner_providers", {
  partnerId: { type: T.UUID, allowNull: false }, name: str(120, { allowNull: false }),
  baseUrl: str(500, { allowNull: false }), playlistTemplate: str(500, { allowNull: false }),
  deliveryMode: str(20, { allowNull: false, defaultValue: "redirect" }), priority: int(0),
  status: str(20, { allowNull: false, defaultValue: "active" }),
  deletedAt: ts(),
});

// Servidores explicitamente autorizados por código. Sem linhas = só o provedor principal (legado).
export const CodeServerPool = def("CodeServerPool", "code_server_pools", {
  codeId: { type: T.UUID, allowNull: false }, providerId: { type: T.UUID, allowNull: false },
});

export const ProviderHealth = def("ProviderHealth", "provider_health", {
  providerId: { type: T.UUID, allowNull: false, unique: true },
  state: str(20, { allowNull: false, defaultValue: "unknown" }), latencyMs: { type: T.INTEGER },
  lastCheckedAt: ts(), lastGoodAt: ts(), failures: int(0), successes: int(0), lastError: str(220),
});
export const ProviderHealthEvent = def("ProviderHealthEvent", "provider_health_events", {
  providerId:{type:T.UUID,allowNull:false}, state:str(20,{allowNull:false}),
  latencyMs:{type:T.INTEGER},note:str(220),occurredAt:ts(),
},{timestamps:false});
export const CodeFailover = def("CodeFailover", "code_failovers", {
  codeId: { type: T.UUID, allowNull: false, unique: true }, originalProviderId: { type: T.UUID },
  currentProviderId: { type: T.UUID }, outageNotifiedAt: ts(), lastSwitchedAt: ts(),
});

export const Device = def("Device", "devices", {
  mac: { type: T.CHAR(17) }, lastInstallationId: str(100), lastSeenAt: ts(),
  // Multiplataforma (migration 20261018000001). device_key é preenchida por gatilho quando só o MAC é informado.
  platform: str(20, { allowNull: false, defaultValue: "roku" }), appId: str(64, { allowNull: false, defaultValue: "delta-tv-roku" }),
  identifierType: str(20, { allowNull: false, defaultValue: "virtual_mac" }), deviceKey: str(160),
  clientAppId: { type: T.UUID },
  appVersion: str(40), firstRegisteredAt: ts(), secretHash: { type: T.CHAR(64) }, installationChangedAt: ts(),
  // Lista por link enviada pelo site enquanto o MAC não tem licença (migration 20261031000001). Passa para a ativação ao licenciar.
  pendingPlaylistName: str(160), pendingPlaylistUrlEnc: T.TEXT, pendingPlaylistAt: ts(),
});

export const Activation = def("Activation", "activations", {
  deviceId: { type: T.UUID, allowNull: false }, mac: { type: T.CHAR(17) },
  installationId: str(100), licenseId: { type: T.UUID }, partnerId: { type: T.UUID },
  partnerCodeId: { type: T.UUID }, providerId: { type: T.UUID }, credentialsEnc: T.TEXT,
  // Somente revogações do Admin delegado guardam cópia criptografada para restauração.
  recoveryCredentialsEnc: { type: T.TEXT },
  playlistName: str(160), playlistUrlEnc: T.TEXT,
  status: str(20, { allowNull: false, defaultValue: "active" }),
  statusReason: str(500), blockedBy: str(20), activatedAt: { ...ts(), allowNull: false, defaultValue: T.NOW },
  revokedAt: ts(), claimPending: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  idempotencyKey: str(140),
  // Licença concedida a esta ativação a partir do estoque do revendedor (migration 20261027000001). Diferente de licenseId,
  // que é a licença individual com lista própria.
  grantedLicenseId: { type: T.UUID },
  // Modo de entrega definido pelo superadmin para ESTA ativação (migration 20261101000001). NULL = automático (ver mirror/mode.js).
  deliveryMode: str(20),
  // Modo de entrega POR TIPO ({api, live, movie, series} -> proxy|redirect), migration 20261105000001. NULL = automático.
  deliveryModes: { type: T.JSONB },
  webAutoHttps: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
});

// Acesso ao Player Web (migration 20261105000001): código AB123456 -> dispositivo web com ativação e licença próprias.
export const WebAccess = def("WebAccess", "web_accesses", {
  partnerId: { type: T.UUID }, deviceId: { type: T.UUID, allowNull: false },
  codeHash: { type: T.CHAR(64), allowNull: false }, codeEnc: { type: T.TEXT, allowNull: false },
  label: str(160), status: str(20, { allowNull: false, defaultValue: "active" }), statusReason: str(500),
  createdBy: { type: T.UUID }, lastLoginAt: ts(),
  contentOwnerPartnerId:{type:T.UUID}, sourcePartnerCodeId:{type:T.UUID}, issuanceKey:{type:T.UUID},
});

// Downloads de aplicativos para os revendedores (migration 20261106000001): nome, versão, link e código numérico do Downloader.
// Apps white-label: cada registro é um aplicativo de um cliente, isolado do DeltaTV.
export const WhiteLabelApp = def("WhiteLabelApp", "white_label_apps", {
  partnerId: { type: T.UUID }, appKey: str(64, { allowNull: false, unique: true }), // NULL = app pendente, ainda sem parceiro
  name: str(120, { allowNull: false }), logoUrl: str(500), downloadUrl: str(500),
  status: str(20, { allowNull: false, defaultValue: "draft" }), // pending|rejected|draft|active|suspended|archived
  planOverride: { type: T.BOOLEAN, allowNull: false, defaultValue: false }, billingExempt: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  platform: str(32), firstSeenIp: str(64), firstSeenAt: ts(), lastSeenAt: ts(), authorizedAt: ts(), authorizedBy: { type: T.UUID },
  planType: str(20, { allowNull: false, defaultValue: "limited" }), activationLimit: { type: T.INTEGER },
  monthlyFeeCents: int(0), paidThrough: { type: T.DATEONLY }, notes: T.TEXT,
  appearanceEnabled: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  // Código do parceiro cujo pool de DNS o app usa (migration 20270118000001). NULL = lista própria do app.
  partnerCodeId: { type: T.UUID },
});
export const WhiteLabelAppAppearance = sequelize.define("WhiteLabelAppAppearance", {
  appId: { type: T.UUID, primaryKey: true, allowNull: false },
  draftConfig: T.JSONB, publishedConfig: T.JSONB,
  publishedVersion: int(0), publishedAt: ts(), editedBy: { type: T.UUID },
}, { tableName: "white_label_app_appearances" });
export const WhiteLabelAppServer = def("WhiteLabelAppServer", "white_label_app_servers", {
  appId: { type: T.UUID, allowNull: false }, name: str(120, { allowNull: false }),
  baseUrl: str(500, { allowNull: false }), status: str(20, { allowNull: false, defaultValue: "active" }), priority: int(0),
});
export const WhiteLabelAppActivation = def("WhiteLabelAppActivation", "white_label_app_activations", {
  appId: { type: T.UUID, allowNull: false }, installationHash: { type: T.CHAR(64), allowNull: false },
  platform: str(32, { allowNull: false }), status: str(20, { allowNull: false, defaultValue: "active" }),
  activatedAt: { ...ts(), allowNull: false, defaultValue: T.NOW }, lastSeenAt: ts(), revokedAt: ts(),
});
export const WhiteLabelAppPayment = def("WhiteLabelAppPayment", "white_label_app_payments", {
  appId: { type: T.UUID, allowNull: false }, reference: str(120, { allowNull: false }), months: int(1),
  amountCents: int(0), previousPaidThrough: { type: T.DATEONLY },
  paidThrough: { type: T.DATEONLY, allowNull: false }, notes: str(500),
  paidAt: { ...ts(), allowNull: false, defaultValue: T.NOW }, createdBy: { type: T.UUID },
});

export const AppDownload = def("AppDownload", "app_downloads", {
  name: str(120, { allowNull: false }), version: str(40), downloadUrl: { type: T.TEXT, allowNull: false },
  downloaderCode: str(20), createdBy: { type: T.UUID },
  // 'app' = aplicativo (versão e código do Downloader); 'link' = link comum (migration 20261106000002).
  kind: str(10, { allowNull: false, defaultValue: "app" }),
  // APK hospedado na própria VPS (migration 20261106000003): nome em disco e tamanho. NULL = link externo.
  fileName: str(40), fileSize: { type: T.BIGINT },
});

// Loja Delta TV (migration 20270121000015): apps publicados pelo Superadmin em loja.deltatv.com.br.
export const StoreApp = def("StoreApp", "store_apps", {
  slug: str(80, { allowNull: false }), name: str(80, { allowNull: false }), platform: str(20, { allowNull: false }),
  version: str(40), summary: str(160), description: { type: T.TEXT }, changelog: { type: T.TEXT }, requirements: str(160),
  icon: str(48), screenshots: { type: T.JSONB, allowNull: false, defaultValue: [] },
  fileName: str(48), fileSize: { type: T.BIGINT }, fileExt: str(12), externalUrl: { type: T.TEXT }, downloaderCode: str(20),
  published: { type: T.BOOLEAN, allowNull: false, defaultValue: false }, featured: { type: T.BOOLEAN, allowNull: false, defaultValue: false },
  showInPanels: { type: T.BOOLEAN, allowNull: false, defaultValue: true }, sortOrder: int(0), downloads: int(0),
  downloadId: { type: T.UUID }, publishedAt: ts(), createdBy: { type: T.UUID },
});

export const DevicePairingToken = def("DevicePairingToken", "device_pairing_tokens", {
  deviceId: { type: T.UUID, allowNull: false },
  tokenHash: { type: T.CHAR(64), allowNull: false, unique: true },
  tokenEnc: { type: T.TEXT, allowNull: false },
  registrationHash: { type: T.CHAR(64), allowNull: false },
  registrationEnc: { type: T.TEXT, allowNull: false },
  expiresAt: { ...ts(), allowNull: false },
  usedAt: ts(),
  registrationUsedAt: ts(), qrLinkInProgressAt: ts(),
  attempts: int(0),
});

export const DeviceAccessKey = def("DeviceAccessKey", "device_access_keys", {
  deviceId: { type: T.UUID, allowNull: false }, keyHash: { type: T.CHAR(64), allowNull: false },
  expiresAt: { ...ts(), allowNull: false }, attempts: int(0), usedAt: ts(), invalidatedAt: ts(), requestedIp: str(64),
});
export const DeviceScopedSession = def("DeviceScopedSession", "device_scoped_sessions", {
  deviceId: { type: T.UUID, allowNull: false }, tokenHash: { type: T.CHAR(64), allowNull: false },
  expiresAt: { ...ts(), allowNull: false }, revokedAt: ts(), ip: str(64), userAgent: str(300),
});

export const DeviceSession = def("DeviceSession", "device_sessions", {
  activationId: { type: T.UUID, allowNull: false }, refreshHash: { type: T.CHAR(64), allowNull: false },
  expiresAt: { ...ts(), allowNull: false }, revokedAt: ts(), lastUsedAt: ts(), ip: str(64), userAgent: str(300),
});

export const ContentSource = def("ContentSource", "content_sources", {
  name: str(160, { allowNull: false }), kind: str(20, { allowNull: false, defaultValue: "playlist" }),
  scope: str(20, { allowNull: false, defaultValue: "partner" }), urlEnc: T.TEXT, host: str(255),
  deliveryMode: str(20, { allowNull: false, defaultValue: "redirect" }),
  signing: { type: T.JSONB, allowNull: false, defaultValue: {} },
  status: str(20, { allowNull: false, defaultValue: "active" }), notes: T.TEXT, createdBy: { type: T.UUID },
});

export const Category = def("Category", "categories", {
  sourceId: { type: T.UUID, allowNull: false }, name: str(160, { allowNull: false }), sortOrder: int(0),
});

export const Channel = def("Channel", "channels", {
  sourceId: { type: T.UUID, allowNull: false }, categoryId: { type: T.UUID }, externalId: str(120),
  name: str(200, { allowNull: false }), kind: str(20, { allowNull: false, defaultValue: "live" }),
  streamUrlEnc: { type: T.TEXT, allowNull: false }, logoUrl: T.TEXT,
  status: str(20, { allowNull: false, defaultValue: "active" }), sortOrder: int(0),
});

export const PartnerSource = sequelize.define(
  "PartnerSource",
  { partnerId: { type: T.UUID, primaryKey: true }, sourceId: { type: T.UUID, primaryKey: true } },
  { tableName: "partner_sources" },
);

export const Invoice = def("Invoice", "invoices", {
  partnerId: { type: T.UUID, allowNull: false }, competence: { type: T.CHAR(7), allowNull: false },
  deviceCount: int(0), amountCents: { type: T.INTEGER, allowNull: false }, paidCents: int(0),
  dueDate: { type: T.DATEONLY, allowNull: false }, status: str(20, { allowNull: false, defaultValue: "open" }),
  paidAt: ts(), breakdown: { type: T.JSONB, allowNull: false, defaultValue: {} },
});

export const Payment = def("Payment", "payments", {
  invoiceId: { type: T.UUID }, licenseId: { type: T.UUID },
  amountCents: { type: T.INTEGER, allowNull: false }, method: str(30),
  provider: str(30, { allowNull: false, defaultValue: "manual" }), providerRef: str(120),
  origin: str(20, { allowNull: false }), status: str(20, { allowNull: false, defaultValue: "confirmed" }),
  confirmedBy: { type: T.UUID }, note: str(500), paidAt: { ...ts(), allowNull: false, defaultValue: T.NOW },
});

export const Renewal = def("Renewal", "renewals", {
  licenseId: { type: T.UUID, allowNull: false }, planId: { type: T.UUID, allowNull: false },
  previousExpiresAt: ts(), newExpiresAt: { ...ts(), allowNull: false },
  paymentId: { type: T.UUID }, createdBy: { type: T.UUID },
});

// Estoque de licenças do revendedor (migration 20261026000001). O saldo é gravado por SQL atômico (stock.service.js).
export const LicenseStockLedger = def("LicenseStockLedger", "license_stock_ledger", {
  partnerId: { type: T.UUID, allowNull: false }, months: { type: T.INTEGER, allowNull: false },
  delta: { type: T.INTEGER, allowNull: false }, balanceAfter: { type: T.INTEGER, allowNull: false },
  kind: str(16, { allowNull: false }), counterpartyPartnerId: { type: T.UUID }, transferId: { type: T.UUID },
  deviceId: { type: T.UUID }, licenseId: { type: T.UUID }, unitPriceCents: { type: T.INTEGER },
  note: str(500), actorUserId: { type: T.UUID }, actorName: str(160),
}, { updatedAt: false });

// Histórico imutável de uma licença (tabela license_events, migration 20261018000004): compra, ativação, transferência...
export const LicenseEvent = def("LicenseEvent", "license_events", {
  licenseId: { type: T.UUID, allowNull: false }, partnerId: { type: T.UUID },
  event: str(16, { allowNull: false }), fromDeviceId: { type: T.UUID }, toDeviceId: { type: T.UUID },
  actorType: str(12, { allowNull: false }), actorId: { type: T.UUID },
  metadata: { type: T.JSONB, allowNull: false, defaultValue: {} },
}, { updatedAt: false });

// Pix (migration 20261028000001): tabela de preços das licenças e cobranças (QR Codes) geradas.
export const LicensePrice = def("LicensePrice", "license_prices", {
  partnerId: { type: T.UUID }, months: { type: T.INTEGER, allowNull: false },
  priceCents: { type: T.INTEGER, allowNull: false }, active: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
});

// Crédito pré-pago do revendedor (migration 20261104000001). O saldo fica em credit_wallets (SQL atômico em credits/credit-ledger.js).
export const CreditLedger = def("CreditLedger", "credit_ledger", {
  partnerId: { type: T.UUID, allowNull: false }, kind: str(16, { allowNull: false }),
  delta: { type: T.BIGINT, allowNull: false }, balanceAfter: { type: T.BIGINT, allowNull: false },
  rateCents: { type: T.INTEGER }, months: { type: T.INTEGER }, quantity: { type: T.INTEGER }, unitPriceCredits: { type: T.INTEGER },
  chargeId: { type: T.UUID }, note: str(300), actorUserId: { type: T.UUID }, actorName: str(160),
}, { updatedAt: false });
export const CreditRate = def("CreditRate", "credit_rates", { partnerId: { type: T.UUID }, rateCents: { type: T.INTEGER, allowNull: false } });
export const CreditPrice = def("CreditPrice", "credit_prices", {
  partnerId: { type: T.UUID }, months: { type: T.INTEGER, allowNull: false }, priceCredits: { type: T.INTEGER, allowNull: false },
  active: { type: T.BOOLEAN, allowNull: false, defaultValue: true },
});

export const PixCharge = def("PixCharge", "pix_charges", {
  // partnerId NULL = compra de licença pelo site (purpose 'license')
  partnerId: { type: T.UUID },
  purpose: str(10, { allowNull: false }),
  invoiceId: { type: T.UUID },
  months: { type: T.INTEGER }, quantity: { type: T.INTEGER }, unitPriceCents: { type: T.INTEGER },
  amountCents: { type: T.INTEGER, allowNull: false }, provider: str(30, { allowNull: false }), providerRef: str(120),
  status: str(16, { allowNull: false, defaultValue: "pending" }),
  qrCode: { type: T.TEXT }, qrCodeBase64: { type: T.TEXT }, ticketUrl: { type: T.TEXT },
  expiresAt: { ...ts(), allowNull: false }, paidAt: ts(), paidAmountCents: { type: T.INTEGER }, fulfilledAt: ts(),
  paymentId: { type: T.UUID }, error: str(500), createdBy: { type: T.UUID }, lastCheckedAt: ts(),
  // Compra pelo site (migration 20261102000001): TV que recebe a licença, e-mail de quem paga e licença criada/renovada.
  mac: { type: T.CHAR(17) }, payerEmail: str(200), licenseId: { type: T.UUID },
  panelId: { type: T.UUID }, panelUntil: ts(), // painel IPTV extra (purpose 'extra')
  emergency: { type: T.JSONB }, // renovação emergencial do Revenda Pro (purpose 'panel')
});

// Caso financeiro aberto por devolução Pix; não altera saldo nem presume recebimento.
export const PixRefundCase = def("PixRefundCase", "pix_refund_cases", {
  chargeId: { type: T.UUID, allowNull: false, unique: true },
  amountCents: { type: T.INTEGER, allowNull: false },
  status: str(24, { allowNull: false, defaultValue: "pending" }),
  decision: str(32), notes: T.TEXT, resolvedAt: ts(), resolvedBy: { type: T.UUID },
});


// Clientes do revendedor (migration 20261029000001): agenda privada por MAC (nome, contato, valor, vencimento).
export const ResellerClient = def("ResellerClient", "reseller_clients", {
  deviceId: { type: T.UUID }, // referência canônica opcional, nunca substitui MAC de apps antigos
  // aparelhos do mesmo cliente: id da linha principal (o gatilho do banco mantém os dados do cliente iguais no grupo)
  groupId: { type: T.UUID },
  partnerId: { type: T.UUID, allowNull: false }, mac: { type: T.CHAR(17), allowNull: false },
  name: str(160, { allowNull: false }), phone: str(30), address: str(300),
  priceCents: { type: T.INTEGER }, dueDate: { type: T.DATEONLY }, notes: str(500),
});

export const WebhookEvent = def("WebhookEvent", "webhook_events", {
  provider: str(30, { allowNull: false }), eventId: str(120, { allowNull: false }),
  payload: { type: T.JSONB, allowNull: false }, status: str(20, { allowNull: false, defaultValue: "received" }),
  error: T.TEXT, processedAt: ts(),
});

export const AuditLog = sequelize.define(
  "AuditLog",
  {
    id: { type: T.BIGINT, primaryKey: true, autoIncrement: true },
    actorType: { type: T.STRING(20), allowNull: false }, actorId: T.STRING(64),
    action: { type: T.STRING(80), allowNull: false }, entityType: T.STRING(40), entityId: T.STRING(64),
    result: { type: T.STRING(10), allowNull: false, defaultValue: "success" }, ip: T.STRING(64),
    metadata: { type: T.JSONB, allowNull: false, defaultValue: {} },
  },
  { tableName: "audit_logs", updatedAt: false },
);

ClientApp.hasOne(PartnerApp, { foreignKey: "clientAppId" });
PartnerApp.belongsTo(ClientApp, { foreignKey: "clientAppId" });
Partner.hasMany(PartnerApp, { foreignKey: "partnerId" });
PartnerApp.belongsTo(Partner, { foreignKey: "partnerId" });
PartnerCode.hasMany(PartnerApp, { foreignKey: "partnerCodeId" });
PartnerApp.belongsTo(PartnerCode, { foreignKey: "partnerCodeId" });
ClientApp.hasMany(Device, { foreignKey: "clientAppId" });
Device.belongsTo(ClientApp, { foreignKey: "clientAppId" });
Partner.hasMany(WhiteLabelApp, { foreignKey: "partnerId" });
WhiteLabelApp.belongsTo(Partner, { foreignKey: "partnerId" });
WhiteLabelApp.hasOne(WhiteLabelAppAppearance, { foreignKey: "appId", as: "appearance" });
WhiteLabelAppAppearance.belongsTo(WhiteLabelApp, { foreignKey: "appId" });
WhiteLabelApp.hasMany(WhiteLabelAppServer, { foreignKey: "appId", as: "servers" });
WhiteLabelAppServer.belongsTo(WhiteLabelApp, { foreignKey: "appId" });
WhiteLabelApp.hasMany(WhiteLabelAppActivation, { foreignKey: "appId", as: "activations" });
WhiteLabelAppActivation.belongsTo(WhiteLabelApp, { foreignKey: "appId" });
WhiteLabelApp.hasMany(WhiteLabelAppPayment, { foreignKey: "appId", as: "payments" });
WhiteLabelAppPayment.belongsTo(WhiteLabelApp, { foreignKey: "appId" });
/* ---------- Associações ---------- */
Plan.hasMany(License, { foreignKey: "planId" });
License.belongsTo(Plan, { foreignKey: "planId" });
Customer.hasMany(License, { foreignKey: "customerId" });
License.belongsTo(Customer, { foreignKey: "customerId" });
License.hasMany(Activation, { foreignKey: "licenseId" });
Activation.belongsTo(License, { foreignKey: "licenseId" });
Activation.belongsTo(License, { foreignKey: "grantedLicenseId", as: "GrantedLicense" });
// Ativações cuja licença veio do estoque do revendedor (granted_license_id): sem isto a licença nunca "enxerga" o aparelho.
License.hasMany(Activation, { foreignKey: "grantedLicenseId", as: "GrantedActivations" });
License.belongsTo(Partner, { foreignKey: "ownerPartnerId", as: "Owner" });
License.hasMany(LicenseEvent, { foreignKey: "licenseId" });
LicenseEvent.belongsTo(License, { foreignKey: "licenseId" });
Partner.hasMany(Activation, { foreignKey: "partnerId" });
Activation.belongsTo(Partner, { foreignKey: "partnerId" });
Partner.hasMany(PartnerProvider, { foreignKey: "partnerId" });
PartnerProvider.belongsTo(Partner, { foreignKey: "partnerId" });
PartnerProvider.hasMany(Activation, { foreignKey: "providerId" });
Activation.belongsTo(PartnerProvider, { foreignKey: "providerId" });
Partner.hasMany(PartnerCode, { foreignKey: "partnerId" });
PartnerCode.belongsTo(Partner, { foreignKey: "partnerId" });
PartnerCode.hasMany(Activation, { foreignKey: "partnerCodeId" });
Activation.belongsTo(PartnerCode, { foreignKey: "partnerCodeId" });
LicenseStockLedger.belongsTo(Partner, { foreignKey: "partnerId" });
LicenseStockLedger.belongsTo(Partner, { foreignKey: "counterpartyPartnerId", as: "counterparty" });
PartnerCode.hasMany(CodeServerPool, { foreignKey: "codeId", as: "serverPool" });
CodeServerPool.belongsTo(PartnerCode, { foreignKey: "codeId" });
CodeServerPool.belongsTo(PartnerProvider, { foreignKey: "providerId", as: "server" });
PartnerProvider.hasMany(PartnerCode, { foreignKey: "providerId" });
PartnerCode.belongsTo(PartnerProvider, { foreignKey: "providerId", as: "provider" });
Device.hasMany(Activation, { foreignKey: "deviceId" });
Activation.belongsTo(Device, { foreignKey: "deviceId" });
WebAccess.belongsTo(Device, { foreignKey: "deviceId" });
Device.hasOne(WebAccess, { foreignKey: "deviceId" });
WebAccess.belongsTo(Partner, { foreignKey: "partnerId" });
WebAccess.belongsTo(AdminUser,{foreignKey:"createdBy",as:"issuerUser"});
WebAccess.belongsTo(Partner,{foreignKey:"contentOwnerPartnerId",as:"contentOwner"});
WebAccess.belongsTo(PartnerCode,{foreignKey:"sourcePartnerCodeId",as:"sourceCode"});
Partner.hasMany(WebAccess, { foreignKey: "partnerId" });
Device.hasMany(DevicePairingToken, { foreignKey: "deviceId" });
DevicePairingToken.belongsTo(Device, { foreignKey: "deviceId" });
Activation.hasMany(DeviceSession, { foreignKey: "activationId" });
DeviceSession.belongsTo(Activation, { foreignKey: "activationId" });
Partner.hasMany(Invoice, { foreignKey: "partnerId" });
Invoice.belongsTo(Partner, { foreignKey: "partnerId" });
Invoice.hasMany(Payment, { foreignKey: "invoiceId" });
Payment.belongsTo(Invoice, { foreignKey: "invoiceId" });
License.hasMany(Payment, { foreignKey: "licenseId" });
Payment.belongsTo(License, { foreignKey: "licenseId" });
Partner.hasMany(ResellerClient, { foreignKey: "partnerId" });
ResellerClient.belongsTo(Partner, { foreignKey: "partnerId" });
Partner.hasMany(PixCharge, { foreignKey: "partnerId" });
PixCharge.belongsTo(Partner, { foreignKey: "partnerId" });
Invoice.hasMany(PixCharge, { foreignKey: "invoiceId" });
PixCharge.belongsTo(Invoice, { foreignKey: "invoiceId" });
LicensePrice.belongsTo(Partner, { foreignKey: "partnerId" });
CreditLedger.belongsTo(Partner, { foreignKey: "partnerId" });
CreditRate.belongsTo(Partner, { foreignKey: "partnerId" });
CreditPrice.belongsTo(Partner, { foreignKey: "partnerId" });
License.hasMany(Renewal, { foreignKey: "licenseId" });
Renewal.belongsTo(License, { foreignKey: "licenseId" });
Renewal.belongsTo(Plan, { foreignKey: "planId" });
AdminUser.belongsTo(Partner, { foreignKey: "partnerId" });
AdminUser.hasMany(AuthSession, { foreignKey: "adminUserId" });
AdminUser.hasOne(AdminUserProfile, { foreignKey: "adminUserId" });
ContentSource.hasMany(Category, { foreignKey: "sourceId" });
ContentSource.hasMany(Channel, { foreignKey: "sourceId" });
Category.hasMany(Channel, { foreignKey: "categoryId" });
Channel.belongsTo(Category, { foreignKey: "categoryId" });
Channel.belongsTo(ContentSource, { foreignKey: "sourceId" });
ContentSource.belongsToMany(Partner, { through: PartnerSource, foreignKey: "sourceId", otherKey: "partnerId" });
Partner.belongsToMany(ContentSource, { through: PartnerSource, foreignKey: "partnerId", otherKey: "sourceId" });

export { sequelize };

export const PlatformSetting = sequelize.define("PlatformSetting", {
  key: { type: T.STRING(80), primaryKey: true }, value: { type: T.JSONB, allowNull: false },
}, { tableName: "platform_settings", timestamps: false });
export const DeviceTrial = sequelize.define("DeviceTrial", {
  mac: { type: T.STRING(17), primaryKey: true }, licenseId: { type: T.UUID },
  status: { type: T.STRING(30), allowNull: false }, startsAt: ts(), expiresAt: ts(),
}, { tableName: "device_trials", timestamps: false });

export const PermissionRole = def("PermissionRole", "permission_roles", {
 name:str(80,{allowNull:false}),baseRole:str(20,{allowNull:false}),permissions:{type:T.JSONB,allowNull:false,defaultValue:[]},
});
export const ImpersonationGrant = def("ImpersonationGrant", "impersonation_grants", {
 actorId:{type:T.UUID,allowNull:false},targetId:{type:T.UUID,allowNull:false},sessionId:{type:T.UUID,allowNull:false},
 expiresAt:{...ts(),allowNull:false},revokedAt:ts(),reason:str(500,{allowNull:false}),
});
