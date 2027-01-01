-- apps/copiloto/evento_indexes.sql — índices de lectura de `copiloto_eventos` (idempotente).
-- La provisión crea la tabla sólo con la PK; sin estos, cada lectura recorre los eventos de todas las
-- cuentas.

-- Sirve `grafo_sync_activities._leer_eventos_nuevos`: `cliente_id = ? AND id > ? ORDER BY id`.
CREATE INDEX IF NOT EXISTS copiloto_eventos_tenant_ix
  ON uc_factory.copiloto_eventos (cliente_id, id);

-- Sirve `grafo_sync_activities._leer_alta`: `cliente_id = ? AND entidad_tipo = ? AND entidad_id = ?
-- AND evento = 'creado' ORDER BY id LIMIT 1`. Parcial: sólo las altas.
CREATE INDEX IF NOT EXISTS copiloto_eventos_alta_ix
  ON uc_factory.copiloto_eventos (cliente_id, entidad_tipo, entidad_id, id)
  WHERE evento = 'creado';

-- Sirve `AfipCredentialStore.comprobacion` (cada `GET /afip/estado`): sin él, una cuenta sin confirmar
-- recorre todos sus eventos. Parcial: son pocas filas por cuenta.
CREATE INDEX IF NOT EXISTS copiloto_eventos_alta_arca_ix
  ON uc_factory.copiloto_eventos (cliente_id, entidad_id, ocurrido_en DESC)
  WHERE entidad_tipo = 'alta_arca';
