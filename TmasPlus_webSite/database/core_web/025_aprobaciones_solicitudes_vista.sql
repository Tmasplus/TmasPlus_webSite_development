-- 025_aprobaciones_solicitudes_vista.sql
-- Vista web de solicitudes en standby + RPCs app enriquecidas (solicitante, aprobador, empresa).
-- Ejecutar después de 024_aprobaciones_empresa.sql.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- =====================================================================================================
-- 1. Vista web: solicitudes empresariales (admin + portal empresa)
-- =====================================================================================================

DROP VIEW IF EXISTS public.web_empresa_solicitudes_viaje;
CREATE VIEW public.web_empresa_solicitudes_viaje WITH (security_barrier = true) AS
SELECT
  s.id,
  s.id_empresa,
  coalesce(d.nombre_comercial, e.razon_social) AS empresa_nombre,
  s.id_colaborador,
  trim(concat_ws(' ', pc.nombre, pc.apellido)) AS colaborador_nombre,
  pc.email AS colaborador_email,
  pc.telefono AS colaborador_telefono,
  s.id_aprobador,
  trim(concat_ws(' ', pa.nombre, pa.apellido)) AS aprobador_nombre,
  pa.email AS aprobador_email,
  s.id_reserva,
  s.estado,
  s.origen_direccion,
  s.origen_lat,
  s.origen_lng,
  s.destino_direccion,
  s.destino_lat,
  s.destino_lng,
  s.id_categoria,
  s.tipo_reserva,
  s.solicitado_en,
  s.distancia_km,
  s.duracion_seg,
  s.precio_estimado,
  s.costo_estimado,
  s.centro_costo,
  s.observaciones,
  s.payload,
  s.nota_aprobador,
  s.creado_en,
  s.actualizado_en,
  s.decidido_en,
  s.lanzado_en
FROM public.empresa_solicitud_viaje s
JOIN public.perfil_empresa e ON e.id_persona = s.id_empresa
LEFT JOIN public.empresa_detalle d ON d.id_empresa = s.id_empresa
JOIN public.persona pc ON pc.id = s.id_colaborador
LEFT JOIN public.persona pa ON pa.id = s.id_aprobador
WHERE (SELECT public.es_admin())
   OR s.id_empresa = (SELECT public.empresa_actual_id());

GRANT SELECT ON public.web_empresa_solicitudes_viaje TO authenticated;

-- Decidir desde web (admin o portal empresa)
CREATE OR REPLACE FUNCTION public.web_empresa_decidir_solicitud(
  p_empresa uuid,
  p_solicitud uuid,
  p_aprobar boolean,
  p_nota text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  eid uuid := public._empresa_contexto(p_empresa);
  s public.empresa_solicitud_viaje%rowtype;
BEGIN
  SELECT * INTO s FROM public.empresa_solicitud_viaje
  WHERE id = p_solicitud AND id_empresa = eid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no encontrada'; END IF;
  IF s.estado <> 'pendiente_aprobacion' THEN
    RAISE EXCEPTION 'La solicitud ya no esta pendiente de aprobacion';
  END IF;
  UPDATE public.empresa_solicitud_viaje
  SET estado = CASE WHEN p_aprobar THEN 'aprobada' ELSE 'rechazada' END,
      nota_aprobador = nullif(trim(coalesce(p_nota, '')), ''),
      decidido_en = now(),
      actualizado_en = now()
  WHERE id = p_solicitud;
END $$;

REVOKE ALL ON FUNCTION public.web_empresa_decidir_solicitud(uuid, uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.web_empresa_decidir_solicitud(uuid, uuid, boolean, text) TO authenticated;

-- =====================================================================================================
-- 2. App: listados enriquecidos (nombres + empresa)
-- =====================================================================================================

DROP FUNCTION IF EXISTS public.app_empresa_mis_solicitudes(text);
CREATE OR REPLACE FUNCTION public.app_empresa_mis_solicitudes(p_estado text DEFAULT NULL)
RETURNS TABLE(
  id uuid,
  id_empresa uuid,
  empresa_nombre text,
  id_colaborador uuid,
  colaborador_nombre text,
  id_aprobador uuid,
  aprobador_nombre text,
  id_reserva uuid,
  estado text,
  origen_direccion text,
  origen_lat double precision,
  origen_lng double precision,
  destino_direccion text,
  destino_lat double precision,
  destino_lng double precision,
  id_categoria integer,
  tipo_reserva text,
  solicitado_en timestamptz,
  distancia_km numeric,
  duracion_seg integer,
  precio_estimado numeric,
  costo_estimado numeric,
  centro_costo varchar,
  observaciones text,
  payload jsonb,
  creado_en timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT
    s.id,
    s.id_empresa,
    coalesce(d.nombre_comercial, e.razon_social)::text,
    s.id_colaborador,
    trim(concat_ws(' ', pc.nombre, pc.apellido))::text,
    s.id_aprobador,
    CASE WHEN s.id_aprobador IS NULL THEN NULL
      ELSE trim(concat_ws(' ', pa.nombre, pa.apellido))::text END,
    s.id_reserva,
    s.estado,
    s.origen_direccion,
    s.origen_lat,
    s.origen_lng,
    s.destino_direccion,
    s.destino_lat,
    s.destino_lng,
    s.id_categoria,
    s.tipo_reserva,
    s.solicitado_en,
    s.distancia_km,
    s.duracion_seg,
    s.precio_estimado,
    s.costo_estimado,
    s.centro_costo,
    s.observaciones,
    s.payload,
    s.creado_en
  FROM public.empresa_solicitud_viaje s
  JOIN public.perfil_empresa e ON e.id_persona = s.id_empresa
  LEFT JOIN public.empresa_detalle d ON d.id_empresa = s.id_empresa
  JOIN public.persona pc ON pc.id = s.id_colaborador
  LEFT JOIN public.persona pa ON pa.id = s.id_aprobador
  WHERE s.id_colaborador = public.persona_actual_id()
    AND (p_estado IS NULL OR s.estado = p_estado)
  ORDER BY s.creado_en DESC
  LIMIT 100
$$;

DROP FUNCTION IF EXISTS public.app_empresa_solicitudes_por_aprobar();
CREATE OR REPLACE FUNCTION public.app_empresa_solicitudes_por_aprobar()
RETURNS TABLE(
  id uuid,
  id_empresa uuid,
  empresa_nombre text,
  id_colaborador uuid,
  colaborador_nombre text,
  id_aprobador uuid,
  aprobador_nombre text,
  id_reserva uuid,
  estado text,
  origen_direccion text,
  origen_lat double precision,
  origen_lng double precision,
  destino_direccion text,
  destino_lat double precision,
  destino_lng double precision,
  id_categoria integer,
  tipo_reserva text,
  solicitado_en timestamptz,
  distancia_km numeric,
  duracion_seg integer,
  precio_estimado numeric,
  costo_estimado numeric,
  centro_costo varchar,
  observaciones text,
  payload jsonb,
  creado_en timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT
    s.id,
    s.id_empresa,
    coalesce(d.nombre_comercial, e.razon_social)::text,
    s.id_colaborador,
    trim(concat_ws(' ', pc.nombre, pc.apellido))::text,
    s.id_aprobador,
    CASE WHEN s.id_aprobador IS NULL THEN NULL
      ELSE trim(concat_ws(' ', pa.nombre, pa.apellido))::text END,
    s.id_reserva,
    s.estado,
    s.origen_direccion,
    s.origen_lat,
    s.origen_lng,
    s.destino_direccion,
    s.destino_lat,
    s.destino_lng,
    s.id_categoria,
    s.tipo_reserva,
    s.solicitado_en,
    s.distancia_km,
    s.duracion_seg,
    s.precio_estimado,
    s.costo_estimado,
    s.centro_costo,
    s.observaciones,
    s.payload,
    s.creado_en
  FROM public.empresa_solicitud_viaje s
  JOIN public.perfil_empresa e ON e.id_persona = s.id_empresa
  LEFT JOIN public.empresa_detalle d ON d.id_empresa = s.id_empresa
  JOIN public.persona pc ON pc.id = s.id_colaborador
  LEFT JOIN public.persona pa ON pa.id = s.id_aprobador
  JOIN public.empresa_colaborador ec
    ON ec.id_empresa = s.id_empresa
   AND ec.id_persona = public.persona_actual_id()
   AND ec.es_aprobador
   AND ec.activo
  WHERE s.estado = 'pendiente_aprobacion'
    AND (
      s.id_aprobador = public.persona_actual_id()
      OR (
        s.id_aprobador IS NULL
        AND EXISTS (
          SELECT 1 FROM public.empresa_colaborador x
          WHERE x.id_empresa = s.id_empresa
            AND x.id_persona = s.id_colaborador
            AND x.id_aprobador = public.persona_actual_id()
        )
      )
    )
  ORDER BY s.creado_en DESC
  LIMIT 100
$$;

REVOKE ALL ON FUNCTION public.app_empresa_mis_solicitudes(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.app_empresa_solicitudes_por_aprobar() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_empresa_mis_solicitudes(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.app_empresa_solicitudes_por_aprobar() TO authenticated;

COMMIT;
