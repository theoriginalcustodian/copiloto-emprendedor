-- Orden y corte por páginas de «Ingresos» (`CobroStore.listar_ingresos`, E1.20b): sin este índice la
-- consulta lee todos los cobros de la cuenta y los ordena. Idempotente; lo descubre `provision.py`.
CREATE INDEX IF NOT EXISTS copiloto_cobros_tenant_fecha_ix
  ON uc_factory.copiloto_cobros (cliente_id, fecha DESC, id DESC);
