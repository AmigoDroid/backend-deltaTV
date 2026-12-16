import { Sequelize } from "sequelize";
import { env } from "../config/env.js";

const positive = (name, fallback) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export const DB_POOL_MAX = Math.min(20, Math.max(2, positive("DB_POOL_MAX", 10)));

export const sequelize = new Sequelize(env.databaseUrl, {
  dialect: "postgres",
  logging: false,
  define: { underscored: true, timestamps: true },
  // Não abrir dezenas de conexões por processo num host de 2 vCPU / 2 GB.
  // PM2 clusters multiplicam esse limite; manter DB_POOL_MAX * instâncias abaixo de max_connections.
  pool: { max: DB_POOL_MAX, min: 1, idle: 10000, acquire: 20000 },
  dialectOptions: {
    application_name: "deltatv-api",
    // Uma consulta presa não pode ocupar uma vaga do pool indefinidamente (o PostgreSQL a cancela).
    statement_timeout: positive("DB_STATEMENT_TIMEOUT_MS", 30000),
    idle_in_transaction_session_timeout: 60000,
    ...(env.dbSsl ? { ssl: { require: true, rejectUnauthorized: env.dbSslStrict } } : {}),
  },
});
// IMPORTANTE: nunca chamar sequelize.sync() — a estrutura evolui apenas por migrations.
