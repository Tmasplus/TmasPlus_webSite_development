-- Ejecutar despues de 014_referrals_live_count.sql. APLICADO en produccion (core) el 2026-12-18.
-- Problema (confirmado en logs de produccion): la consulta a web_referral_codes es la que mas veces agota el
--   statement timeout (~8 s -> HTTP 500 en la web). La vista de la 014 cuenta con una subconsulta correlacionada
--   sobre persona POR CADA CODIGO (928 codigos x 1056 personas). Con rol admin tarda ~160 ms, pero para usuarios
--   `authenticated` la politica RLS de persona (id = persona_actual_id() OR es_admin() OR comparte_reserva_con(id))
--   se evalua fila a fila en cada una de esas pasadas (~1 millon de evaluaciones). Un indice no ayuda: Postgres evalua
--   la politica antes de poder usar un indice sobre upper(trim(...)).
-- Cambio: la vista cuenta UNA sola vez (agrupando persona por codigo normalizado) y une el resultado. La politica
--   RLS corre sobre ~1056 filas en vez de ~1 millon. Mismas columnas, mismo orden, mismos tipos y misma regla:
--   persona cuyo codigo_referido_usado coincide (sin mayusculas ni espacios) con el codigo, excluyendo a quien usa su
--   propio codigo. Como antes, cada usuario solo cuenta las personas que su RLS le deja ver.
-- No cambia datos, permisos ni otras vistas (web_referred_users y web_reconcile_referrals no se tocan).
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE VIEW public.web_referral_codes WITH (security_invoker=true) AS
SELECT c.id,c.id_persona AS driver_id,c.codigo AS referral_code,c.activo AS is_active,
 (COALESCE(t.n,0) - CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END)::bigint AS total_referrals,
 c.creado_en AS created_at,
 (SELECT jsonb_build_object('id',u.id,'first_name',u.first_name,'last_name',u.last_name,
  'email',u.email,'mobile',u.mobile,'user_type',u.user_type) FROM public.web_users u WHERE u.id=c.id_persona) AS driver
FROM public.codigo_referido c
LEFT JOIN (
  SELECT upper(trim(p.codigo_referido_usado)) AS k, count(*) AS n
  FROM public.persona p
  WHERE p.codigo_referido_usado IS NOT NULL
  GROUP BY 1
) t ON t.k = upper(c.codigo::text)
-- el propio dueño que uso su propio codigo (0 o 1 fila, por clave primaria) no cuenta
LEFT JOIN public.persona s ON s.id = c.id_persona
 AND upper(trim(s.codigo_referido_usado)) = upper(c.codigo::text);

NOTIFY pgrst,'reload schema';
COMMIT;

-- Comprobar (como admin en el SQL Editor): ninguna diferencia frente a la definicion anterior:
--   SELECT count(*) FROM public.web_referral_codes v JOIN public.codigo_referido c ON c.id=v.id
--   WHERE v.total_referrals IS DISTINCT FROM
--    (SELECT count(*) FROM public.persona p WHERE upper(trim(p.codigo_referido_usado))=upper(c.codigo) AND p.id<>c.id_persona);
--   -- debe devolver 0
-- Comprobar rendimiento: la web debe cargar Usuarios/Conductores sin 500; en Logs > Postgres deben bajar los
--   "canceling statement due to statement timeout" sobre web_referral_codes.
-- Revertir: volver a ejecutar solo el bloque CREATE OR REPLACE VIEW public.web_referral_codes de
--   014_referrals_live_count.sql (lineas 15-22). Mismas columnas, no requiere DROP.
