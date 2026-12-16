-- DeltaTV: índices recomendados. Rode FORA de transação (não use psql -1 / --single-transaction):
--   sudo -u postgres psql -d NOME_DO_BANCO -v ON_ERROR_STOP=1 -f indices-recomendados.sql
-- CONCURRENTLY não bloqueia leituras nem escritas.
SET statement_timeout = 0;

-- Expiração de DNS emergencial: o monitor procura em toda rodada só o que ainda não foi avisado.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_code_dns_emergencies_pending
  ON code_dns_emergencies (expires_at) WHERE notified_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_device_dns_overrides_pending
  ON device_dns_overrides (expires_at) WHERE notified_at IS NULL;

-- Limpeza diária do histórico (DELETE por data).
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_provider_health_events_occurred
  ON provider_health_events (occurred_at);

ANALYZE partner_providers, provider_health, device_provider_routes, licenses;

-- Deve voltar vazio. Índice listado aqui ficou inválido (criação interrompida): DROP INDEX e rode de novo.
SELECT indexrelid::regclass AS indice_invalido FROM pg_index WHERE NOT indisvalid;
