import React, { useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";
import { Pencil } from "lucide-react";
import { Page } from "@/components/layout/Page";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Tabs } from "@/components/ui/Tabs";
import { EmptyState } from "@/components/ui/EmptyState";
import { useDebounced } from "@/hooks/useDebounced";
import { classNames } from "@/utils/classNames";
import { toast } from "@/utils/toast";
import { exportToCsv } from "@/utils/exportCsv";
import { chunk } from "@/utils/chunk";
import { formatReferralCode, REFERRAL_OWNER_NOT_FOUND, referralOwnerTypeLabel } from "@/utils/referralCode";
import { useCarTypeCatalog } from "@/hooks/useCarTypeCatalog";
import { categoryNameForValue } from "@/utils/carTypeCatalog";
import {
  DRIVER_MANAGEMENT_OPTIONS,
  driverManagementOption,
} from "@/utils/driverManagement";
import { paymentCsvColumns } from "@/utils/driverPayments";
import { supabase, supabaseSecondary } from "@/config/supabase";
import {
  UsersSecondaryService,
  type DriverPaymentMethods,
  type SecondaryUser,
  type UpdateUserInput,
} from "@/services/usersSecondary.service";
import { isDeletedAccount } from "@/utils/deletedAccounts";
import { DriversService } from "@/services/drivers.service";
import {
  MembershipsService,
  type MembershipStatus,
} from "@/services/memberships.service";
import UserEditModal from "./UserEditModal";
import AddUserModal from "./AddUserModal";
import ReferredListModal from "./ReferredListModal";
import DriverReviewModal, { type EnrichedDriverProfile } from "./DriverReviewModal";
import { UserCompaniesModal, type LinkableUser } from "@/components/companies/UserCompaniesModal";
import {
  COMPANIES_BACKEND_READY,
  CompaniesService,
  type CompanyLink,
  type CompanyOption,
} from "@/services/companies.service";

const PAGE_SIZE = 50;

type StatusFilter = "todos" | "pendiente" | "aprobado" | "bloqueado" | "eliminado";
/** "todos", "con_empresa", "sin_empresa" o el id de una empresa. */
type CompanyFilter = string;
type ReferralFilter = "todos" | "con_referido";
type AppAccessFilter = "todos" | "con_acceso" | "sin_acceso";
type SortFilter = "fecha_desc" | "fecha_asc" | "nombre_asc";

function formatDate(iso?: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(+d) ? iso : d.toLocaleString();
}

function fullName(u: SecondaryUser) {
  return [u.first_name, u.last_name].filter(Boolean).join(" ") || "—";
}

function isClientUser(u: SecondaryUser) {
  const type = (u.user_type || "").trim().toLowerCase();
  return type !== "driver" && type !== "conductor" && type !== "company";
}

function isDriverUser(u: SecondaryUser) {
  const type = (u.user_type || "").trim().toLowerCase();
  return type === "driver" || type === "conductor";
}

type UsersPageMode = "clients" | "appDrivers";

type UsersPageProps = {
  mode?: UsersPageMode;
};

const MEMBERSHIP_STYLES: Record<string, string> = {
  ACTIVA: "bg-emerald-50 text-emerald-700 border-emerald-200",
  INACTIVA: "bg-slate-100 text-slate-600 border-slate-200",
  CANCELADA: "bg-rose-50 text-rose-700 border-rose-200",
  VENCIDA: "bg-amber-50 text-amber-700 border-amber-200",
};

function MembershipBadge({ status }: { status?: MembershipStatus | string }) {
  if (!status) {
    return (
      <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs border bg-slate-50 text-slate-400 border-slate-200">
        Sin membresía
      </span>
    );
  }
  const cls =
    MEMBERSHIP_STYLES[String(status)] ||
    "bg-slate-100 text-slate-700 border-slate-200";
  return (
    <span
      className={classNames(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs border font-medium",
        cls
      )}
    >
      {String(status)}
    </span>
  );
}

export const UsersPage: React.FC<UsersPageProps> = ({ mode = "clients" }) => {
  const { categories: carTypes } = useCarTypeCatalog();
  const isAppDriversMode = mode === "appDrivers";
  const pageTitle = isAppDriversMode
    ? "Conductores App"
    : "Usuarios App";
  const cardTitle = isAppDriversMode ? "Conductores registrados en App" : "Clientes";
  const tabLabel = isAppDriversMode ? "Conductores App" : "Clientes";
  const addLabel = isAppDriversMode ? "Añadir conductor" : "Añadir cliente";
  const addType: "cliente" | "conductor" = isAppDriversMode ? "conductor" : "cliente";
  const [users, setUsers] = useState<SecondaryUser[]>([]);
  const [membershipMap, setMembershipMap] = useState<
    Record<string, MembershipStatus | string>
  >({});
  // Categoría (service_type) del vehículo activo, resuelta por user.id.
  const [categoryMap, setCategoryMap] = useState<Record<string, string>>({});
  // Categoría, cédula y referidos se cargan después de pintar la tabla; exportar antes deja esas columnas vacías.
  const [enriching, setEnriching] = useState(false);
  const [page, setPage] = useState(1);
  // Cuántos conductores ha referido cada usuario (referral_codes.total_referrals,
  // proyecto primario), mapeado por users.id.
  const [referralCountMap, setReferralCountMap] = useState<Record<string, number>>({});
  // Dueño (nombre) de cada código de referido usado al registrarse, por código en mayúsculas.
  const [referralOwnerByCode, setReferralOwnerByCode] = useState<Record<string, string>>({});
  const [referralOwnerTypeByCode, setReferralOwnerTypeByCode] = useState<Record<string, string>>({});
  // Cédula tomada de la BD primaria, solo como respaldo cuando la secundaria
  // no la tiene; keyed por user.id.
  const [cedulaFallbackMap, setCedulaFallbackMap] = useState<Record<string, string>>({});
  // Gestión manual (seguimiento comercial) por users.id; ausente = "Sin gestión".
  const [managementMap, setManagementMap] = useState<Record<string, string>>({});
  const [paymentMap, setPaymentMap] = useState<Record<string, DriverPaymentMethods>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("todos");
  const [referralFilter, setReferralFilter] = useState<ReferralFilter>("todos");
  const [appAccessFilter, setAppAccessFilter] = useState<AppAccessFilter>("todos");
  /** "todos" o el código de un estado de Gestión. */
  const [managementFilter, setManagementFilter] = useState<string>("todos");
  const [sortBy, setSortBy] = useState<SortFilter>("fecha_desc");
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<SecondaryUser | null>(null);
  const [openAdd, setOpenAdd] = useState<null | "cliente" | "conductor">(null);
  const [referredOwner, setReferredOwner] = useState<{ id: string; name: string } | null>(null);
  const [selectedDriver, setSelectedDriver] = useState<EnrichedDriverProfile | null>(null);
  const [selectedDriverSource, setSelectedDriverSource] = useState<"primary" | "secondary">("primary");
  const [loadingProfileId, setLoadingProfileId] = useState<string | null>(null);
  // Vínculos con empresas (solo clientes): un cliente puede estar en varias.
  const showCompanies = !isAppDriversMode && COMPANIES_BACKEND_READY;
  const [companyLinks, setCompanyLinks] = useState<Record<string, CompanyLink[]>>({});
  const [companyOptions, setCompanyOptions] = useState<CompanyOption[]>([]);
  const [companyFilter, setCompanyFilter] = useState<CompanyFilter>("todos");
  const [managingCompanies, setManagingCompanies] = useState<LinkableUser | null>(null);

  const loadCompanyLinks = async () => {
    if (!showCompanies) return;
    try {
      const [links, options] = await Promise.all([
        CompaniesService.listAllCompanyLinks(),
        CompaniesService.listCompanyOptions(),
      ]);
      const byPerson: Record<string, CompanyLink[]> = {};
      for (const l of links) (byPerson[l.personId] ??= []).push(l);
      setCompanyLinks(byPerson);
      setCompanyOptions(options);
    } catch (e: unknown) {
      console.warn("No se pudieron cargar los vínculos con empresas:", e);
    }
  };

  const activeCompaniesFor = (u: SecondaryUser) => (companyLinks[u.id] ?? []).filter((l) => l.active);

  const debouncedQuery = useDebounced(query);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, memberships, management, payments] = await Promise.all([
        UsersSecondaryService.list({ includeDeleted: true }),
        MembershipsService.statusByConductor().catch(() => ({})),
        isAppDriversMode
          ? UsersSecondaryService.managementByDriver().catch((e) => {
              console.warn("No se pudo cargar la gestión de conductores:", e);
              return {} as Record<string, string>;
            })
          : Promise.resolve({} as Record<string, string>),
        isAppDriversMode
          ? UsersSecondaryService.paymentMethodsByDriver().catch((e) => {
              console.warn("No se pudieron cargar los métodos de pago:", e);
              return {} as Record<string, DriverPaymentMethods>;
            })
          : Promise.resolve({} as Record<string, DriverPaymentMethods>),
      ]);
      setManagementMap(management);
      setPaymentMap(payments);
      const visibleRows = data.filter(isAppDriversMode ? isDriverUser : isClientUser);
      setUsers(visibleRows);
      setMembershipMap(memberships);
      void loadCompanyLinks();
      // No bloqueamos la tabla por la cédula/categoría: se enriquece aparte.
      setEnriching(true);
      enrich(visibleRows)
        .catch((err) => console.warn("No se pudieron cargar categorías/referidos:", err))
        .finally(() => setEnriching(false));
    } catch (e: any) {
      setError(e?.message || "Error al cargar usuarios");
    } finally {
      setLoading(false);
    }
  };

  // Resuelve la categoría del vehículo activo y la cédula de respaldo (primaria)
  // para la lista actual. La categoría se busca primero en la App (secundaria) y,
  // si falta, en el registro web (primaria). La cédula secundaria ya viene en la
  // fila; aquí solo cubrimos las que no la tengan.
  const enrich = async (rows: SecondaryUser[]) => {
    if (rows.length === 0) {
      setCategoryMap({});
      setCedulaFallbackMap({});
      return;
    }

    // ids (users.id + auth_id) usados como driver_id en la tabla cars.
    const idPairs = rows.map((u) => ({ id: u.id, authId: u.auth_id }));
    const allDriverIds = idPairs.flatMap((p) =>
      [p.id, p.authId].filter(Boolean) as string[]
    );

    // 1) Categoría desde la App (secundaria).
    const secCats = await UsersSecondaryService.categoriesByDriver(
      allDriverIds
    ).catch(() => ({} as Record<string, string>));

    const catByUser: Record<string, string> = {};
    for (const { id, authId } of idPairs) {
      const c = secCats[id] || (authId ? secCats[authId] : undefined);
      if (c) catByUser[id] = c;
    }

    // 2) Respaldo de categoría desde la primaria para los que falten.
    const missingCat = idPairs.filter(({ id }) => !catByUser[id]);
    if (missingCat.length > 0) {
      const missingDriverIds = missingCat.flatMap(({ id, authId }) =>
        [id, authId].filter(Boolean) as string[]
      );
      // Un solo `.in()` con cientos de UUIDs genera una URL que supera el
      // límite del gateway (~25KB) y responde 400 Bad Request; se parte en bloques.
      const primaryByDriver: Record<string, string> = {};
      for (const idsChunk of chunk(missingDriverIds)) {
        const { data: primaryCars } = await supabase
          .from("web_cars")
          .select("driver_id, service_type, is_active, updated_at")
          .in("driver_id", idsChunk)
          .order("is_active", { ascending: false })
          .order("updated_at", { ascending: false });
        for (const row of (primaryCars || []) as Array<{
          driver_id: string;
          service_type: string | null;
        }>) {
          if (row.driver_id && row.service_type && !primaryByDriver[row.driver_id]) {
            primaryByDriver[row.driver_id] = row.service_type;
          }
        }
      }
      for (const { id, authId } of missingCat) {
        const c = primaryByDriver[id] || (authId ? primaryByDriver[authId] : undefined);
        if (c) catByUser[id] = c;
      }
    }
    setCategoryMap(catByUser);

    // 3) Cédula de respaldo (primaria/App) para usuarios sin document_number en
    // la BD del Dashboard. En la App la cédula se guarda en `license_number`
    // (esa tabla NO tiene columna `document_number`).
    const missingCedulaIds = rows
      .filter((u) => !u.document_number)
      .map((u) => u.id);
    if (missingCedulaIds.length > 0) {
      const cedulaByUser: Record<string, string> = {};
      for (const idsChunk of chunk(missingCedulaIds)) {
        const { data: primaryUsers } = await supabase
          .from("web_users")
          .select("id, license_number")
          .in("id", idsChunk);
        for (const row of (primaryUsers || []) as Array<{
          id: string;
          license_number: string | null;
        }>) {
          if (row.license_number) cedulaByUser[row.id] = row.license_number;
        }
      }
      setCedulaFallbackMap(cedulaByUser);
    } else {
      setCedulaFallbackMap({});
    }

    // 4) Cuántos ha referido cada usuario: referral_codes.total_referrals (BD
    // primaria), buscando por driver_id (users.id o auth_id en filas heredadas).
    // Igual que arriba: se parte en bloques para no superar el límite de URL.
    const refByDriver: Record<string, number> = {};
    for (const idsChunk of chunk(allDriverIds)) {
      const { data: refCodes } = await supabase
        .from("web_referral_codes")
        .select("driver_id, total_referrals")
        .in("driver_id", idsChunk);
      for (const row of (refCodes || []) as Array<{
        driver_id: string;
        total_referrals: number | null;
      }>) {
        if (row.driver_id) refByDriver[row.driver_id] = row.total_referrals ?? 0;
      }
    }
    const refByUser: Record<string, number> = {};
    for (const { id, authId } of idPairs) {
      const count = refByDriver[id] ?? (authId ? refByDriver[authId] : undefined);
      if (count !== undefined) refByUser[id] = count;
    }
    setReferralCountMap(refByUser);
  };

  // Dueño (nombre) del código con el que se registró cada usuario, para el Excel.
  // Va aparte de enrich() para que un fallo en otros pasos no lo deje sin ejecutar.
  useEffect(() => {
    const usedCodes = [
      ...new Set(
        users.map((u) => String(u.referral_id || "").trim().toUpperCase()).filter(Boolean)
      ),
    ];
    if (usedCodes.length === 0) {
      setReferralOwnerByCode({});
      setReferralOwnerTypeByCode({});
      return;
    }
    let cancelled = false;
    (async () => {
      const ownerByCode: Record<string, string> = {};
      const typeByCode: Record<string, string> = {};
      for (const codesChunk of chunk(usedCodes, 100)) {
        const { data: owners, error } = await supabase
          .from("web_referral_codes")
          .select("referral_code, driver")
          .in("referral_code", codesChunk);
        if (error) {
          console.warn("No se pudo resolver el dueño de los códigos de referido:", error.message);
          continue;
        }
        for (const row of (owners || []) as unknown as Array<{
          referral_code: string;
          driver: { first_name?: string | null; last_name?: string | null; user_type?: string | null } | null;
        }>) {
          const name = [row.driver?.first_name, row.driver?.last_name].filter(Boolean).join(" ");
          if (row.referral_code && name) {
            const key = row.referral_code.trim().toUpperCase();
            ownerByCode[key] = name;
            typeByCode[key] = referralOwnerTypeLabel(row.driver?.user_type);
          }
        }
      }
      if (!cancelled) {
        setReferralOwnerByCode(ownerByCode);
        setReferralOwnerTypeByCode(typeByCode);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [users]);

  const cedulaFor = (u: SecondaryUser): string =>
    u.document_number || cedulaFallbackMap[u.id] || "";

  // La App guarda la categoría tanto denormalizada en users.car_type
  // ("T+Plus Taxi"…) como en cars.service_type. Priorizamos car_type por ser el
  // dato propio de la App; si falta, usamos el mapa (cars secundaria → primaria).
  const categoryFor = (u: SecondaryUser): string | undefined =>
    (u.car_type as string | undefined) || categoryMap[u.id];

  // Cuántos conductores ha referido este usuario (0 si no tiene código propio aún).
  const referralsFor = (u: SecondaryUser): number => referralCountMap[u.id] ?? 0;

  // memberships.conductor guarda users.auth_id (o users.id en filas heredadas),
  // así que probamos ambos identificadores del usuario.
  const membershipFor = (u: SecondaryUser): MembershipStatus | string | undefined =>
    (u.auth_id && membershipMap[u.auth_id]) || membershipMap[u.id];

  const managementFor = (u: SecondaryUser): string => managementMap[u.id] || "sin_gestion";

  const handleChangeManagement = async (u: SecondaryUser, value: string) => {
    const previous = managementMap[u.id];
    setManagementMap((prev) => ({ ...prev, [u.id]: value }));
    try {
      await UsersSecondaryService.setManagement(u.id, value);
    } catch (e: any) {
      setManagementMap((prev) => {
        const next = { ...prev };
        if (previous) next[u.id] = previous;
        else delete next[u.id];
        return next;
      });
      toast.error(e?.message || "No se pudo guardar la gestión");
    }
  };

  useEffect(() => {
    load();
  }, [mode]);

  const filtered = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    const result = users.filter((u) => {
      const matchesQ = q
        ? [u.id, u.first_name, u.last_name, u.email, u.mobile, u.city, cedulaFor(u)]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(q))
        : true;
      const deleted = isDeletedAccount(u);
      // Las eliminadas cuentan en "Todos" y solo se ven aparte con "Eliminados".
      const matchesStatus =
        status === "todos"
          ? true
          : status === "eliminado"
          ? deleted
          : deleted
          ? false
          : status === "bloqueado"
          ? !!u.blocked
          : status === "pendiente"
          ? !u.approved && !u.blocked
          : !!u.approved && !u.blocked;
      const matchesReferral =
        referralFilter === "todos" || !!String(u.referral_id || "").trim();
      const matchesAccess = appAccessFilter !== "sin_acceso";
      const userCompanies = (companyLinks[u.id] ?? []).filter((l) => l.active);
      const matchesCompany =
        !showCompanies || companyFilter === "todos"
          ? true
          : companyFilter === "con_empresa"
          ? userCompanies.length > 0
          : companyFilter === "sin_empresa"
          ? userCompanies.length === 0
          : userCompanies.some((l) => l.companyId === companyFilter);
      const matchesManagement =
        !isAppDriversMode || managementFilter === "todos"
          ? true
          : (managementMap[u.id] || "sin_gestion") === managementFilter;
      return matchesQ && matchesStatus && matchesReferral && matchesAccess && matchesCompany && matchesManagement;
    });

    return result.sort((a, b) => {
      if (sortBy === "nombre_asc") return fullName(a).localeCompare(fullName(b));
      const dateA = new Date(a.created_at || 0).getTime();
      const dateB = new Date(b.created_at || 0).getTime();
      return sortBy === "fecha_desc" ? dateB - dateA : dateA - dateB;
    });
  }, [users, debouncedQuery, status, referralFilter, appAccessFilter, sortBy, cedulaFallbackMap, companyLinks, companyFilter, showCompanies, managementFilter, managementMap, isAppDriversMode]);

  // Paginación en cliente: se cargan todos (para totales, filtros y Excel), pero solo se
  // pintan PAGE_SIZE filas; pintar cientos de filas con animación era lo más lento.
  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, status, referralFilter, appAccessFilter, sortBy, companyFilter, managementFilter, mode]);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [filtered, currentPage]
  );

  // Un conductor está aprobado solo si tiene `approved` (perfil_conductor.aprobado) Y no está bloqueado.
  // `approved` es lo que exige core para asignar y aceptar viajes; `blocked` solo cierra el acceso.
  // Para clientes sigue siendo un solo eje (no bloqueado).
  const isApprovedUser = (u: SecondaryUser) =>
    isAppDriversMode ? !!u.approved && !u.blocked : !u.blocked;

  const handleToggleBlock = async (u: SecondaryUser) => {
    const willBlock = isApprovedUser(u);
    if (
      !confirm(
        willBlock
          ? `¿Quitar la aprobación a ${fullName(u)}? No podrá iniciar sesión${isAppDriversMode ? " ni aceptar viajes" : ""}.`
          : `¿Aprobar a ${fullName(u)}? Podrá iniciar sesión${isAppDriversMode ? " y aceptar viajes" : " en la app"}.`
      )
    )
      return;
    setActionLoadingId(u.id);
    try {
      const updated = isAppDriversMode
        ? await UsersSecondaryService.setApproved(u.id, !willBlock)
        : await UsersSecondaryService.toggleBlock(u.id, willBlock);
      setUsers((prev) =>
        prev.map((x) => (x.id === u.id ? { ...x, ...updated } : x))
      );
    } catch (e: any) {
      alert(e?.message || "Error al cambiar estado");
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleDelete = async (u: SecondaryUser) => {
    if (
      !confirm(
        `¿Eliminar a ${fullName(u)}? Dejará de aparecer en los listados, no podrá iniciar sesión y su correo quedará libre para un nuevo registro. Se conservará el historial de viajes. Esta acción no se puede deshacer.`
      )
    )
      return;
    setActionLoadingId(u.id);
    try {
      await UsersSecondaryService.delete(u.id);
      setUsers((prev) => prev.filter((x) => x.id !== u.id));
    } catch (e: any) {
      alert(e?.message || "Error al eliminar usuario");
    } finally {
      setActionLoadingId(null);
    }
  };

  // Borrado PERMANENTE: persona + viajes, tracking y logs asociados. Primero un dry-run para mostrar
  // cuánto se va a borrar y exigir que se escriba "ELIMINAR" antes de ejecutar.
  const handlePurge = async (u: SecondaryUser) => {
    setActionLoadingId(u.id);
    try {
      const preview = await UsersSecondaryService.purge(u.id, true);
      const lines = Object.entries(preview)
        .sort((a, b) => b[1] - a[1])
        .map(([table, n]) => `  • ${table}: ${n}`)
        .join("\n");
      const typed = prompt(
        `ELIMINACIÓN PERMANENTE de ${fullName(u)}.\n\nSe borrarán definitivamente, sin posibilidad de recuperarlos:\n${lines || "  • (solo el registro de la persona)"}\n\nIncluye su historial de viajes y logs (también desaparecen para la otra parte de cada viaje).\n\nEscribe ELIMINAR para confirmar:`
      );
      if (typed?.trim() !== "ELIMINAR") return;
      await UsersSecondaryService.purge(u.id, false);
      setUsers((prev) => prev.filter((x) => x.id !== u.id));
      toast.success("Usuario y registros eliminados permanentemente");
    } catch (e: any) {
      alert(e?.message || "Error al eliminar permanentemente");
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleSaveEdit = async (id: string, payload: UpdateUserInput) => {
    const updated = await UsersSecondaryService.update(id, payload);
    setUsers((prev) =>
      prev.map((x) => (x.id === id ? { ...x, ...updated } : x))
    );
  };

  const loadSecondaryDriverProfile = async (
    u: SecondaryUser
  ): Promise<EnrichedDriverProfile | null> => {
    if (!supabaseSecondary) return null;

    // Usa el servicio (sincroniza la sesión) para que el RLS deje leer users y cars.
    const { user: userRow, car: activeVehicle } =
      await UsersSecondaryService.getUserWithVehicle(u.id, u.auth_id);
    if (!userRow) return null;

    let companyData: any;
    if (activeVehicle?.features) {
      companyData = (activeVehicle.features as Record<string, any>).companyData;
    }

    return {
      ...(userRow as any),
      vehicle: activeVehicle ?? undefined,
      serviceType: (activeVehicle?.service_type as any) || "particular",
      companyData,
      referrerName: "Sin referencia",
    } as EnrichedDriverProfile;
  };

  const handleOpenExpediente = async (u: SecondaryUser) => {
    setLoadingProfileId(u.id);
    try {
      // /users lista la base secundaria (App), así que el expediente —y en
      // particular el vehículo— debe leerse de la secundaria como fuente de
      // verdad. La primaria solo se usa como respaldo si no hay fila secundaria.
      const secondaryProfile = await loadSecondaryDriverProfile(u);
      if (secondaryProfile) {
        // Respaldo: si no hay vehículo en la secundaria pero sí en la primaria
        // (conductores importados antes de sincronizar el vehículo), lo adjuntamos.
        if (!secondaryProfile.vehicle) {
          const driverIds = [u.id, u.auth_id].filter(Boolean) as string[];
          const { data: primaryCars } = await supabase
            .from("web_cars")
            .select("*")
            .in("driver_id", driverIds)
            .limit(1);
          const primaryCar = primaryCars?.[0];
          if (primaryCar) {
            secondaryProfile.vehicle = primaryCar as any;
            secondaryProfile.serviceType = (primaryCar.service_type as any) || "particular";
          }
        }
        // La cédula puede vivir solo en la App (license_number). Inyectamos el
        // valor ya resuelto (incluye el respaldo) para que el modal lo muestre y
        // permita editarlo, tanto en clientes (document_number) como conductores.
        const cedulaResuelta = cedulaFor(u) || null;
        (secondaryProfile as any).document_number =
          (secondaryProfile as any).document_number || cedulaResuelta;
        (secondaryProfile as any).license_number =
          (secondaryProfile as any).license_number || cedulaResuelta;
        setSelectedDriverSource("secondary");
        setSelectedDriver(secondaryProfile);
        return;
      }

      const profile = await DriversService.getDriverProfile(u.id);
      if (!profile) {
        toast.error(
          `${fullName(u)} no tiene expediente de conductor en ninguna BD.`
        );
        setEditing(u);
        return;
      }

      let referrerName = "Sin referencia";
      if (profile.referral_id && profile.referral_id.trim() !== "") {
        referrerName = REFERRAL_OWNER_NOT_FOUND;
        const { data: refCodes } = await supabase
          .from("web_referral_codes")
          .select("driver_id")
          .eq("referral_code", formatReferralCode(profile.referral_id))
          .limit(1);
        const refCode = refCodes?.[0];
        if (refCode?.driver_id) {
          const { data: referrers } = await supabase
            .from("web_users")
            .select("first_name, last_name")
            .eq("id", refCode.driver_id)
            .limit(1);
          const referrer = referrers?.[0];
          const name = [referrer?.first_name, referrer?.last_name].filter(Boolean).join(" ");
          if (name) referrerName = name;
        }
      }

      setSelectedDriverSource("primary");
      setSelectedDriver({ ...profile, referrerName });
    } catch (e: any) {
      toast.error(e?.message || "Error al cargar el expediente");
    } finally {
      setLoadingProfileId(null);
    }
  };

  const handleApproveDriver = async (id: string) => {
    if (selectedDriverSource === "secondary") {
      await UsersSecondaryService.setApproved(id, true);
    } else {
      await DriversService.approveDriver(id, "admin-dashboard");
    }
    toast.success("Conductor aprobado exitosamente.");
  };

  const handleRejectDriver = async (id: string) => {
    if (selectedDriverSource === "secondary") {
      await UsersSecondaryService.setApproved(id, false);
    } else {
      await DriversService.rejectDriver(id, "Documentos inválidos", "admin-dashboard");
    }
    toast.success("Conductor rechazado.");
  };

  const handleExportCsv = () => {
    if (filtered.length === 0) {
      toast.error("No hay usuarios para exportar.");
      return;
    }
    const dateStamp = new Date().toISOString().slice(0, 10);
    exportToCsv(`${isAppDriversMode ? "conductores_app" : "usuarios"}_${dateStamp}`, filtered, [
      { header: "ID", value: (u) => u.id },
      { header: "Nombre", value: (u) => u.first_name || "" },
      { header: "Apellido", value: (u) => u.last_name || "" },
      { header: "Cédula", value: (u) => cedulaFor(u) },
      { header: "Correo", value: (u) => u.email || "" },
      { header: "Teléfono", value: (u) => u.mobile || "" },
      { header: "Referidos", value: (u) => String(referralsFor(u)) },
      { header: "Código con el que se registró", value: (u) => String(u.referral_id || "").trim() },
      {
        header: "Dueño del código",
        value: (u) => referralOwnerByCode[String(u.referral_id || "").trim().toUpperCase()] || "",
      },
      {
        header: "Tipo de dueño del código",
        value: (u) => referralOwnerTypeByCode[String(u.referral_id || "").trim().toUpperCase()] || "",
      },
      { header: "Ciudad", value: (u) => u.city || "" },
      {
        header: "Categoría",
        // Solo categorías vigentes del catálogo; valores heredados sin match quedan vacíos.
        value: (u) => {
          const name = categoryNameForValue(carTypes, categoryFor(u));
          return name === "—" ? "" : name;
        },
      },
      { header: "Tipo", value: (u) => u.user_type || "" },
      ...(showCompanies
        ? [{ header: "Empresas", value: (u: SecondaryUser) => activeCompaniesFor(u).map((l) => l.companyName).join(" | ") }]
        : []),
      { header: "Membresía", value: (u) => (membershipFor(u) ? String(membershipFor(u)) : "Sin membresía") },
      { header: "Estado", value: (u) => (isApprovedUser(u) ? "Aprobado" : "No aprobado") },
      ...(isAppDriversMode
        ? [{ header: "Gestión", value: (u: SecondaryUser) => driverManagementOption(managementFor(u)).label }]
        : []),
      ...(isAppDriversMode ? paymentCsvColumns<SecondaryUser>((u) => paymentMap[u.id]) : []),
      { header: "Alta", value: (u) => formatDate(u.created_at) },
    ]);
  };

  return (
    <Page
      title={`${pageTitle}${loading ? "" : ` (${users.length})`}`}
      actions={
        <>
          <Button
            variant="secondary"
            onClick={handleExportCsv}
            disabled={enriching}
            title={enriching ? "Espera a que termine de cargar categorías y referidos" : undefined}
          >
            {enriching ? "Cargando datos..." : "Exportar CSV"}
          </Button>
          <Button variant="secondary" onClick={load}>
            {loading ? "Cargando..." : "Refrescar"}
          </Button>
          <Button onClick={() => setOpenAdd(addType)}>{addLabel}</Button>
        </>
      }
    >
      {/* Filtros superiores */}
      <Tabs
        tabs={[{ value: "actual", label: tabLabel }]}
        value="actual"
        onChange={() => {}}
      />
      <div
        className={classNames(
          "grid grid-cols-1 gap-3 mt-3 mb-6 bg-white p-4 rounded-xl shadow-sm border border-slate-200",
          showCompanies || isAppDriversMode ? "md:grid-cols-3 xl:grid-cols-6" : "md:grid-cols-5"
        )}
      >
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Buscar</label>
          <Input
            placeholder="Buscar por nombre, email, teléfono..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Buscar usuarios"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Estado</label>
          <select
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white"
            value={status}
            onChange={(e) => setStatus(e.target.value as StatusFilter)}
          >
            <option value="todos">Todos</option>
            <option value="pendiente">Pendientes de Revisión</option>
            <option value="aprobado">Aprobados</option>
            <option value="bloqueado">Bloqueados</option>
            <option value="eliminado">Eliminados</option>
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Origen</label>
          <select
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white"
            value={referralFilter}
            onChange={(e) => setReferralFilter(e.target.value as ReferralFilter)}
          >
            <option value="todos">Cualquier Origen</option>
            <option value="con_referido">Vinieron Referidos</option>
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Acceso a la App</label>
          <select className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white" value={appAccessFilter} onChange={(e) => setAppAccessFilter(e.target.value as AppAccessFilter)}>
            <option value="todos">Cualquiera</option>
            <option value="con_acceso">Con acceso</option>
            <option value="sin_acceso">Sin acceso</option>
          </select>
        </div>
        {isAppDriversMode && (
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Gestión</label>
            <select
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white"
              value={managementFilter}
              onChange={(e) => setManagementFilter(e.target.value)}
            >
              <option value="todos">Todas</option>
              {DRIVER_MANAGEMENT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
        )}
        {showCompanies && (
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Empresa</label>
            <select
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white"
              value={companyFilter}
              onChange={(e) => setCompanyFilter(e.target.value)}
            >
              <option value="todos">Todos</option>
              <option value="con_empresa">Con alguna empresa</option>
              <option value="sin_empresa">Sin empresa</option>
              {companyOptions.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
        )}
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Ordenar Por</label>
          <select className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortFilter)}>
            <option value="fecha_desc">Más Recientes Primero</option>
            <option value="fecha_asc">Más Antiguos Primero</option>
            <option value="nombre_asc">Alfabético (A-Z)</option>
          </select>
        </div>
      </div>

      {error && (
        <div className="mt-3 p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-sm">
          {error}
        </div>
      )}

      <div className="mt-4">
        <Card title={`${cardTitle} · ${filtered.length}${filtered.length !== users.length ? ` de ${users.length}` : ""}`}>
          {loading ? (
            <div className="p-6 text-center text-slate-500 text-sm">
              Cargando usuarios...
            </div>
          ) : filtered.length === 0 ? (
            <EmptyState
              title="Sin resultados"
              subtitle={
                isAppDriversMode
                  ? "Ajusta los filtros o espera a que se registren conductores en la App."
                  : "Ajusta los filtros o espera a que se registren usuarios."
              }
            />
          ) : (
            <div className="overflow-auto rounded-xl border border-slate-200">
              <table className="min-w-full text-left text-sm">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-3 py-2 font-medium">Usuario</th>
                    <th className="px-3 py-2 font-medium">Cédula</th>
                    <th className="px-3 py-2 font-medium">Correo</th>
                    <th className="px-3 py-2 font-medium">Teléfono</th>
                    <th className="px-3 py-2 font-medium text-center">Referidos</th>
                    <th className="px-3 py-2 font-medium">Categoría</th>
                    <th className="px-3 py-2 font-medium">Tipo</th>
                    {showCompanies && <th className="px-3 py-2 font-medium">Empresas</th>}
                    <th className="px-3 py-2 font-medium">Membresía</th>
                    <th className="px-3 py-2 font-medium">Estado</th>
                    {isAppDriversMode && <th className="px-3 py-2 font-medium">Gestión</th>}
                    <th className="px-3 py-2 font-medium">Alta</th>
                    <th className="px-3 py-2 font-medium text-center">
                      Acciones
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((u) => {
                    const busy = actionLoadingId === u.id;
                    // "blocked" aquí significa "no aprobado": en conductores exige approved Y no bloqueado.
                    const deleted = isDeletedAccount(u);
                    const blocked = !isApprovedUser(u);
                    return (
                      <motion.tr
                        key={u.id}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.15 }}
                        className="border-t border-slate-100 hover:bg-slate-50"
                      >
                        <td className="px-3 py-3">
                          <div className="flex items-center gap-3">
                            {/* Sin foto en el listado (cargar cientos de imágenes lo hacía lento):
                                inicial + punto verde si tiene foto, rojo si no. */}
                            <div
                              className="relative shrink-0"
                              title={u.profile_image ? "Tiene foto de perfil" : "Sin foto de perfil"}
                            >
                              <div className="w-9 h-9 rounded-full bg-slate-200 text-slate-500 flex items-center justify-center text-xs font-semibold">
                                {(u.first_name?.[0] || "?").toUpperCase()}
                              </div>
                              <span
                                className={classNames(
                                  "absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white",
                                  u.profile_image ? "bg-green-500" : "bg-red-500"
                                )}
                              />
                              <span className="sr-only">
                                {u.profile_image ? "Tiene foto de perfil" : "Sin foto de perfil"}
                              </span>
                            </div>
                            <div>
                              <div className="font-medium text-slate-800">
                                {fullName(u)}
                              </div>
                              <div className="text-xs text-slate-400 font-mono">
                                {u.id.slice(0, 8)}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 font-mono text-xs text-slate-700">
                          {cedulaFor(u) || "—"}
                        </td>
                        <td className="px-3 py-3">{u.email || "—"}</td>
                        <td className="px-3 py-3">{u.mobile || "—"}</td>
                        <td className="px-3 py-3 text-center">
                          {referralsFor(u) > 0 ? (
                            <button
                              type="button"
                              title="Ver personas referidas"
                              onClick={() => setReferredOwner({ id: u.id, name: fullName(u) })}
                              className="inline-flex items-center justify-center rounded-full px-2 py-0.5 text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100"
                            >
                              {referralsFor(u)}
                            </button>
                          ) : (
                            <span className="text-slate-400 text-xs">0</span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          {categoryFor(u) ? (
                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs border bg-indigo-50 text-indigo-700 border-indigo-200 font-medium">
                              {categoryNameForValue(carTypes, categoryFor(u))}
                            </span>
                          ) : (
                            <span className="text-slate-400 text-xs">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs bg-slate-100 text-slate-700 border border-slate-200">
                            {u.user_type || "—"}
                          </span>
                        </td>
                        {showCompanies && (
                          <td className="px-3 py-3 min-w-[160px]">
                            <div className="flex flex-wrap gap-1">
                              {activeCompaniesFor(u).length === 0 ? (
                                <span className="text-xs text-slate-400">Sin empresa</span>
                              ) : (
                                activeCompaniesFor(u).map((l) => (
                                  <span
                                    key={l.companyId}
                                    title={[l.cargo, l.area].filter(Boolean).join(" · ") || undefined}
                                    className="inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700"
                                  >
                                    {l.companyName}
                                  </span>
                                ))
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setManagingCompanies({
                                  id: u.id,
                                  name: fullName(u),
                                  email: u.email ?? null,
                                  mobile: u.mobile ?? null,
                                  document_number: cedulaFor(u) || null,
                                })
                              }
                              className="mt-1 text-xs font-semibold text-sky-600 hover:text-sky-800"
                            >
                              {(companyLinks[u.id] ?? []).length ? "Gestionar" : "+ Vincular"}
                            </button>
                          </td>
                        )}
                        <td className="px-3 py-3">
                          <MembershipBadge status={membershipFor(u)} />
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={classNames(
                              "inline-flex items-center rounded-full px-2 py-0.5 text-xs border",
                              deleted
                                ? "bg-slate-100 text-slate-600 border-slate-300"
                                : blocked
                                ? "bg-red-50 text-red-700 border-red-200"
                                : "bg-green-50 text-green-700 border-green-200"
                            )}
                          >
                            {deleted ? "Eliminada" : blocked ? "No aprobado" : "Aprobado"}
                          </span>
                        </td>
                        {isAppDriversMode && (
                          <td className="px-3 py-3 min-w-[200px]">
                            <select
                              aria-label={`Gestión de ${fullName(u)}`}
                              value={managementFor(u)}
                              onChange={(e) => void handleChangeManagement(u, e.target.value)}
                              className={classNames(
                                "w-full rounded-lg border px-2 py-1 text-xs font-medium",
                                driverManagementOption(managementFor(u)).style
                              )}
                            >
                              {DRIVER_MANAGEMENT_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value}>{o.label}</option>
                              ))}
                            </select>
                          </td>
                        )}
                        <td className="px-3 py-3">
                          {formatDate(u.created_at)}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex justify-center gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={() => handleOpenExpediente(u)}
                              disabled={deleted || loadingProfileId === u.id}
                              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 shadow-sm transition-colors hover:bg-amber-100 focus:outline-none focus:ring-2 focus:ring-amber-200 disabled:opacity-60"
                            >
                              <Pencil size={13} />
                              {loadingProfileId === u.id ? "Cargando..." : "Editar"}
                            </button>
                            <Button
                              variant="secondary"
                              onClick={() => handleToggleBlock(u)}
                              disabled={busy || deleted}
                              className={classNames(
                                "!px-3 !py-1.5 !text-xs",
                                blocked
                                  ? "!text-green-700 !border-green-300"
                                  : "!text-red-700 !border-red-300"
                              )}
                            >
                              {busy
                                ? "..."
                                : blocked
                                ? "Aprobar"
                                : "Desaprobar"}
                            </Button>
                            <Button
                              variant="secondary"
                              onClick={() => handleDelete(u)}
                              disabled={busy || deleted}
                              className="!px-3 !py-1.5 !text-xs !text-rose-700 !border-rose-300"
                            >
                              {busy ? "..." : "Eliminar"}
                            </Button>
                            <Button
                              variant="secondary"
                              onClick={() => handlePurge(u)}
                              disabled={busy}
                              title="Elimina a la persona y todos sus registros de forma permanente"
                              className="!px-3 !py-1.5 !text-xs !text-rose-900 !bg-rose-100 !border-rose-400 font-semibold"
                            >
                              {busy ? "..." : "Eliminar permanente"}
                            </Button>
                          </div>
                        </td>
                      </motion.tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {!loading && filtered.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
              <span>
                Mostrando {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filtered.length)} de {filtered.length}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={() => setPage(1)} disabled={currentPage <= 1} className="!px-3 !py-1.5 !text-xs">
                  «
                </Button>
                <Button variant="secondary" onClick={() => setPage(currentPage - 1)} disabled={currentPage <= 1} className="!px-3 !py-1.5 !text-xs">
                  Anterior
                </Button>
                <span className="px-1">Página {currentPage} de {totalPages}</span>
                <Button variant="secondary" onClick={() => setPage(currentPage + 1)} disabled={currentPage >= totalPages} className="!px-3 !py-1.5 !text-xs">
                  Siguiente
                </Button>
                <Button variant="secondary" onClick={() => setPage(totalPages)} disabled={currentPage >= totalPages} className="!px-3 !py-1.5 !text-xs">
                  »
                </Button>
              </div>
            </div>
          )}
        </Card>
      </div>

      <UserEditModal
        open={!!editing}
        user={editing}
        onClose={() => setEditing(null)}
        onSave={handleSaveEdit}
      />

      <ReferredListModal
        open={!!referredOwner}
        ownerId={referredOwner?.id ?? null}
        ownerName={referredOwner?.name ?? ""}
        onClose={() => setReferredOwner(null)}
      />
      <DriverReviewModal
        open={!!selectedDriver}
        driver={selectedDriver}
        source={selectedDriverSource}
        onClose={() => setSelectedDriver(null)}
        onApprove={handleApproveDriver}
        onReject={handleRejectDriver}
        onRefresh={load}
        {...(isAppDriversMode && selectedDriverSource === "secondary" && selectedDriver
          ? {
              management: managementMap[selectedDriver.id] || "sin_gestion",
              onChangeManagement: (id: string, value: string) => {
                const u = users.find((x) => x.id === id);
                return u ? handleChangeManagement(u, value) : undefined;
              },
            }
          : {})}
      />

      {showCompanies && (
        <UserCompaniesModal
          user={managingCompanies}
          links={managingCompanies ? companyLinks[managingCompanies.id] ?? [] : []}
          companies={companyOptions}
          onClose={() => setManagingCompanies(null)}
          onChanged={() => void loadCompanyLinks()}
        />
      )}

      <AddUserModal
        open={openAdd !== null}
        lockedType={addType}
        onClose={() => setOpenAdd(null)}
        onSubmit={() => {
          setOpenAdd(null);
          load();
        }}
      />
    </Page>
  );
};

export default UsersPage;
