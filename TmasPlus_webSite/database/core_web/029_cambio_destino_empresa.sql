-- 029: cambio de destino en viajes EMPRESARIALES aprobado por la empresa (no por el pasajero).
-- ESTADO: APLICADA en produccion (core, proyecto aplicacioncore) el 2026-12-22 por orden expresa del usuario.
-- Verificado tras aplicar: columnas nuevas, 3 funciones, vista y politica existen; sin filas con origen nulo.
-- Pendiente: prueba de punta a punta con un viaje empresarial STARTED de prueba.
-- Depende de: 026 (reserva_cambio_destino, persona_actual, contactos de confianza) y 024 (empresa_colaborador.es_aprobador).
--
-- Regla de negocio:
--  * Si la reserva esta en reserva_empresa, el cambio de destino propuesto por el conductor NO lo responde el pasajero:
--    lo decide la empresa. Basta UNA decision (la primera gana); las demas reciben "Solicitud no disponible".
--  * Pueden decidir: admin del sistema (cualquier empresa), la cuenta de la empresa (solo la suya) y un aprobador
--    activo de esa empresa (empresa_colaborador.es_aprobador). El pasajero solo es notificado.
--  * Quien decide puede, al aprobar, cambiar la direccion propuesta. La empresa/admin tambien puede cambiar el destino
--    de un viaje STARTED sin que el conductor lo pida (queda registrado como origen='EMPRESA', ya ACEPTADO).
--  * Viajes NO empresariales: sin cambios (sigue respondiendo el cliente con responder_cambio_destino).
--  * NO toca tarifas: el cobro final se sigue calculando al terminar el viaje (verificado: calcular_costo_total y
--    trg_reserva_empresa_sincroniza_cobro no dependen del destino).
--
-- Cambios:
--  1) reserva_cambio_destino: +id_empresa, +aprobado_por, +origen ('CONDUCTOR'|'EMPRESA').
--  2) _puede_decidir_cambio_destino(uuid): helper de permisos (admin / empresa propia / aprobador de la empresa).
--  3) RLS select ampliada con ese helper (para Realtime y lectura en la web).
--  4) solicitar_cambio_destino: ahora guarda id_empresa y devuelve los aprobadores a notificar. (reemplaza la de 026)
--  5) responder_cambio_destino: rechaza responder si el viaje es empresarial. (reemplaza la de 026)
--  6) web_responder_cambio_destino(...): aprobar/rechazar (con direccion alternativa opcional).
--  7) web_empresa_cambiar_destino(...): cambio directo por empresa/admin en viaje STARTED.
--  8) Vista web_empresa_cambios_destino para la bandeja de la web.
--
-- Riesgos al aplicar:
--  - UPDATE de reserva.destino_*: dispara reserva_events_webhook (se espera que la Edge Function solo actue ante cambios
--    de estado: confirmar en bookingWebhookDispatcher) y triggers de costo (no dependen del destino).
--  - Reemplaza dos funciones de 026 (misma firma). Las apps antiguas siguen funcionando para viajes no empresariales;
--    en empresariales el pasajero con app vieja vera el modal y recibira el error "lo aprueba la empresa".
-- Verificacion: SELECT column_name FROM information_schema.columns WHERE table_name='reserva_cambio_destino';
--  SELECT proname FROM pg_proc WHERE proname IN ('web_responder_cambio_destino','web_empresa_cambiar_destino');
--  Prueba con un viaje empresarial STARTED de prueba: conductor propone -> admin/empresa aprueba en la web -> reserva.destino_* cambia.
-- Reversion: DROP VIEW public.web_empresa_cambios_destino;
--  DROP FUNCTION public.web_responder_cambio_destino(uuid,boolean,text,numeric,numeric),
--   public.web_empresa_cambiar_destino(uuid,text,numeric,numeric), public._puede_decidir_cambio_destino(uuid);
--  Restaurar la politica reserva_cambio_destino_select y las dos funciones de 026 (re-ejecutar sus bloques);
--  ALTER TABLE public.reserva_cambio_destino DROP COLUMN origen, DROP COLUMN aprobado_por, DROP COLUMN id_empresa;
BEGIN;
SET LOCAL lock_timeout='5s';

-- 1) Columnas nuevas
ALTER TABLE public.reserva_cambio_destino
 ADD COLUMN IF NOT EXISTS id_empresa uuid REFERENCES public.perfil_empresa(id_persona),
 ADD COLUMN IF NOT EXISTS aprobado_por uuid REFERENCES public.persona(id),
 ADD COLUMN IF NOT EXISTS origen text NOT NULL DEFAULT 'CONDUCTOR' CHECK (origen IN ('CONDUCTOR','EMPRESA'));
CREATE INDEX IF NOT EXISTS reserva_cambio_destino_empresa_idx
 ON public.reserva_cambio_destino(id_empresa,estado,creado_en DESC) WHERE id_empresa IS NOT NULL;

-- 2) Permisos: admin del sistema, cuenta de la empresa (solo la suya) o aprobador activo de la empresa.
CREATE OR REPLACE FUNCTION public._puede_decidir_cambio_destino(p_empresa uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT p_empresa IS NOT NULL AND (
  public.es_admin()
  OR p_empresa=public.empresa_actual_id()
  OR EXISTS(SELECT 1 FROM public.empresa_colaborador ec
   WHERE ec.id_empresa=p_empresa AND ec.id_persona=public.persona_actual() AND ec.es_aprobador AND ec.activo))
$$;
REVOKE ALL ON FUNCTION public._puede_decidir_cambio_destino(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._puede_decidir_cambio_destino(uuid) TO authenticated;

-- 3) RLS: lectura tambien para quien puede decidir (la web se suscribe por Realtime; RLS aplica).
DROP POLICY IF EXISTS reserva_cambio_destino_select ON public.reserva_cambio_destino;
CREATE POLICY reserva_cambio_destino_select ON public.reserva_cambio_destino FOR SELECT TO authenticated
 USING (id_conductor=public.persona_actual() OR id_cliente=public.persona_actual()
  OR public._puede_decidir_cambio_destino(id_empresa));

-- 4) El conductor propone: ahora marca la empresa y devuelve a quien notificar.
CREATE OR REPLACE FUNCTION public.solicitar_cambio_destino(p_reserva uuid, p_direccion text, p_lat numeric, p_lng numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); r record; nid uuid; nom text; eid uuid; aprob jsonb := '[]'::jsonb;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 IF coalesce(trim(p_direccion),'')='' OR p_lat IS NULL OR p_lng IS NULL
  OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
 THEN RAISE EXCEPTION 'Direccion invalida'; END IF;
 SELECT id,id_cliente,id_conductor,estado::text AS estado INTO r FROM public.reserva WHERE id=p_reserva FOR UPDATE;
 IF NOT FOUND OR r.id_conductor IS DISTINCT FROM yo THEN RAISE EXCEPTION 'Reserva no disponible' USING ERRCODE='42501'; END IF;
 IF r.estado<>'STARTED' OR r.id_cliente IS NULL THEN RAISE EXCEPTION 'El viaje debe estar en curso'; END IF;
 SELECT id_empresa INTO eid FROM public.reserva_empresa WHERE id_reserva=p_reserva;
 UPDATE public.reserva_cambio_destino SET estado='CANCELADO',respondido_en=now() WHERE id_reserva=p_reserva AND estado='PENDIENTE';
 INSERT INTO public.reserva_cambio_destino(id_reserva,id_conductor,id_cliente,destino_direccion,destino_lat,destino_lng,id_empresa)
 VALUES(p_reserva,yo,r.id_cliente,trim(p_direccion),p_lat,p_lng,eid) RETURNING id INTO nid;
 IF eid IS NOT NULL THEN
  SELECT coalesce(jsonb_agg(ec.id_persona),'[]'::jsonb) INTO aprob
  FROM public.empresa_colaborador ec WHERE ec.id_empresa=eid AND ec.es_aprobador AND ec.activo;
 END IF;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('id',nid,'id_cliente',r.id_cliente,'nombre_conductor',nom,'id_empresa',eid,'aprobadores',aprob);
END $$;
REVOKE ALL ON FUNCTION public.solicitar_cambio_destino(uuid,text,numeric,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.solicitar_cambio_destino(uuid,text,numeric,numeric) TO authenticated;

-- 5) El pasajero NO responde en viajes empresariales (lo decide la empresa).
CREATE OR REPLACE FUNCTION public.responder_cambio_destino(p_id uuid, p_acepta boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); c public.reserva_cambio_destino; est text; contactos jsonb := '[]'::jsonb; nom text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 SELECT * INTO c FROM public.reserva_cambio_destino WHERE id=p_id AND id_cliente=yo AND estado='PENDIENTE' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no disponible'; END IF;
 IF c.id_empresa IS NOT NULL THEN RAISE EXCEPTION 'Este viaje es empresarial: el cambio de destino lo aprueba tu empresa'; END IF;
 SELECT estado::text INTO est FROM public.reserva WHERE id=c.id_reserva FOR UPDATE;
 IF p_acepta AND est IS DISTINCT FROM 'STARTED' THEN
  UPDATE public.reserva_cambio_destino SET estado='CANCELADO',respondido_en=now() WHERE id=p_id;
  RAISE EXCEPTION 'El viaje ya no esta en curso';
 END IF;
 UPDATE public.reserva_cambio_destino SET estado=CASE WHEN p_acepta THEN 'ACEPTADO' ELSE 'RECHAZADO' END,respondido_en=now() WHERE id=p_id;
 IF p_acepta THEN
  UPDATE public.reserva SET destino_direccion=c.destino_direccion,destino_lat=c.destino_lat,destino_lng=c.destino_lng WHERE id=c.id_reserva;
  SELECT coalesce(jsonb_agg(id_contacto),'[]'::jsonb) INTO contactos
  FROM public.contacto_confianza WHERE id_cliente=yo AND estado='ACEPTADO';
 END IF;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('estado',CASE WHEN p_acepta THEN 'ACEPTADO' ELSE 'RECHAZADO' END,
  'id_conductor',c.id_conductor,'id_reserva',c.id_reserva,'direccion',c.destino_direccion,
  'contactos',contactos,'nombre_cliente',nom);
END $$;
REVOKE ALL ON FUNCTION public.responder_cambio_destino(uuid,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.responder_cambio_destino(uuid,boolean) TO authenticated;

-- 6) Decision de la empresa (web): aprobar/rechazar; al aprobar puede cambiar la direccion propuesta.
CREATE OR REPLACE FUNCTION public.web_responder_cambio_destino(
 p_id uuid, p_acepta boolean, p_direccion text DEFAULT NULL, p_lat numeric DEFAULT NULL, p_lng numeric DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); c public.reserva_cambio_destino; est text; contactos jsonb := '[]'::jsonb;
 nom_cli text; nom_apr text; dir text; lat numeric; lng numeric; modificada boolean := false;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 SELECT * INTO c FROM public.reserva_cambio_destino WHERE id=p_id AND estado='PENDIENTE' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no disponible: ya fue respondida o cancelada'; END IF;
 IF c.id_empresa IS NULL OR NOT public._puede_decidir_cambio_destino(c.id_empresa)
 THEN RAISE EXCEPTION 'No autorizado para decidir este cambio de destino' USING ERRCODE='42501'; END IF;
 dir:=c.destino_direccion; lat:=c.destino_lat; lng:=c.destino_lng;
 IF p_acepta AND coalesce(trim(p_direccion),'')<>'' THEN
  IF p_lat IS NULL OR p_lng IS NULL OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
  THEN RAISE EXCEPTION 'Direccion invalida'; END IF;
  modificada:=(trim(p_direccion)<>c.destino_direccion);
  dir:=trim(p_direccion); lat:=p_lat; lng:=p_lng;
 END IF;
 SELECT estado::text INTO est FROM public.reserva WHERE id=c.id_reserva FOR UPDATE;
 IF p_acepta AND est IS DISTINCT FROM 'STARTED' THEN
  UPDATE public.reserva_cambio_destino SET estado='CANCELADO',respondido_en=now() WHERE id=p_id;
  RAISE EXCEPTION 'El viaje ya no esta en curso';
 END IF;
 UPDATE public.reserva_cambio_destino
 SET estado=CASE WHEN p_acepta THEN 'ACEPTADO' ELSE 'RECHAZADO' END, respondido_en=now(), aprobado_por=yo,
     destino_direccion=dir, destino_lat=lat, destino_lng=lng
 WHERE id=p_id;
 IF p_acepta THEN
  UPDATE public.reserva SET destino_direccion=dir,destino_lat=lat,destino_lng=lng WHERE id=c.id_reserva;
  SELECT coalesce(jsonb_agg(id_contacto),'[]'::jsonb) INTO contactos
  FROM public.contacto_confianza WHERE id_cliente=c.id_cliente AND estado='ACEPTADO';
 END IF;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom_cli FROM public.persona WHERE id=c.id_cliente;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom_apr FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('estado',CASE WHEN p_acepta THEN 'ACEPTADO' ELSE 'RECHAZADO' END,
  'id_conductor',c.id_conductor,'id_cliente',c.id_cliente,'id_reserva',c.id_reserva,'direccion',dir,
  'modificada',modificada,'contactos',contactos,'nombre_cliente',nom_cli,'nombre_aprobador',nom_apr);
END $$;
REVOKE ALL ON FUNCTION public.web_responder_cambio_destino(uuid,boolean,text,numeric,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.web_responder_cambio_destino(uuid,boolean,text,numeric,numeric) TO authenticated;

-- 7) Cambio directo por la empresa/admin en un viaje empresarial STARTED (sin solicitud del conductor).
CREATE OR REPLACE FUNCTION public.web_empresa_cambiar_destino(p_reserva uuid, p_direccion text, p_lat numeric, p_lng numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); r record; eid uuid; nid uuid; contactos jsonb := '[]'::jsonb; nom_cli text; nom_apr text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 IF coalesce(trim(p_direccion),'')='' OR p_lat IS NULL OR p_lng IS NULL
  OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
 THEN RAISE EXCEPTION 'Direccion invalida'; END IF;
 SELECT id,id_cliente,id_conductor,estado::text AS estado INTO r FROM public.reserva WHERE id=p_reserva FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Reserva no disponible' USING ERRCODE='42501'; END IF;
 SELECT id_empresa INTO eid FROM public.reserva_empresa WHERE id_reserva=p_reserva;
 IF eid IS NULL OR NOT public._puede_decidir_cambio_destino(eid)
 THEN RAISE EXCEPTION 'No autorizado para cambiar el destino de este viaje' USING ERRCODE='42501'; END IF;
 IF r.estado<>'STARTED' OR r.id_conductor IS NULL OR r.id_cliente IS NULL THEN RAISE EXCEPTION 'El viaje debe estar en curso'; END IF;
 UPDATE public.reserva_cambio_destino SET estado='CANCELADO',respondido_en=now() WHERE id_reserva=p_reserva AND estado='PENDIENTE';
 INSERT INTO public.reserva_cambio_destino(id_reserva,id_conductor,id_cliente,destino_direccion,destino_lat,destino_lng,
  estado,respondido_en,id_empresa,aprobado_por,origen)
 VALUES(p_reserva,r.id_conductor,r.id_cliente,trim(p_direccion),p_lat,p_lng,'ACEPTADO',now(),eid,yo,'EMPRESA') RETURNING id INTO nid;
 UPDATE public.reserva SET destino_direccion=trim(p_direccion),destino_lat=p_lat,destino_lng=p_lng WHERE id=p_reserva;
 SELECT coalesce(jsonb_agg(id_contacto),'[]'::jsonb) INTO contactos
 FROM public.contacto_confianza WHERE id_cliente=r.id_cliente AND estado='ACEPTADO';
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom_cli FROM public.persona WHERE id=r.id_cliente;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom_apr FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('id',nid,'estado','ACEPTADO','id_conductor',r.id_conductor,'id_cliente',r.id_cliente,
  'id_reserva',p_reserva,'direccion',trim(p_direccion),'contactos',contactos,'nombre_cliente',nom_cli,'nombre_aprobador',nom_apr);
END $$;
REVOKE ALL ON FUNCTION public.web_empresa_cambiar_destino(uuid,text,numeric,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.web_empresa_cambiar_destino(uuid,text,numeric,numeric) TO authenticated;

-- 8) Bandeja web: admin ve todas; la empresa solo las suyas (mismo patron que web_empresa_colaboradores).
DROP VIEW IF EXISTS public.web_empresa_cambios_destino;
CREATE VIEW public.web_empresa_cambios_destino WITH (security_barrier=true) AS
SELECT c.id, c.id_reserva, c.id_empresa, r.referencia, c.estado, c.origen, c.creado_en, c.respondido_en,
 r.origen_direccion, r.origen_lat, r.origen_lng,
 c.destino_direccion, c.destino_lat, c.destino_lng,
 trim(coalesce(pc.nombre,'')||' '||coalesce(pc.apellido,'')) AS pasajero_nombre,
 trim(coalesce(pd.nombre,'')||' '||coalesce(pd.apellido,'')) AS conductor_nombre,
 trim(coalesce(pa.nombre,'')||' '||coalesce(pa.apellido,'')) AS aprobador_nombre
FROM public.reserva_cambio_destino c
JOIN public.reserva r ON r.id=c.id_reserva
LEFT JOIN public.persona pc ON pc.id=c.id_cliente
LEFT JOIN public.persona pd ON pd.id=c.id_conductor
LEFT JOIN public.persona pa ON pa.id=c.aprobado_por
WHERE c.id_empresa IS NOT NULL
 AND ((SELECT public.es_admin()) OR c.id_empresa=(SELECT public.empresa_actual_id()));
REVOKE ALL ON public.web_empresa_cambios_destino FROM PUBLIC, anon;
GRANT SELECT ON public.web_empresa_cambios_destino TO authenticated;

NOTIFY pgrst,'reload schema';
COMMIT;
