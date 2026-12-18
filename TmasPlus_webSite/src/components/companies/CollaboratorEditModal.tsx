import React, { useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Checkbox, FloatingInput, FloatingSelect } from "@/components/ui/FloatingField";
import { SectionTitle } from "@/components/companies/CompanyUi";
import { errorMessage } from "@/components/companies/format";
import {
  CompaniesService,
  collaboratorFullName,
  type Collaborator,
} from "@/services/companies.service";
import { toast } from "@/utils/toast";

const normCentroCostos = (v: string) => v.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 15);

type Props = {
  open: boolean;
  onClose: () => void;
  companyId: string;
  collaborator: Collaborator | null;
  onSaved: () => void;
  approvalsEnabled?: boolean;
  approvers?: Collaborator[];
};

/** Edita cargo, área y centro de costos del vínculo colaborador-empresa. */
export const CollaboratorEditModal: React.FC<Props> = ({
  open,
  onClose,
  companyId,
  collaborator,
  onSaved,
  approvalsEnabled = false,
  approvers = [],
}) => {
  const [cargo, setCargo] = useState("");
  const [area, setArea] = useState("");
  const [centro, setCentro] = useState("");
  const [esAprobador, setEsAprobador] = useState(false);
  const [assignLater, setAssignLater] = useState(false);
  const [approverId, setApproverId] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !collaborator) return;
    setCargo(collaborator.cargo ?? "");
    setArea(collaborator.area ?? "");
    setCentro(normCentroCostos(collaborator.centro_costos ?? ""));
    setEsAprobador(collaborator.es_aprobador);
    setAssignLater(!collaborator.es_aprobador && !collaborator.id_aprobador);
    setApproverId(collaborator.id_aprobador ?? "");
    setShowErrors(false);
    setSaving(false);
    setError(null);
  }, [open, collaborator]);

  const selectableApprovers = useMemo(
    () => approvers.filter((a) => a.id !== collaborator?.id),
    [approvers, collaborator?.id]
  );

  const approvalError = useMemo(() => {
    if (!approvalsEnabled || esAprobador) return undefined;
    if (assignLater) return undefined;
    if (approverId) return undefined;
    if (selectableApprovers.length === 0) return undefined;
    return "Elige un aprobador o marca «Asignar después».";
  }, [approvalsEnabled, esAprobador, assignLater, approverId, selectableApprovers.length]);

  const centroError = useMemo(() => {
    if (!centro.trim()) return "Campo obligatorio";
    if (!/^[A-Z0-9]{1,15}$/.test(centro)) return "Solo letras/números, máx. 15";
    return undefined;
  }, [centro]);

  async function save() {
    setShowErrors(true);
    setError(null);
    if (centroError || approvalError || !collaborator) {
      setError(approvalError || "Revisa los campos marcados.");
      return;
    }
    setSaving(true);
    try {
      const approvalFields = approvalsEnabled
        ? esAprobador
          ? { es_aprobador: true as const }
          : assignLater
            ? { es_aprobador: false as const, asignar_despues: true as const }
            : { es_aprobador: false as const, id_aprobador: approverId || null, asignar_despues: false as const }
        : {};
      await CompaniesService.updateCollaborator(companyId, collaborator.id, {
        cargo,
        area,
        centro_costos: centro,
        ...approvalFields,
      });
      toast.success("Datos del colaborador actualizados.");
      onSaved();
      onClose();
    } catch (ex) {
      const msg = errorMessage(ex, "No se pudo actualizar");
      setError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={collaborator ? `Editar · ${collaboratorFullName(collaborator)}` : "Editar colaborador"}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button onClick={save} disabled={saving}>{saving ? "Guardando..." : "Guardar"}</Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-sm">{error}</div>
        )}
        <SectionTitle>Datos en la empresa</SectionTitle>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <FloatingInput id="edit_cargo" label="Cargo" value={cargo} onChange={(e) => setCargo(e.target.value)} />
          <FloatingInput
            id="edit_area"
            label="Área"
            value={area}
            onChange={(e) => setArea(e.target.value)}
            helpText="Ej. Comercial, Operaciones"
          />
          <FloatingInput
            id="edit_centro"
            label="Centro de costos"
            required
            value={centro}
            onChange={(e) => setCentro(normCentroCostos(e.target.value))}
            error={showErrors ? centroError : undefined}
            helpText="Código interno (ej. G2105). Máx. 15 caracteres."
          />
        </div>

        {approvalsEnabled && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-3">
            <div>
              <p className="text-sm font-semibold text-slate-800">Rol en aprobaciones</p>
              <p className="text-xs text-slate-600 mt-1">
                Los aprobadores autorizan los viajes de los colaboradores que tienen a su cargo.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setEsAprobador(false)}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  !esAprobador
                    ? "border-blue-600 bg-blue-50 text-blue-800"
                    : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                }`}
              >
                Colaborador normal
              </button>
              <button
                type="button"
                onClick={() => {
                  setEsAprobador(true);
                  setAssignLater(false);
                  setApproverId("");
                }}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  esAprobador
                    ? "border-blue-600 bg-blue-50 text-blue-800"
                    : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                }`}
              >
                Usuario aprobador
              </button>
            </div>
            {!esAprobador && (
              <div className="space-y-2">
                {selectableApprovers.length > 0 ? (
                  <FloatingSelect
                    id="edit_aprobador"
                    label="Aprobador asignado"
                    value={assignLater ? "" : approverId}
                    onChange={(e) => {
                      setAssignLater(false);
                      setApproverId(e.target.value);
                    }}
                    error={showErrors ? approvalError : undefined}
                  >
                    <option value="">Selecciona un aprobador</option>
                    {selectableApprovers.map((a) => (
                      <option key={a.id} value={a.id}>
                        {collaboratorFullName(a)}
                      </option>
                    ))}
                  </FloatingSelect>
                ) : (
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                    No hay otros aprobadores activos. Asigna uno después o marca a esta persona como aprobador.
                  </p>
                )}
                <Checkbox
                  checked={assignLater}
                  onChange={(e) => {
                    setAssignLater(e.target.checked);
                    if (e.target.checked) setApproverId("");
                  }}
                  label="Asignar aprobador después"
                />
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};

export default CollaboratorEditModal;
