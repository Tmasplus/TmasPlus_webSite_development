import React, { useCallback, useEffect, useRef, useState } from "react";
import { MapPin, Navigation, RefreshCw, Route, UserRound } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import OsmPlacesSearchInput from "@/components/maps/OsmPlacesSearchInput";
import { errorMessage, formatDateTime } from "@/components/companies/format";
import {
  CompaniesService,
  type CompanyBooking,
  type CompanyViewer,
  type DestinationChangeRequest,
  type DestinationPlace,
} from "@/services/companies.service";
import { toast } from "@/utils/toast";

type Props = {
  companyId: string;
  viewer: CompanyViewer;
  companyName?: string;
};

const POLL_MS = 20_000;

/**
 * Cambios de destino de viajes empresariales en curso.
 * - Solicitudes del conductor: la empresa (o el admin del sistema) aprueba o rechaza; basta una decisión.
 *   Al aprobar puede cambiar la dirección propuesta.
 * - Viajes STARTED: la empresa puede cambiar el destino directamente.
 * Se oculta si no hay nada pendiente ni viajes en curso.
 */
export const DestinationChangesPanel: React.FC<Props> = ({ companyId, viewer, companyName }) => {
  const [pending, setPending] = useState<DestinationChangeRequest[]>([]);
  const [active, setActive] = useState<CompanyBooking[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Fila (solicitud o viaje) con el selector de dirección abierto, y la dirección elegida.
  const [editing, setEditing] = useState<string | null>(null);
  const [place, setPlace] = useState<DestinationPlace | null>(null);
  const knownIds = useRef<Set<string> | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [rows, bookings] = await Promise.all([
          CompaniesService.listDestinationChanges(companyId, "PENDIENTE"),
          CompaniesService.listBookings({ companyId, status: "STARTED" }, viewer),
        ]);
        // Aviso cuando llega una solicitud nueva (no en la primera carga).
        if (knownIds.current) {
          const fresh = rows.filter((r) => !knownIds.current!.has(r.id));
          if (fresh.length) {
            toast.success(
              fresh.length === 1
                ? `Nuevo cambio de destino por aprobar${fresh[0].referencia ? ` (${fresh[0].referencia})` : ""}.`
                : `${fresh.length} cambios de destino nuevos por aprobar.`
            );
          }
        }
        knownIds.current = new Set(rows.map((r) => r.id));
        setPending(rows);
        setActive(bookings);
      } catch (e) {
        // Sin la migración 029 aplicada la vista no existe: el panel se queda oculto, sin ruido para el usuario.
        const msg = errorMessage(e, "");
        const missingBackend = /web_empresa_cambios_destino|schema cache|does not exist/i.test(msg);
        if (!silent && !missingBackend) toast.error(msg || "No se pudieron cargar los cambios de destino");
      } finally {
        setLoading(false);
      }
    },
    [companyId, viewer]
  );

  useEffect(() => {
    knownIds.current = null;
    void load();
    const unsubscribe = CompaniesService.subscribeDestinationChanges(companyId, () => void load(true));
    const timer = window.setInterval(() => void load(true), POLL_MS); // respaldo si Realtime falla
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [companyId, load]);

  const closeEditor = () => {
    setEditing(null);
    setPlace(null);
  };

  async function respond(r: DestinationChangeRequest, approve: boolean, alt?: DestinationPlace | null) {
    setBusyId(r.id);
    try {
      await CompaniesService.respondDestinationChange(r.id, approve, alt ?? null);
      toast.success(approve ? "Cambio de destino aprobado." : "Cambio de destino rechazado.");
      setPending((prev) => prev.filter((x) => x.id !== r.id));
      closeEditor();
      void load(true);
    } catch (e) {
      // "Solicitud no disponible": otra persona la resolvió primero; se refresca la lista.
      toast.error(errorMessage(e, "No se pudo responder el cambio de destino"));
      void load(true);
    } finally {
      setBusyId(null);
    }
  }

  async function changeDirect(b: CompanyBooking) {
    if (!place) return;
    setBusyId(b.id);
    try {
      await CompaniesService.changeTripDestination(b.id, place);
      toast.success("Destino del viaje actualizado.");
      closeEditor();
      void load(true);
    } catch (e) {
      toast.error(errorMessage(e, "No se pudo cambiar el destino"));
    } finally {
      setBusyId(null);
    }
  }

  const picker = (key: string, initial: string) =>
    editing === key ? (
      <div className="mt-3 space-y-2 rounded-xl border border-sky-200 bg-sky-50 p-3">
        <OsmPlacesSearchInput
          label="Nueva dirección de destino"
          placeholder="Buscar dirección..."
          value={place?.address ?? initial}
          icon="destination"
          onSelect={(loc) => setPlace({ address: loc.title, lat: loc.latitude, lng: loc.longitude })}
          onClear={() => setPlace(null)}
        />
        {place ? <p className="text-xs text-sky-800">Seleccionada: {place.address}</p> : null}
      </div>
    ) : null;

  if (loading && pending.length === 0 && active.length === 0) return null;
  if (pending.length === 0 && active.length === 0) return null;

  return (
    <Card className="mb-5 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Route className="h-4 w-4 text-sky-600" />
            <h3 className="text-sm font-semibold text-slate-800">
              Cambios de ruta en viajes en curso
              {pending.length > 0 ? (
                <span className="ml-2 inline-flex min-w-[1.4rem] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-white">
                  {pending.length}
                </span>
              ) : null}
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Si el conductor propone terminar en otra dirección, apruébalo o recházalo aquí; con una decisión basta.
            También puedes cambiar el destino de un viaje en curso{companyName ? ` · ${companyName}` : ""}.
          </p>
        </div>
        <Button variant="secondary" className="!px-3 !py-1.5 !text-xs" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          Actualizar
        </Button>
      </div>

      {pending.length > 0 ? (
        <div className="divide-y divide-slate-100">
          {pending.map((r) => (
            <div key={r.id} className="p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1 text-sm">
                  <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                    Solicitud del conductor · {r.referencia || "viaje"}
                  </span>
                  <p className="flex items-start gap-2 text-slate-700">
                    <MapPin size={14} className="mt-0.5 shrink-0 text-sky-600" />
                    <span>
                      <span className="font-medium">Origen:</span> {r.origen_direccion}
                    </span>
                  </p>
                  <p className="flex items-start gap-2 text-slate-700">
                    <Navigation size={14} className="mt-0.5 shrink-0 text-rose-500" />
                    <span>
                      <span className="font-medium">Terminar en:</span> {r.destino_direccion}
                    </span>
                  </p>
                  <p className="flex flex-wrap items-center gap-x-4 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      <UserRound size={12} />
                      Pasajero: <strong className="text-slate-800">{r.pasajero_nombre || "—"}</strong>
                    </span>
                    <span>
                      Conductor: <strong className="text-slate-800">{r.conductor_nombre || "—"}</strong>
                    </span>
                    <span className="text-slate-400">Solicitado {formatDateTime(r.creado_en)}</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    className="!px-3 !py-2 !text-xs !text-red-700 !border-red-300"
                    disabled={busyId === r.id}
                    onClick={() => void respond(r, false)}
                  >
                    Rechazar
                  </Button>
                  <Button
                    variant="secondary"
                    className="!px-3 !py-2 !text-xs"
                    disabled={busyId === r.id}
                    onClick={() => (editing === r.id ? closeEditor() : (setEditing(r.id), setPlace(null)))}
                  >
                    Cambiar dirección
                  </Button>
                  <Button
                    className="!px-3 !py-2 !text-xs"
                    disabled={busyId === r.id || (editing === r.id && !place)}
                    onClick={() => void respond(r, true, editing === r.id ? place : null)}
                  >
                    {busyId === r.id ? "..." : editing === r.id ? "Aprobar con esta dirección" : "Aprobar"}
                  </Button>
                </div>
              </div>
              {picker(r.id, r.destino_direccion)}
            </div>
          ))}
        </div>
      ) : null}

      {active.length > 0 ? (
        <div className={pending.length > 0 ? "border-t border-slate-200" : ""}>
          <p className="bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Viajes en curso
          </p>
          <div className="divide-y divide-slate-100">
            {active.map((b) => (
              <div key={b.id} className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 text-sm text-slate-700">
                    <p className="font-medium">
                      {b.reference} · {b.collaborator_name || "Pasajero"}
                    </p>
                    <p className="truncate text-xs text-slate-500">
                      {b.pickup_address} → {b.drop_address}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    className="!px-3 !py-2 !text-xs"
                    disabled={busyId === b.id}
                    onClick={() => (editing === b.id ? closeEditor() : (setEditing(b.id), setPlace(null)))}
                  >
                    Cambiar destino
                  </Button>
                </div>
                {picker(b.id, b.drop_address)}
                {editing === b.id ? (
                  <div className="mt-2 flex justify-end">
                    <Button className="!px-3 !py-2 !text-xs" disabled={!place || busyId === b.id} onClick={() => void changeDirect(b)}>
                      {busyId === b.id ? "..." : "Confirmar nuevo destino"}
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </Card>
  );
};

export default DestinationChangesPanel;
