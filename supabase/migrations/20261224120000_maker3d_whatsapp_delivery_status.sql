-- Situação de entrega informada pela Evolution (colunas opcionais; a versão anterior do portal continua funcionando).
ALTER TABLE maker3d.whatsapp_outbox ADD COLUMN IF NOT EXISTS delivery_status TEXT CHECK(delivery_status IN ('server','error','delivered','read'));
ALTER TABLE maker3d.whatsapp_outbox ADD COLUMN IF NOT EXISTS delivery_checked_at TEXT;
ALTER TABLE maker3d.broadcast_deliveries ADD COLUMN IF NOT EXISTS delivery_status TEXT CHECK(delivery_status IN ('server','error','delivered','read'));
ALTER TABLE maker3d.broadcast_deliveries ADD COLUMN IF NOT EXISTS delivery_checked_at TEXT;
