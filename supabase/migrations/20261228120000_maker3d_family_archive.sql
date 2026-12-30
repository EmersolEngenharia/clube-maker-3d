SET search_path = maker3d, pg_catalog;
-- Família inativa/arquivada: encerra a mensalidade sem apagar histórico financeiro nem pedidos.
-- Aditiva e idempotente. Famílias já cadastradas continuam ativas (archived_at nulo).
ALTER TABLE families ADD COLUMN IF NOT EXISTS archived_at TEXT;
RESET search_path;
