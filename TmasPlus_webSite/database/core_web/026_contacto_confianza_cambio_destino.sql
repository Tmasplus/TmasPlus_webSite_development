-- 026: contacto de confianza + cambio de destino durante el viaje.
-- Objetivo:
--  1) Un cliente registra a OTRO cliente (por celular) como contacto de confianza; el otro debe aceptar.
--  2) En un viaje STARTED el conductor propone terminar en otra direccion; el cliente acepta/rechaza.
--     Al aceptar se actualiza reserva.destino_*; la app avisa al conductor y a los contactos de confianza ACEPTADOS.
-- Alcance: 2 tablas nuevas (RLS: solo lectura a participantes; escrituras SOLO via RPC SECURITY DEFINER),
--  helper persona_actual() y 8 RPC. NO toca tarifas: el precio final lo sigue calculando la app al terminar
--  (addActualsToBooking, distancia/tiempo reales, piso = minimo cotizado).
-- Riesgos al aplicar:
--  - UPDATE de reserva.destino_* al aceptar: los triggers/webhook existentes de reserva podrian reaccionar.
--    Verificar antes que bookingWebhookDispatcher no notifica por cambios de destino.
--  - buscar_cliente_por_telefono permite comprobar si un celular es cliente (devuelve solo primer nombre).
-- Verificacion: SELECT count(*) FROM public.contacto_confianza;  SELECT count(*) FROM public.reserva_cambio_destino;
--  (ambas 0 al aplicar). Probar con dos clientes de prueba y un viaje STARTED de prueba.
-- Reversion: DROP FUNCTION public.buscar_cliente_por_telefono(text), public.solicitar_contacto_confianza(uuid),
--  public.responder_contacto_confianza(uuid,boolean), public.eliminar_contacto_confianza(uuid),
--  public.listar_contactos_confianza(), public.solicitar_cambio_destino(uuid,text,numeric,numeric),
--  public.responder_cambio_destino(uuid,boolean), public.contactos_confianza_de_reserva(uuid), public.persona_actual();
--  DROP TABLE public.reserva_cambio_destino, public.contacto_confianza;
BEGIN;
SET LOCAL lock_timeout='5s';

-- persona.id del usuario autenticado (no bloqueado).
CREATE OR REPLACE FUNCTION public.persona_actual() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT id FROM public.persona WHERE auth_id=auth.uid() AND NOT bloqueado LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.persona_actual() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.persona_actual() TO authenticated;

-- ───────────── Contacto de confianza ─────────────
CREATE TABLE IF NOT EXISTS public.contacto_confianza(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 id_cliente uuid NOT NULL REFERENCES public.persona(id) ON DELETE CASCADE,
 id_contacto uuid NOT NULL REFERENCES public.persona(id) ON DELETE CASCADE,
 estado text NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE','ACEPTADO','RECHAZADO')),
 creado_en timestamptz NOT NULL DEFAULT now(),
 respondido_en timestamptz,
 UNIQUE(id_cliente,id_contacto),
 CHECK(id_cliente<>id_contacto)
);
CREATE INDEX IF NOT EXISTS contacto_confianza_contacto_idx ON public.contacto_confianza(id_contacto,estado);
ALTER TABLE public.contacto_confianza ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS contacto_confianza_select ON public.contacto_confianza;
CREATE POLICY contacto_confianza_select ON public.contacto_confianza FOR SELECT TO authenticated
 USING (id_cliente=public.persona_actual() OR id_contacto=public.persona_actual());
REVOKE ALL ON public.contacto_confianza FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.contacto_confianza TO authenticated;

-- Busca un cliente por celular (compara los ultimos 10 digitos). Devuelve solo id y primer nombre, o NULL.
CREATE OR REPLACE FUNCTION public.buscar_cliente_por_telefono(p_telefono text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); d text; r record;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 d := right(regexp_replace(coalesce(p_telefono,''),'\D','','g'),10);
 IF length(d)<10 THEN RETURN NULL; END IF;
 SELECT p.id, split_part(trim(coalesce(p.nombre,'')),' ',1) AS nombre INTO r
 FROM public.persona p
 WHERE p.id<>yo AND NOT p.bloqueado
  AND right(regexp_replace(coalesce(p.telefono,''),'\D','','g'),10)=d
  AND EXISTS(SELECT 1 FROM public.persona_rol pr WHERE pr.id_persona=p.id AND pr.rol='cliente')
 LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',r.id,'nombre',r.nombre);
END $$;
REVOKE ALL ON FUNCTION public.buscar_cliente_por_telefono(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_cliente_por_telefono(text) TO authenticated;

-- El cliente invita a otro cliente. Maximo 3 contactos vigentes (PENDIENTE o ACEPTADO).
CREATE OR REPLACE FUNCTION public.solicitar_contacto_confianza(p_id_contacto uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); prev public.contacto_confianza; cid uuid; nom text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 IF p_id_contacto IS NULL OR p_id_contacto=yo THEN RAISE EXCEPTION 'Contacto invalido'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.persona p JOIN public.persona_rol pr ON pr.id_persona=p.id
  WHERE p.id=p_id_contacto AND NOT p.bloqueado AND pr.rol='cliente')
 THEN RAISE EXCEPTION 'El contacto debe ser un cliente de T+Plus'; END IF;
 SELECT * INTO prev FROM public.contacto_confianza WHERE id_cliente=yo AND id_contacto=p_id_contacto;
 IF FOUND AND prev.estado IN ('PENDIENTE','ACEPTADO') THEN
  RETURN jsonb_build_object('id',prev.id,'estado',prev.estado,'nuevo',false);
 END IF;
 IF (SELECT count(*) FROM public.contacto_confianza WHERE id_cliente=yo AND estado IN ('PENDIENTE','ACEPTADO'))>=3
 THEN RAISE EXCEPTION 'Maximo 3 contactos de confianza'; END IF;
 IF FOUND THEN
  UPDATE public.contacto_confianza SET estado='PENDIENTE',creado_en=now(),respondido_en=NULL WHERE id=prev.id RETURNING id INTO cid;
 ELSE
  INSERT INTO public.contacto_confianza(id_cliente,id_contacto) VALUES(yo,p_id_contacto) RETURNING id INTO cid;
 END IF;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('id',cid,'estado','PENDIENTE','nuevo',true,'nombre_cliente',nom);
END $$;
REVOKE ALL ON FUNCTION public.solicitar_contacto_confianza(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.solicitar_contacto_confianza(uuid) TO authenticated;

-- El contacto invitado acepta o rechaza.
CREATE OR REPLACE FUNCTION public.responder_contacto_confianza(p_id uuid, p_acepta boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); r public.contacto_confianza; nom text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 UPDATE public.contacto_confianza
 SET estado=CASE WHEN p_acepta THEN 'ACEPTADO' ELSE 'RECHAZADO' END, respondido_en=now()
 WHERE id=p_id AND id_contacto=yo AND estado='PENDIENTE' RETURNING * INTO r;
 IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no disponible'; END IF;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('id',r.id,'estado',r.estado,'id_cliente',r.id_cliente,'nombre_contacto',nom);
END $$;
REVOKE ALL ON FUNCTION public.responder_contacto_confianza(uuid,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.responder_contacto_confianza(uuid,boolean) TO authenticated;

-- Cualquiera de las dos partes puede eliminar la relacion.
CREATE OR REPLACE FUNCTION public.eliminar_contacto_confianza(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual();
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 DELETE FROM public.contacto_confianza WHERE id=p_id AND (id_cliente=yo OR id_contacto=yo);
END $$;
REVOKE ALL ON FUNCTION public.eliminar_contacto_confianza(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.eliminar_contacto_confianza(uuid) TO authenticated;

-- Lista: {enviados:[contactos que yo registre], recibidos:[solicitudes pendientes hacia mi]}
CREATE OR REPLACE FUNCTION public.listar_contactos_confianza() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual();
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object(
  'enviados',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'estado',c.estado,'id_persona',p.id,
     'nombre',trim(coalesce(p.nombre,'')||' '||coalesce(p.apellido,'')),'telefono',p.telefono) ORDER BY c.creado_en)
    FROM public.contacto_confianza c JOIN public.persona p ON p.id=c.id_contacto
    WHERE c.id_cliente=yo AND c.estado<>'RECHAZADO'),'[]'::jsonb),
  'recibidos',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'id_persona',p.id,
     'nombre',trim(coalesce(p.nombre,'')||' '||coalesce(p.apellido,''))) ORDER BY c.creado_en)
    FROM public.contacto_confianza c JOIN public.persona p ON p.id=c.id_cliente
    WHERE c.id_contacto=yo AND c.estado='PENDIENTE'),'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.listar_contactos_confianza() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_contactos_confianza() TO authenticated;

-- ───────────── Cambio de destino durante el viaje ─────────────
CREATE TABLE IF NOT EXISTS public.reserva_cambio_destino(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 id_reserva uuid NOT NULL REFERENCES public.reserva(id) ON DELETE CASCADE,
 id_conductor uuid NOT NULL REFERENCES public.persona(id),
 id_cliente uuid NOT NULL REFERENCES public.persona(id),
 destino_direccion text NOT NULL,
 destino_lat numeric NOT NULL CHECK(destino_lat BETWEEN -90 AND 90),
 destino_lng numeric NOT NULL CHECK(destino_lng BETWEEN -180 AND 180),
 estado text NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE','ACEPTADO','RECHAZADO','CANCELADO')),
 creado_en timestamptz NOT NULL DEFAULT now(),
 respondido_en timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS reserva_cambio_destino_una_pendiente ON public.reserva_cambio_destino(id_reserva) WHERE estado='PENDIENTE';
ALTER TABLE public.reserva_cambio_destino ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reserva_cambio_destino_select ON public.reserva_cambio_destino;
CREATE POLICY reserva_cambio_destino_select ON public.reserva_cambio_destino FOR SELECT TO authenticated
 USING (id_conductor=public.persona_actual() OR id_cliente=public.persona_actual());
REVOKE ALL ON public.reserva_cambio_destino FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reserva_cambio_destino TO authenticated;

-- Realtime para que cliente y conductor vean la solicitud/respuesta al instante (RLS aplica).
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_publication WHERE pubname='supabase_realtime')
 AND NOT EXISTS(SELECT 1 FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename='reserva_cambio_destino')
 THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.reserva_cambio_destino; END IF;
END $$;

-- El conductor de un viaje STARTED propone terminar en otra direccion.
CREATE OR REPLACE FUNCTION public.solicitar_cambio_destino(p_reserva uuid, p_direccion text, p_lat numeric, p_lng numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); r record; nid uuid; nom text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 IF coalesce(trim(p_direccion),'')='' OR p_lat IS NULL OR p_lng IS NULL
  OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
 THEN RAISE EXCEPTION 'Direccion invalida'; END IF;
 SELECT id,id_cliente,id_conductor,estado::text AS estado INTO r FROM public.reserva WHERE id=p_reserva FOR UPDATE;
 IF NOT FOUND OR r.id_conductor IS DISTINCT FROM yo THEN RAISE EXCEPTION 'Reserva no disponible' USING ERRCODE='42501'; END IF;
 IF r.estado<>'STARTED' OR r.id_cliente IS NULL THEN RAISE EXCEPTION 'El viaje debe estar en curso'; END IF;
 UPDATE public.reserva_cambio_destino SET estado='CANCELADO',respondido_en=now() WHERE id_reserva=p_reserva AND estado='PENDIENTE';
 INSERT INTO public.reserva_cambio_destino(id_reserva,id_conductor,id_cliente,destino_direccion,destino_lat,destino_lng)
 VALUES(p_reserva,yo,r.id_cliente,trim(p_direccion),p_lat,p_lng) RETURNING id INTO nid;
 SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) INTO nom FROM public.persona WHERE id=yo;
 RETURN jsonb_build_object('id',nid,'id_cliente',r.id_cliente,'nombre_conductor',nom);
END $$;
REVOKE ALL ON FUNCTION public.solicitar_cambio_destino(uuid,text,numeric,numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.solicitar_cambio_destino(uuid,text,numeric,numeric) TO authenticated;

-- El cliente acepta/rechaza. Al aceptar se actualiza el destino de la reserva y se devuelven
-- los contactos de confianza ACEPTADOS para que la app les notifique.
CREATE OR REPLACE FUNCTION public.responder_cambio_destino(p_id uuid, p_acepta boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); c public.reserva_cambio_destino; est text; contactos jsonb := '[]'::jsonb; nom text;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 SELECT * INTO c FROM public.reserva_cambio_destino WHERE id=p_id AND id_cliente=yo AND estado='PENDIENTE' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Solicitud no disponible'; END IF;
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

-- Para avisar al cerrar el servicio: contactos ACEPTADOS del cliente de una reserva.
-- Solo la pueden llamar el conductor o el cliente de esa reserva. Devuelve ids de persona y nombre del cliente.
CREATE OR REPLACE FUNCTION public.contactos_confianza_de_reserva(p_reserva uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE yo uuid := public.persona_actual(); r record;
BEGIN
 IF yo IS NULL THEN RAISE EXCEPTION 'Sesion invalida' USING ERRCODE='42501'; END IF;
 SELECT id_cliente,id_conductor INTO r FROM public.reserva WHERE id=p_reserva;
 IF NOT FOUND OR yo NOT IN (r.id_cliente,r.id_conductor) THEN RAISE EXCEPTION 'Reserva no disponible' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object(
  'id_cliente',r.id_cliente,
  'nombre_cliente',(SELECT trim(coalesce(nombre,'')||' '||coalesce(apellido,'')) FROM public.persona WHERE id=r.id_cliente),
  'contactos',coalesce((SELECT jsonb_agg(id_contacto) FROM public.contacto_confianza WHERE id_cliente=r.id_cliente AND estado='ACEPTADO'),'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.contactos_confianza_de_reserva(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.contactos_confianza_de_reserva(uuid) TO authenticated;

COMMIT;
