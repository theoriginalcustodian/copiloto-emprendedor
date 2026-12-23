-- apps/copiloto/metering_indexes.sql — índice de lectura de `copiloto_metering` (idempotente).

-- Sirve las tres consultas de `admin_uso.resumen_uso` (consola del operador), que filtran por ventana
-- de tiempo `created_at > now() - interval` sin `cliente_id`: sin él recorren la tabla entera.
CREATE INDEX IF NOT EXISTS copiloto_metering_fecha_ix
  ON uc_factory.copiloto_metering (created_at);
