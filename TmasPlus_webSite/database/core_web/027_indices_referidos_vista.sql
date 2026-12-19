-- DESCARTADA: el cuello de botella es el RLS de persona evaluado por fila, no la falta de indices; ver
--   028_web_referral_codes_conteo_agrupado.sql. No aplicar (se conserva solo como referencia).
-- Ejecutar despues de 014_referrals_live_count.sql. NO aplicado: requiere autorizacion expresa para produccion.
-- Problema: la vista web_referral_codes calcula total_referrals con una subconsulta correlacionada sobre persona
--   (upper(trim(p.codigo_referido_usado)) = upper(c.codigo)). Sin indice sobre esa expresion, cada codigo recorre
--   toda la tabla persona: la consulta de UsersPage (driver_id IN (...)) supera el statement timeout (~8 s) y
--   PostgREST responde 500.
-- Cambios (solo indices; no cambia datos, vistas ni permisos):
--  1) persona: indice funcional con EXACTAMENTE la expresion de la vista.
--  2) codigo_referido: indice funcional sobre upper(codigo) (usado por web_referred_users) e indice por id_persona
--     (filtro driver_id de la web).
-- IMPORTANTE: CREATE INDEX CONCURRENTLY no puede ir dentro de una transaccion. Ejecutar cada sentencia por separado
--   (en el SQL Editor de Supabase, una a una; NO envolver en BEGIN/COMMIT). Evita bloquear escrituras en persona.
-- Si una sentencia falla a medias deja un indice INVALID: eliminarlo (ver "Revertir") y repetir.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_persona_codigo_referido_usado_norm
  ON public.persona ((upper(trim(codigo_referido_usado))));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_codigo_referido_codigo_upper
  ON public.codigo_referido ((upper(codigo)));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_codigo_referido_id_persona
  ON public.codigo_referido (id_persona);

ANALYZE public.persona;
ANALYZE public.codigo_referido;

-- Comprobar (antes y despues; debe pasar de Seq Scan en persona a Index Scan/Bitmap y bajar de ~8 s):
--   EXPLAIN (ANALYZE, BUFFERS)
--   SELECT driver_id, total_referrals FROM public.web_referral_codes
--   WHERE driver_id IN (SELECT id_persona FROM public.codigo_referido LIMIT 100);
-- Comprobar que no quedaron indices invalidos:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- Revertir:
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_persona_codigo_referido_usado_norm;
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_codigo_referido_codigo_upper;
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_codigo_referido_id_persona;
