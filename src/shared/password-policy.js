import { Partner } from "../db/models/index.js";
import { AppError } from "./errors.js";

/** Contas do Revenda Pro aceitam senha de 8 caracteres; admin e os outros portais continuam com 12. */
export async function assertPasswordLength(user, password, transaction) {
  if (password.length >= 12) return;
  const partner = user.role === "partner" && user.partnerId
    ? await Partner.findByPk(user.partnerId, { attributes: ["panelPlan"], transaction }) : null;
  if (!partner?.panelPlan) throw new AppError(422, "PASSWORD_TOO_SHORT", "Use uma senha com pelo menos 12 caracteres.");
}
