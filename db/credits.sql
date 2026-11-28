-- Créditos da família (desde 28/11/2026): mensalidade e recargas entram, impressões concluídas saem. Não vencem.
CREATE TABLE IF NOT EXISTS credit_entries(id INTEGER PRIMARY KEY,family_id INTEGER NOT NULL REFERENCES families(id),kind TEXT NOT NULL CHECK(kind IN ('membership','topup','adjust','debit','refund','reversal')),cents INTEGER NOT NULL CHECK(cents<>0),description TEXT NOT NULL,project_id INTEGER REFERENCES projects(id),source_key TEXT NOT NULL UNIQUE,created_by INTEGER REFERENCES users(id),created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS maker_credit_family ON credit_entries(family_id,created);
CREATE INDEX IF NOT EXISTS maker_credit_project ON credit_entries(project_id) WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS maker_billing_credit_pending ON billing_contracts(family_id) WHERE purpose='credit' AND status IN ('creating','pending','needs_review');
