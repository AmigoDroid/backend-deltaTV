/*
 * Atualização dos apps pela Loja Delta TV.
 *
 * O app pergunta "tem versão nova para mim?" informando o sistema (android = celular/tablet, androidtv = TV/TV Box) e a
 * versão que está rodando. A versão mais nova é a do app publicado na Loja para aquele sistema (o destacado; senão o
 * "Delta TV"; senão o primeiro) — o mesmo app que aparece no painel. Publicar uma versão nova na Loja já é "lançar a
 * atualização": todas as TVs daquele sistema passam a receber o aviso.
 *
 * O app também diz a versão dele; ela fica no aparelho (devices.app_version) para os painéis mostrarem.
 */
import { Op } from "sequelize";
import { StoreApp, Device } from "../../db/models/index.js";
import { presentPublic } from "./store.service.js";
import { sameInstallation } from "../devices/device-identity.js";

export const UPDATE_PLATFORMS = ["android", "androidtv", "firetv", "windows", "linux", "macos"];

/** Números da versão ("0.50-tv" -> [0, 50]; "2.1.158" -> [2, 1, 158]). Sufixos (-tv, -beta) não contam. */
export function versionParts(v) {
  const core = String(v || "").trim().replace(/^v/i, "").split(/[-+\s]/)[0];
  return core.split(".").map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n));
}
/** <0 se a < b, 0 se iguais, >0 se a > b. Versão sem número nenhum fica abaixo de qualquer outra. */
export function compareVersions(a, b) {
  const x = versionParts(a), y = versionParts(b);
  if (!x.length || !y.length) return x.length - y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** App oficial da Loja para o sistema (mesma regra de escolha do painel). */
export async function latestStoreApp(platform) {
  const list = await StoreApp.findAll({ where: { platform, published: true, version: { [Op.ne]: null } },
    order: [["featured", "DESC"], ["sortOrder", "ASC"], ["updatedAt", "DESC"]] });
  // Celular nunca recebe uma versão marcada "-tv" (APK de TV publicado por engano no sistema Android).
  const usable = list.filter((a) => versionParts(a.version).length && (a.fileName || a.externalUrl)
    && !(platform === "android" && /-tv\b/i.test(a.version)));
  return usable.find((a) => a.featured) || usable.find((a) => /delta\s*tv/i.test(a.name || "")) || usable[0] || null;
}

/** Grava a versão do app no aparelho (só se o MAC e a instalação batem; é informação de painel, nada é liberado por ela). */
export async function noteAppVersion({ mac, installationId, deviceId, version }) {
  const v = String(version || "").trim().slice(0, 40);
  if (!v || !/^[\w.+-]{1,40}$/.test(v)) return false;
  const device = deviceId ? await Device.findByPk(deviceId) : mac ? await Device.findOne({ where: { mac: String(mac).toUpperCase() } }) : null;
  if (!device) return false;
  if (!deviceId && (!installationId || !device.lastInstallationId || !sameInstallation(device.lastInstallationId, installationId))) return false;
  if (device.appVersion !== v) await device.update({ appVersion: v });
  return true;
}

export async function checkUpdate({ platform, version, mac, installationId }) {
  if (mac && installationId) await noteAppVersion({ mac, installationId, version }).catch(() => {});
  // TV Box sem app "Android TV" na Loja usa o de Fire TV (e vice-versa): é o mesmo APK de TV.
  const app = (await latestStoreApp(platform)) || (platform === "androidtv" ? await latestStoreApp("firetv") : platform === "firetv" ? await latestStoreApp("androidtv") : null);
  if (!app) return { platform, current: version || null, updateAvailable: false, latest: null };
  const pub = presentPublic(app);
  const updateAvailable = !!version && compareVersions(app.version, version) > 0;
  return {
    platform, current: version || null, updateAvailable,
    latest: { version: app.version, name: app.name, downloadUrl: pub.downloadUrl, fileSize: pub.fileSize, changelog: pub.changelog || "",
      publishedAt: pub.publishedAt },
  };
}

/** Versão mais nova publicada por sistema (para o painel marcar as TVs desatualizadas). */
export async function latestVersions() {
  const out = {};
  for (const p of ["android", "androidtv", "firetv"]) {
    const a = await latestStoreApp(p);
    if (a) out[p] = a.version;
  }
  return out;
}
