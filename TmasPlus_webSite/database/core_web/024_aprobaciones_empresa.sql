-- 024_aprobaciones_empresa.sql
-- Usuarios aprobadores por empresa: toggle en empresa, roles en colaboradores,
-- solicitudes empresariales en standby hasta aprobación y arranque del colaborador.
-- Ejecutar completo una sola vez en el SQL Editor de Supabase (core).
-- No mueve interfaz de conductor.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- =====================================================================================================
-- 1. Empresa: activar / desactivar flujo de aprobadores
-- =====================================================================================================

ALTER TABLE public.empresa_detalle
  ADD COLUMN IF NOT EXISTS requiere_usuarios_aprobadores boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.empresa_detalle.requiere_usuarios_aprobadores IS
  'Si true, los colaboradores normales necesitan aprobación de un aprobador antes de lanzar el viaje a conductores.';

-- =====================================================================================================
-- 2. Colaborador: aprobador o asignado a un aprobador
-- =====================================================================================================

ALTER TABLE public.empresa_colaborador
  ADD COLUMN IF NOT EXISTS es_aprobador boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS id_aprobador uuid REFERENCES public.persona(id);

COMMENT ON COLUMN public.empresa_colaborador.es_aprobador IS
  'True = puede pedir viajes sin aprobación y revisar solicitudes de quienes tiene a cargo.';
COMMENT ON COLUMN public.empresa_colaborador.id_aprobador IS
  'Persona aprobadora (misma empresa). NULL = asignar después o es el propio aprobador.';

CREATE INDEX IF NOT EXISTS empresa_colaborador_aprobador_ix
  ON public.empresa_colaborador(id_empresa, id_aprobador)
  WHERE id_aprobador IS NOT NULL AND activo;

CREATE OR REPLACE FUNCTION public._empresa_colaborador_aprobacion_tg()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.es_aprobador THEN
    NEW.id_aprobador := NULL;
  ELSIF NEW.id_aprobador IS NOT NULL THEN
    IF NEW.id_aprobador = NEW.id_persona THEN
      RAISE EXCEPTION 'Un colaborador no puede ser su propio aprobador';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.empresa_colaborador a
      WHERE a.id_empresa = NEW.id_empresa
        AND a.id_persona = NEW.id_aprobador
        AND a.es_aprobador
        AND a.activo
    ) THEN
      RAISE EXCEPTION 'El aprobador debe ser un colaborador activo marcado como aprobador en la misma empresa';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_empresa_colaborador_aprobacion ON public.empresa_colaborador;
CREATE TRIGGER trg_empresa_colaborador_aprobacion
  BEFORE INSERT OR UPDATE OF es_aprobador, id_aprobador, id_empresa, id_persona
  ON public.empresa_colaborador
  FOR EACH ROW EXECUTE FUNCTION public._empresa_colaborador_aprobacion_tg();

-- =====================================================================================================
-- 3. Solicitudes empresariales pendientes / aprobadas / lanzadas
-- =====================================================================================================

CREATE TABLE IF NOT EXISTS public.empresa_solicitud_viaje (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  id_empresa uuid NOT NULL REFERENCES public.perfil_empresa(id_persona) ON DELETE CASCADE,
  id_colaborador uuid NOT NULL REFERENCES public.persona(id),
  id_aprobador uuid REFERENCES public.persona(id),
  id_reserva uuid REFERENCES public.reserva(id) ON DELETE SET NULL,
  estado text NOT NULL DEFAULT 'pendiente_aprobacion'
    CHECK (estado IN ('pendiente_aprobacion','aprobada','rechazada','lanzada','cancelada')),
  -- Payload del viaje (suficiente para recrear la reserva al lanzar).
  origen_direccion text NOT NULL,
  origen_lat double precision NOT NULL,
  origen_lng double precision NOT NULL,
  destino_direccion text NOT NULL,
  destino_lat double precision NOT NULL,
  destino_lng double precision NOT NULL,
  id_categoria integer REFERENCES public.categoria_vehiculo(id),
  tipo_reserva text NOT NULL DEFAULT 'immediate'
    CHECK (tipo_reserva IN ('immediate','scheduled')),
  solicitado_en timestamptz,
  distancia_km numeric(12,3),
  duracion_seg integer,
  precio_estimado numeric(14,2),
  costo_estimado numeric(14,2),
  centro_costo varchar(80),
  observaciones text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  nota_aprobador text,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now(),
  decidido_en timestamptz,
  lanzado_en timestamptz,
  CONSTRAINT empresa_solicitud_colaborador_fk
    FOREIGN KEY (id_empresa, id_colaborador)
    REFERENCES public.empresa_colaborador(id_empresa, id_persona) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS empresa_solicitud_empresa_estado_ix
  ON public.empresa_solicitud_viaje(id_empresa, estado, creado_en DESC);
CREATE INDEX IF NOT EXISTS empresa_solicitud_colaborador_ix
  ON public.empresa_solicitud_viaje(id_colaborador, estado, creado_en DESC);
CREATE INDEX IF NOT EXISTS empresa_solicitud_aprobador_ix
  ON public.empresa_solicitud_viaje(id_aprobador, estado, creado_en DESC)
  WHERE id_aprobador IS NOT NULL;

ALTER TABLE public.empresa_solicitud_viaje ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_empresa_solicitud_select ON public.empresa_solicitud_viaje;
CREATE POLICY p_empresa_solicitud_select ON public.empresa_solicitud_viaje
  FOR SELECT TO authenticated
  USING (
    public.es_admin()
    OR id_empresa = public.empresa_actual_id()
    OR id_colaborador = public.persona_actual_id()
    OR id_aprobador = public.persona_actual_id()
  );

-- =====================================================================================================
-- 4. Guardar flag al crear/editar empresa
-- =====================================================================================================

CREATE OR REPLACE FUNCTION public._empresa_guardar_datos(p_empresa uuid, p_input jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE ciudad integer := public._ciudad_id(p_input->>'ciudad');
  rep_doc integer := public._tipo_documento_id(coalesce(public._txt(p_input,'rep_tipo_documento'),'CC'));
  fact text := lower(public._txt(p_input,'correo_facturacion'));
  req_aprob boolean := coalesce((p_input->>'requiere_usuarios_aprobadores')::boolean, false);
BEGIN
  INSERT INTO public.empresa_detalle(
    id_empresa, nombre_comercial, nit, dv, tipo_sociedad, tipo_sociedad_otra, ciiu, sitio_web,
    requiere_usuarios_aprobadores, creado_por
  )
  VALUES (
    p_empresa,
    public._txt(p_input,'nombre_comercial'),
    regexp_replace(coalesce(p_input->>'nit',''), '\D', '', 'g'),
    public._txt(p_input,'dv'),
    upper(public._txt(p_input,'tipo_empresa')),
    CASE WHEN upper(public._txt(p_input,'tipo_empresa')) = 'OTRA'
      THEN public._txt(p_input,'tipo_empresa_otra') END,
    public._txt(p_input,'ciiu'),
    public._txt(p_input,'sitio_web'),
    req_aprob,
    public.persona_actual_id()
  )
  ON CONFLICT (id_empresa) DO UPDATE SET
    nombre_comercial = EXCLUDED.nombre_comercial,
    nit = EXCLUDED.nit,
    dv = EXCLUDED.dv,
    tipo_sociedad = EXCLUDED.tipo_sociedad,
    tipo_sociedad_otra = EXCLUDED.tipo_sociedad_otra,
    ciiu = EXCLUDED.ciiu,
    sitio_web = EXCLUDED.sitio_web,
    requiere_usuarios_aprobadores = CASE
      WHEN p_input ? 'requiere_usuarios_aprobadores' THEN EXCLUDED.requiere_usuarios_aprobadores
      ELSE public.empresa_detalle.requiere_usuarios_aprobadores
    END;

  UPDATE public.empresa_sede SET
    pais = coalesce(public._txt(p_input,'pais'),'Colombia'),
    departamento = public._txt(p_input,'departamento'),
    id_ciudad = ciudad,
    direccion = public._txt(p_input,'direccion'),
    telefono = public._txt(p_input,'telefono'),
    correo = lower(public._txt(p_input,'correo_corporativo'))
  WHERE id_empresa = p_empresa AND es_principal;
  IF NOT FOUND THEN
    INSERT INTO public.empresa_sede(id_empresa, es_principal, pais, departamento, id_ciudad, direccion, telefono, correo)
    VALUES (
      p_empresa, true, coalesce(public._txt(p_input,'pais'),'Colombia'),
      public._txt(p_input,'departamento'), ciudad, public._txt(p_input,'direccion'),
      public._txt(p_input,'telefono'), lower(public._txt(p_input,'correo_corporativo'))
    );
  END IF;

  UPDATE public.empresa_contacto SET
    nombre = public._txt(p_input,'rep_nombre'),
    id_tipo_documento = rep_doc,
    numero_documento = public._txt(p_input,'rep_numero_documento'),
    correo = lower(public._txt(p_input,'rep_email')),
    telefono = public._txt(p_input,'rep_telefono')
  WHERE id_empresa = p_empresa AND tipo = 'representante_legal' AND activo;
  IF NOT FOUND THEN
    INSERT INTO public.empresa_contacto(
      id_empresa, tipo, nombre, id_tipo_documento, numero_documento, correo, telefono
    )
    VALUES (
      p_empresa, 'representante_legal', public._txt(p_input,'rep_nombre'), rep_doc,
      public._txt(p_input,'rep_numero_documento'), lower(public._txt(p_input,'rep_email')),
      public._txt(p_input,'rep_telefono')
    );
  END IF;

  -- Conserva el comportamiento de 019_parche_empresas_v2 (correo de facturación).
  IF p_input ? 'correo_facturacion' THEN
    IF fact IS NULL THEN
      UPDATE public.empresa_contacto SET activo = false, actualizado_en = now()
      WHERE id_empresa = p_empresa AND tipo = 'facturacion' AND activo;
    ELSE
      IF fact !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RAISE EXCEPTION 'Correo de facturacion no valido';
      END IF;
      UPDATE public.empresa_contacto SET correo = fact, actualizado_en = now()
      WHERE id_empresa = p_empresa AND tipo = 'facturacion' AND activo;
      IF NOT FOUND THEN
        INSERT INTO public.empresa_contacto(id_empresa, tipo, nombre, correo)
        VALUES (p_empresa, 'facturacion', 'Facturacion', fact);
      END IF;
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.web_admin_set_empresa_aprobadores(p_empresa uuid, p_activo boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.web_require_admin();
  UPDATE public.empresa_detalle
  SET requiere_usuarios_aprobadores = coalesce(p_activo, false),
      actualizado_en = now()
  WHERE id_empresa = p_empresa;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Empresa no encontrada';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.web_admin_set_empresa_aprobadores(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.web_admin_set_empresa_aprobadores(uuid, boolean) TO authenticated;

-- =====================================================================================================
-- 5. RPCs colaboradores: crear / vincular / actualizar con rol aprobador
-- =====================================================================================================

CREATE OR REPLACE FUNCTION public.web_empresa_registrar_colaborador(p_empresa uuid, p_auth_id uuid, p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  eid uuid := public._empresa_contexto(p_empresa);
  correo text := lower(public._txt(p_input,'email'));
  pid uuid;
  existente boolean := false;
  centro text := public._centro_costos_norm(public._txt(p_input,'centro_costos'));
  es_aprob boolean := coalesce((p_input->>'es_aprobador')::boolean, false);
  id_aprob uuid := nullif(p_input->>'id_aprobador','')::uuid;
  req_aprob boolean;
BEGIN
  IF correo IS NULL THEN RAISE EXCEPTION 'Correo obligatorio'; END IF;
  IF centro IS NULL THEN RAISE EXCEPTION 'El centro de costos es obligatorio'; END IF;
  IF EXISTS(SELECT 1 FROM public.persona WHERE id = eid AND bloqueado) THEN
    RAISE EXCEPTION 'La empresa esta inactiva';
  END IF;

  SELECT coalesce(d.requiere_usuarios_aprobadores, false) INTO req_aprob
  FROM public.empresa_detalle d WHERE d.id_empresa = eid;
  req_aprob := coalesce(req_aprob, false);

  IF req_aprob AND NOT es_aprob AND id_aprob IS NULL
     AND coalesce((p_input->>'asignar_despues')::boolean, false) IS NOT TRUE THEN
    -- Permitido: asignar después explícito o elegir aprobador.
    NULL;
  END IF;
  IF NOT req_aprob THEN
    es_aprob := false;
    id_aprob := NULL;
  ELSIF es_aprob THEN
    id_aprob := NULL;
  END IF;

  SELECT id INTO pid FROM public.persona WHERE lower(email) = correo;
  IF pid IS NOT NULL THEN
    existente := true;
    IF NOT EXISTS(SELECT 1 FROM public.persona_rol WHERE id_persona = pid AND rol = 'cliente') THEN
      RAISE EXCEPTION 'Ese correo pertenece a una cuenta que no es Usuario App';
    END IF;
  ELSE
    IF p_auth_id IS NULL OR NOT EXISTS(
      SELECT 1 FROM auth.users WHERE id = p_auth_id AND lower(email) = correo
    ) THEN
      RAISE EXCEPTION 'La cuenta Auth no coincide con el correo del colaborador';
    END IF;
    BEGIN
      INSERT INTO public.persona(
        auth_id, nombre, apellido, email, telefono, id_tipo_documento, numero_documento,
        id_ciudad_actual, bloqueado, verificado
      )
      VALUES (
        p_auth_id,
        public._txt(p_input,'first_name'),
        public._txt(p_input,'last_name'),
        correo,
        public._txt(p_input,'mobile'),
        public._tipo_documento_id(coalesce(public._txt(p_input,'document_type'),'CC')),
        public._txt(p_input,'document_number'),
        public._ciudad_id(p_input->>'city'),
        false,
        false
      )
      RETURNING id INTO pid;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'El correo o el telefono ya estan registrados en otra cuenta' USING DETAIL = SQLERRM;
    END;
    INSERT INTO public.persona_rol(id_persona, rol) VALUES (pid, 'cliente');
    INSERT INTO public.perfil_cliente(id_persona) VALUES (pid);
    INSERT INTO public.wallet(id_persona) VALUES (pid);
  END IF;

  IF EXISTS(SELECT 1 FROM public.empresa_colaborador WHERE id_empresa = eid AND id_persona = pid) THEN
    RAISE EXCEPTION 'Esa persona ya es colaboradora de la empresa';
  END IF;

  INSERT INTO public.empresa_colaborador(
    id_empresa, id_persona, cargo, area, centro_costos, creado_por, es_aprobador, id_aprobador
  )
  VALUES (
    eid, pid,
    public._txt(p_input,'cargo'),
    public._txt(p_input,'area'),
    centro,
    public.persona_actual_id(),
    es_aprob,
    id_aprob
  );

  RETURN jsonb_build_object('id_persona', pid, 'vinculado_existente', existente);
END $$;

CREATE OR REPLACE FUNCTION public.web_empresa_vincular_usuario_app(p_empresa uuid, p_persona uuid, p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  eid uuid := public._empresa_contexto(p_empresa);
  centro text := public._centro_costos_norm(public._txt(p_input,'centro_costos'));
  es_aprob boolean := coalesce((p_input->>'es_aprobador')::boolean, false);
  id_aprob uuid := nullif(p_input->>'id_aprobador','')::uuid;
  req_aprob boolean;
BEGIN
  IF EXISTS(SELECT 1 FROM public.persona WHERE id = eid AND bloqueado) THEN
    RAISE EXCEPTION 'La empresa esta inactiva';
  END IF;
  IF centro IS NULL THEN RAISE EXCEPTION 'El centro de costos es obligatorio'; END IF;
  IF NOT EXISTS(
    SELECT 1 FROM public.web_empresa_buscar_usuario_app(p_empresa, p_input) s WHERE s.persona_id = p_persona
  ) THEN
    RAISE EXCEPTION 'Los datos no coinciden con ese usuario';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.persona_rol WHERE id_persona = p_persona AND rol = 'cliente') THEN
    RAISE EXCEPTION 'Solo se pueden vincular Usuarios App (clientes)';
  END IF;
  IF EXISTS(SELECT 1 FROM public.empresa_colaborador WHERE id_empresa = eid AND id_persona = p_persona) THEN
    RAISE EXCEPTION 'Esa persona ya es colaboradora de la empresa';
  END IF;

  SELECT coalesce(d.requiere_usuarios_aprobadores, false) INTO req_aprob
  FROM public.empresa_detalle d WHERE d.id_empresa = eid;
  IF NOT coalesce(req_aprob, false) THEN
    es_aprob := false;
    id_aprob := NULL;
  ELSIF es_aprob THEN
    id_aprob := NULL;
  END IF;

  INSERT INTO public.empresa_colaborador(
    id_empresa, id_persona, cargo, area, centro_costos, creado_por, es_aprobador, id_aprobador
  )
  VALUES (
    eid, p_persona,
    public._txt(p_input,'cargo'),
    public._txt(p_input,'area'),
    centro,
    public.persona_actual_id(),
    es_aprob,
    id_aprob
  );
  RETURN jsonb_build_object('id_persona', p_persona, 'vinculado_existente', true);
END $$;

CREATE OR REPLACE FUNCTION public.web_empresa_actualizar_colaborador(p_empresa uuid, p_persona uuid, p_input jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  eid uuid := public._empresa_contexto(p_empresa);
  centro text := public._centro_costos_norm(public._txt(p_input,'centro_costos'));
  es_aprob boolean;
  id_aprob uuid;
  req_aprob boolean;
BEGIN
  IF centro IS NULL THEN RAISE EXCEPTION 'El centro de costos es obligatorio'; END IF;

  SELECT coalesce(d.requiere_usuarios_aprobadores, false) INTO req_aprob
  FROM public.empresa_detalle d WHERE d.id_empresa = eid;

  SELECT ec.es_aprobador, ec.id_aprobador INTO es_aprob, id_aprob
  FROM public.empresa_colaborador ec
  WHERE ec.id_empresa = eid AND ec.id_persona = p_persona;
  IF NOT FOUND THEN RAISE EXCEPTION 'Colaborador no encontrado'; END IF;

  IF p_input ? 'es_aprobador' THEN
    es_aprob := coalesce((p_input->>'es_aprobador')::boolean, false);
  END IF;
  IF p_input ? 'id_aprobador' THEN
    id_aprob := nullif(p_input->>'id_aprobador','')::uuid;
  END IF;
  IF p_input ? 'asignar_despues' AND coalesce((p_input->>'asignar_despues')::boolean, false) THEN
    id_aprob := NULL;
  END IF;

  IF NOT coalesce(req_aprob, false) THEN
    es_aprob := false;
    id_aprob := NULL;
  ELSIF es_aprob THEN
    id_aprob := NULL;
  END IF;

  UPDATE public.empresa_colaborador
  SET cargo = public._txt(p_input,'cargo'),
      area = public._txt(p_input,'area'),
      centro_costos = centro,
      es_aprobador = es_aprob,
      id_aprobador = id_aprob,
      actualizado_en = now()
  WHERE id_empresa = eid AND id_persona = p_persona;
END $$;

CREATE OR REPLACE FUNCTION public.web_empresa_asignar_aprobador(
  p_empresa uuid,
  p_persona uuid,
  p_aprobador uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE eid uuid := public._empresa_contexto(p_empresa);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.empresa_detalle d
    WHERE d.id_empresa = eid AND d.requiere_usuarios_aprobadores
  ) THEN
    RAISE EXCEPTION 'Esta empresa no tiene activados usuarios aprobadores';
  END IF;
  UPDATE public.empresa_colaborador
  SET es_aprobador = false,
      id_aprobador = p_aprobador,
      actualizado_en = now()
  WHERE id_empresa = eid
    AND id_persona = p_persona
    AND activo;
  IF NOT FOUND THEN RAISE EXCEPTION 'Colaborador no encontrado o inactivo'; END IF;
END $$;

REVOKE ALL ON FUNCTION public.web_empresa_asignar_aprobador(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.web_empresa_asignar_aprobador(uuid, uuid, uuid) TO authenticated;

-- =====================================================================================================
-- 6. Vistas web
-- =====================================================================================================

DROP VIEW IF EXISTS public.web_empresas;
CREATE VIEW public.web_empresas WITH (security_invoker = true) AS
SELECT
  e.id_persona AS id,
  e.razon_social,
  d.nombre_comercial,
  d.nit,
  d.dv,
  d.tipo_sociedad,
  d.tipo_sociedad_otra,
  d.ciiu,
  d.sitio_web,
  p.imagen_perfil AS logo_url,
  p.email AS acceso_email,
  NOT p.bloqueado AS activo,
  s.pais,
  s.departamento,
  c.nombre AS ciudad,
  s.direccion,
  s.telefono,
  s.correo AS correo_corporativo,
  rl.nombre AS rep_nombre,
  td.nombre AS rep_tipo_documento,
  rl.numero_documento AS rep_numero_documento,
  rl.correo AS rep_email,
  rl.telefono AS rep_telefono,
  e.creado_en,
  (SELECT count(*) FROM public.empresa_colaborador ec WHERE ec.id_empresa = e.id_persona AND ec.activo) AS total_colaboradores,
  (SELECT count(*) FROM public.reserva_empresa re WHERE re.id_empresa = e.id_persona) AS total_viajes,
  fc.correo AS correo_facturacion,
  coalesce(d.requiere_usuarios_aprobadores, false) AS requiere_usuarios_aprobadores
FROM public.perfil_empresa e
JOIN public.persona p ON p.id = e.id_persona
LEFT JOIN public.empresa_detalle d ON d.id_empresa = e.id_persona
LEFT JOIN public.empresa_sede s ON s.id_empresa = e.id_persona AND s.es_principal
LEFT JOIN public.ciudad c ON c.id = s.id_ciudad
LEFT JOIN public.empresa_contacto rl ON rl.id_empresa = e.id_persona AND rl.tipo = 'representante_legal' AND rl.activo
LEFT JOIN public.tipo_documento td ON td.id = rl.id_tipo_documento
LEFT JOIN public.empresa_contacto fc ON fc.id_empresa = e.id_persona AND fc.tipo = 'facturacion' AND fc.activo;

DROP VIEW IF EXISTS public.web_empresa_colaboradores;
CREATE VIEW public.web_empresa_colaboradores WITH (security_barrier = true) AS
SELECT
  ec.id AS id_vinculo,
  ec.id_empresa,
  p.id,
  p.nombre AS first_name,
  p.apellido AS last_name,
  p.email,
  p.telefono AS mobile,
  td.nombre AS document_type,
  p.numero_documento AS document_number,
  c.nombre AS city,
  ec.cargo,
  ec.area,
  ec.centro_costos,
  ec.es_aprobador,
  ec.id_aprobador,
  trim(concat_ws(' ', ap.nombre, ap.apellido)) AS aprobador_nombre,
  (
    SELECT count(*)::int
    FROM public.empresa_colaborador x
    WHERE x.id_empresa = ec.id_empresa
      AND x.id_aprobador = ec.id_persona
      AND x.activo
      AND NOT x.es_aprobador
  ) AS normales_a_cargo,
  ec.activo,
  ec.creado_en,
  p.imagen_perfil AS profile_image
FROM public.empresa_colaborador ec
JOIN public.persona p ON p.id = ec.id_persona
LEFT JOIN public.tipo_documento td ON td.id = p.id_tipo_documento
LEFT JOIN public.ciudad c ON c.id = p.id_ciudad_actual
LEFT JOIN public.persona ap ON ap.id = ec.id_aprobador
WHERE (SELECT public.es_admin()) OR ec.id_empresa = (SELECT public.empresa_actual_id());

GRANT SELECT ON public.web_empresas, public.web_empresa_colaboradores TO authenticated;

-- =====================================================================================================
-- 7. App: empresas con rol + solicitudes
-- =====================================================================================================

DROP FUNCTION IF EXISTS public.app_mis_empresas();
CREATE OR REPLACE FUNCTION public.app_mis_empresas()
RETURNS TABLE(
  id_empresa uuid,
  nombre text,
  logo_url text,
  requiere_usuarios_aprobadores boolean,
  es_aprobador boolean,
  id_aprobador uuid,
  aprobador_nombre text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT
    e.id_persona,
    coalesce(d.nombre_comercial, e.razon_social)::text,
    p.imagen_perfil,
    coalesce(d.requiere_usuarios_aprobadores, false),
    ec.es_aprobador,
    ec.id_aprobador,
    CASE WHEN ec.id_aprobador IS NULL THEN NULL
      ELSE trim(concat_ws(' ', ap.nombre, ap.apellido))::text END
  FROM public.empresa_colaborador ec
  JOIN public.perfil_empresa e ON e.id_persona = ec.id_empresa
  JOIN public.persona p ON p.id = e.id_persona
  LEFT JOIN public.empresa_detalle d ON d.id_empresa = e.id_persona
  LEFT JOIN public.persona ap ON ap.id = ec.id_aprobador
  WHERE ec.id_persona = public.persona_actual_id()
    AND ec.activo
    AND NOT p.bloqueado
  ORDER BY 2
$$;

CREATE OR REPLACE FUNCTION public.app_empresa_crear_solicitud(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  yo uuid := public.persona_actual_id();
  eid uuid := nullif(p_input->>'id_empresa','')::uuid;
  ec public.empresa_colaborador%rowtype;
  req boolean;
  sid uuid;
BEGIN
  IF yo IS NULL THEN RAISE EXCEPTION 'Sesion requerida' USING ERRCODE = '42501'; END IF;
  IF eid IS NULL THEN RAISE EXCEPTION 'Empresa obligatoria'; END IF;

  SELECT * INTO ec FROM public.empresa_colaborador
  WHERE id_empresa = eid AND id_persona = yo AND activo;
  IF NOT FOUND THEN RAISE EXCEPTION 'No estas vinculado a esa empresa'; END IF;

  SELECT coalesce(d.requiere_usuarios_aprobadores, false) INTO req
  FROM public.empresa_detalle d WHERE d.id_empresa = eid;

  IF NOT coalesce(req, false) OR ec.es_aprobador THEN
    RETURN jsonb_build_object('requiere_aprobacion', false, 'crear_reserva_directa', true);
  END IF;

  IF ec.id_aprobador IS NULL THEN
    RAISE EXCEPTION 'Aun no tienes un usuario aprobador asignado. Pidele a tu empresa que te asigne uno.';
  END IF;

  INSERT INTO public.empresa_solicitud_viaje(
    id_empresa, id_colaborador, id_aprobador, estado,
    origen_direccion, origen_lat, origen_lng,
    destino_direccion, destino_lat, destino_lng,
    id_categoria, tipo_reserva, solicitado_en,
    distancia_km, duracion_seg, precio_estimado, costo_estimado,
    centro_costo, observaciones, payload
  )
  VALUES (
    eid, yo, ec.id_aprobador, 'pendiente_aprobacion',
    public._txt(p_input,'origen_direccion'),
    (p_input->>'origen_lat')::double precision,
    (p_input->>'origen_lng')::double precision,
    public._txt(p_input,'destino_direccion'),
    (p_input->>'destino_lat')::double precision,
    (p_input->>'destino_lng')::double precision,
    nullif(p_input->>'id_categoria','')::integer,
    coalesce(nullif(p_input->>'tipo_reserva',''),'immediate'),
    coalesce(nullif(p_input->>'solicitado_en','')::timestamptz, now()),
    nullif(p_input->>'distancia_km','')::numeric,
    nullif(p_input->>'duracion_seg','')::integer,
    nullif(p_input->>'precio_estimado','')::numeric,
    nullif(p_input->>'costo_estimado','')::numeric,
    left(nullif(trim(coalesce(p_input->>'centro_costo','')), ''), 80),
    public._txt(p_input,'observaciones'),
    coalesce(p_input->'payload', '{}'::jsonb)
  )
  RETURNING id INTO sid;

  RETURN jsonb_build_object(
    'requiere_aprobacion', true,
    'crear_reserva_directa', false,
    'id_solicitud', sid,
    'estado', 'pendiente_aprobacion'
  );
END $$;

CREATE OR REPLACE FUNCTION public.app_empresa_mis_solicitudes(p_estado text DEFAULT NULL)
RETURNS SETOF public.empresa_solicitud_viaje
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.*
  FROM public.empresa_solicitud_viaje s
  WHERE s.id_colaborador = public.persona_actual_id()
    AND (p_estado IS NULL OR s.estado = p_estado)
  ORDER BY s.creado_en DESC
  LIMIT 100
$$;

CREATE OR REPLACE FUNCTION public.app_empresa_solicitudes_por_aprobar()
RETURNS SETOF public.empresa_solicitud_viaje
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.*
  FROM public.empresa_solicitud_viaje s
  JOIN public.empresa_colaborador ec
    ON ec.id_empresa = s.id_empresa
   AND ec.id_persona = public.persona_actual_id()
   AND ec.es_aprobador
   AND ec.activo
  WHERE s.estado = 'pendiente_aprobacion'
    AND (s.id_aprobador = public.persona_actual_id() OR s.id_aprobador IS NULL)
  ORDER BY s.creado_en ASC
  LIMIT 200
$$;

CREATE OR REPLACE FUNCTION public.app_empresa_decidir_solicitud(
  p_solicitud uuid,
  p_aprobar boolean,
  p_nota text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  yo uuid := public.persona_actual_id();
  s public.empresa_solicitud_viaje%rowtype;
BEGIN
  SELECT * INTO s FROM public.empresa_solicitud_viaje WHERE id = p_solicitud FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no encontrada'; END IF;
  IF s.estado <> 'pendiente_aprobacion' THEN
    RAISE EXCEPTION 'La solicitud ya no esta pendiente';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.empresa_colaborador ec
    WHERE ec.id_empresa = s.id_empresa
      AND ec.id_persona = yo
      AND ec.es_aprobador
      AND ec.activo
  ) THEN
    RAISE EXCEPTION 'Solo un aprobador de la empresa puede decidir' USING ERRCODE = '42501';
  END IF;

  UPDATE public.empresa_solicitud_viaje
  SET estado = CASE WHEN p_aprobar THEN 'aprobada' ELSE 'rechazada' END,
      id_aprobador = yo,
      nota_aprobador = nullif(trim(coalesce(p_nota,'')), ''),
      decidido_en = now(),
      actualizado_en = now()
  WHERE id = p_solicitud;

  RETURN jsonb_build_object(
    'id_solicitud', p_solicitud,
    'estado', CASE WHEN p_aprobar THEN 'aprobada' ELSE 'rechazada' END
  );
END $$;

CREATE OR REPLACE FUNCTION public.app_empresa_cancelar_solicitud(p_solicitud uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE yo uuid := public.persona_actual_id();
BEGIN
  UPDATE public.empresa_solicitud_viaje
  SET estado = 'cancelada',
      actualizado_en = now()
  WHERE id = p_solicitud
    AND id_colaborador = yo
    AND estado IN ('pendiente_aprobacion','aprobada');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se pudo cancelar la solicitud';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.app_empresa_marcar_solicitud_lanzada(
  p_solicitud uuid,
  p_reserva uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE yo uuid := public.persona_actual_id();
BEGIN
  UPDATE public.empresa_solicitud_viaje
  SET estado = 'lanzada',
      id_reserva = p_reserva,
      lanzado_en = now(),
      actualizado_en = now()
  WHERE id = p_solicitud
    AND id_colaborador = yo
    AND estado = 'aprobada';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La solicitud no esta aprobada o no te pertenece';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.app_mis_empresas() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_mis_empresas() TO authenticated;

REVOKE ALL ON FUNCTION
  public.app_empresa_crear_solicitud(jsonb),
  public.app_empresa_mis_solicitudes(text),
  public.app_empresa_solicitudes_por_aprobar(),
  public.app_empresa_decidir_solicitud(uuid, boolean, text),
  public.app_empresa_cancelar_solicitud(uuid),
  public.app_empresa_marcar_solicitud_lanzada(uuid, uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.app_empresa_crear_solicitud(jsonb),
  public.app_empresa_mis_solicitudes(text),
  public.app_empresa_solicitudes_por_aprobar(),
  public.app_empresa_decidir_solicitud(uuid, boolean, text),
  public.app_empresa_cancelar_solicitud(uuid),
  public.app_empresa_marcar_solicitud_lanzada(uuid, uuid)
TO authenticated;

COMMIT;
