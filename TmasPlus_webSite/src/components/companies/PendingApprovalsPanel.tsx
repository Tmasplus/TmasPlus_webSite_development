import React, { useCallback, useEffect, useState } from "react";
import { Clock3, MapPin, Navigation, RefreshCw, ShieldCheck, UserRound } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { errorMessage, formatDateTime, formatMoney } from "@/components/companies/format";
import {
  CompaniesService,
  type CorporateTripRequest,
} from "@/services/companies.service";
import { toast } from "@/utils/toast";

type Props = {
  companyId: string;
  companyName?: string;
  /** Si false, solo lista (sin aprobar/rechazar). Por defecto true. */
  canDecide?: boolean;
};

function formatDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

function mapPreviewUrl(r: CorporateTripRequest): string {
  const o = `${r.origen_lat},${r.origen_lng}`;
  const d = `${r.destino_lat},${r.destino_lng}`;
  return `https://maps.google.com/maps?saddr=${encodeURIComponent(o)}&daddr=${encodeURIComponent(d)}&hl=es&output=embed`;
}

export const PendingApprovalsPanel: React.FC<Props> = ({
  companyId,
  companyName,
  canDecide = true,
}) => {
  const [rows, setRows] = useState<CorporateTripRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRows(await CompaniesService.listTripRequests(companyId, "pendiente_aprobacion"));
    } catch (e) {
      setError(errorMessage(e, "No se pudieron cargar las solicitudes pendientes de aprobación"));
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  async function decide(r: CorporateTripRequest, approve: boolean) {
    if (!canDecide) return;
    setBusyId(r.id);
    try {
      await CompaniesService.decideTripRequest(companyId, r.id, approve);
      toast.success(approve ? "Solicitud aprobada." : "Solicitud rechazada.");
      setRows((prev) => prev.filter((x) => x.id !== r.id));
    } catch (e) {
      toast.error(errorMessage(e, "No se pudo actualizar la solicitud"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Card className="mb-5 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-amber-600" />
            <h3 className="text-sm font-semibold text-slate-800">
              Solicitudes pendientes de aprobación
              {rows.length > 0 ? (
                <span className="ml-2 inline-flex min-w-[1.4rem] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-white">
                  {rows.length}
                </span>
              ) : null}
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Viajes corporativos que aún no salen a conductores. Quién pidió, quién debe aprobar, si es inmediato o
            programado{companyName ? ` · ${companyName}` : ""}.
          </p>
        </div>
        <Button variant="secondary" className="!px-3 !py-1.5 !text-xs" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          Actualizar
        </Button>
      </div>

      {error ? (
        <div className="space-y-2 px-4 py-6 text-sm text-red-600">
          <p>{error}</p>
          {/web_empresa_solicitudes_viaje/i.test(error) ? (
            <p className="text-xs text-slate-500">
              Falta ejecutar en Supabase el script{" "}
              <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">
                database/core_web/025_aprobaciones_solicitudes_vista.sql
              </code>
              .
            </p>
          ) : null}
        </div>
      ) : loading ? (
        <div className="px-4 py-8 text-center text-sm text-slate-500">Cargando solicitudes…</div>
      ) : rows.length === 0 ? (
        <div className="px-2 py-2">
          <EmptyState
            title="Sin solicitudes pendientes"
            subtitle="Cuando un colaborador normal pida un viaje y necesite aprobación, aparecerá aquí."
          />
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {rows.map((r) => {
            const scheduled = r.tipo_reserva === "scheduled";
            const when = scheduled
              ? formatDateTime(r.solicitado_en)
              : "Inmediato (al aprobar y lanzar)";
            return (
              <div key={r.id} className="grid gap-4 p-4 lg:grid-cols-[220px_1fr_auto]">
                <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
                  <iframe
                    title={`Mapa ${r.id}`}
                    src={mapPreviewUrl(r)}
                    className="h-40 w-full border-0 lg:h-full min-h-[160px]"
                    loading="lazy"
                  />
                </div>

                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        scheduled
                          ? "bg-amber-50 text-amber-800 border border-amber-200"
                          : "bg-sky-50 text-sky-800 border border-sky-200"
                      }`}
                    >
                      <Clock3 size={12} />
                      {scheduled ? "Programado" : "Inmediato"}
                    </span>
                    <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                      Pendiente de aprobación
                    </span>
                  </div>

                  <div className="grid gap-1 text-sm">
                    <p className="flex items-start gap-2 text-slate-700">
                      <MapPin size={14} className="mt-0.5 shrink-0 text-sky-600" />
                      <span>
                        <span className="font-medium">Origen:</span> {r.origen_direccion}
                      </span>
                    </p>
                    <p className="flex items-start gap-2 text-slate-700">
                      <Navigation size={14} className="mt-0.5 shrink-0 text-rose-500" />
                      <span>
                        <span className="font-medium">Destino:</span> {r.destino_direccion}
                      </span>
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      <UserRound size={12} />
                      Pidió: <strong className="text-slate-800">{r.colaborador_nombre || "—"}</strong>
                    </span>
                    <span>
                      Aprueba:{" "}
                      <strong className="text-slate-800">{r.aprobador_nombre || "Sin asignar"}</strong>
                    </span>
                    <span>Cuándo: <strong className="text-slate-800">{when}</strong></span>
                    <span>
                      Distancia:{" "}
                      <strong className="text-slate-800">
                        {r.distancia_km != null ? `${r.distancia_km.toFixed(1)} km` : "—"}
                      </strong>
                    </span>
                    <span>
                      Tiempo: <strong className="text-slate-800">{formatDuration(r.duracion_seg)}</strong>
                    </span>
                    {r.precio_estimado != null ? (
                      <span>
                        Estimado: <strong className="text-slate-800">{formatMoney(r.precio_estimado)}</strong>
                      </span>
                    ) : null}
                    {r.centro_costo ? (
                      <span>
                        Centro costos: <strong className="font-mono text-slate-800">{r.centro_costo}</strong>
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[11px] text-slate-400">Creada {formatDateTime(r.creado_en)}</p>
                </div>

                {canDecide ? (
                  <div className="flex flex-row gap-2 lg:flex-col lg:min-w-[120px]">
                    <Button
                      variant="secondary"
                      className="!px-3 !py-2 !text-xs !text-red-700 !border-red-300"
                      disabled={busyId === r.id}
                      onClick={() => void decide(r, false)}
                    >
                      {busyId === r.id ? "..." : "Rechazar"}
                    </Button>
                    <Button
                      className="!px-3 !py-2 !text-xs"
                      disabled={busyId === r.id}
                      onClick={() => void decide(r, true)}
                    >
                      {busyId === r.id ? "..." : "Aprobar"}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
};

export default PendingApprovalsPanel;
