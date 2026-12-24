import React, { useState, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/Button';
//import { classNames } from '@/utils/classNames';
//import { formatDate } from '@/utils/formatDate';
import { supabase, supabaseSecondary } from '@/config/supabase';
import { toast } from '@/utils/toast';
import { formatReferralCode, REFERRAL_OWNER_NOT_FOUND, referralOwnerTypeLabel } from '@/utils/referralCode';
import type { DriverProfile } from '@/config/database.types';
import { DriverDocumentsService, DOC_DEFS, type DocDef } from '@/services/driverDocuments.service';
import { UsersSecondaryService, type DriverPaymentMethods } from '@/services/usersSecondary.service';
import { CITIES, DOCUMENT_TYPE_OPTIONS, getDocumentTypeLabel } from '@/config/constants';
import { useCarTypeCatalog } from '@/hooks/useCarTypeCatalog';
import { useCarBrands } from '@/hooks/useCarBrands';
import { uploadProfilePhoto } from '@/services/profilePhoto.service';
import { ProfilePhotoEditor } from './ProfilePhotoEditor';
import { DRIVER_MANAGEMENT_OPTIONS, driverManagementOption } from '@/utils/driverManagement';
import { activeCategoryOptions, categoryForValue, categoryNameForValue, legacyCategoryLabel } from '@/utils/carTypeCatalog';

// Borrador editable de los métodos de pago (textos para los inputs).
type PaymentForm = {
    daviplata_numero: string;
    nequi: boolean;
    nequi_numero: string;
    breb_activo: boolean;
    nequi_breb: string;
};

const paymentFormFrom = (m: DriverPaymentMethods | null): PaymentForm => ({
    daviplata_numero: m?.daviplata_numero ?? '',
    nequi: m?.nequi ?? false,
    nequi_numero: m?.nequi_numero ?? '',
    breb_activo: m?.breb_activo ?? false,
    nequi_breb: m?.nequi_breb ?? '',
});

const dashIfEmpty = (v: string | null | undefined) => ((v ?? '').trim() || '-');

// 1. SOLUCIÓN TS: Exportamos el tipo extendido para unificar el modelo
export type EnrichedDriverProfile = DriverProfile & { referrerName?: string };

export type DriverSource = 'primary' | 'secondary';

interface DriverReviewModalProps {
    open: boolean;
    driver: EnrichedDriverProfile | null;
    source?: DriverSource;
    onClose: () => void;
    onApprove: (id: string) => Promise<void>;
    onReject: (id: string) => Promise<void>;
    onRefresh: () => void;
    /** Gestión (seguimiento manual) actual; si no se pasa junto a onChangeManagement, no se muestra. */
    management?: string;
    onChangeManagement?: (id: string, value: string) => Promise<void> | void;
}

// Enlace compacto que resuelve/firma la URL (primaria o secundaria, según el
// host) mediante el resolvedor centralizado de DriverDocumentsService.
const SignedLink: React.FC<{ url?: string | null; label?: string; missingText?: string }> = ({
    url,
    label = 'Ver Documento ↗',
    missingText = 'Falta',
}) => {
    const { categories: carTypes } = useCarTypeCatalog();
    const categoryOptions = activeCategoryOptions(carTypes);
    const [secureUrl, setSecureUrl] = useState<string | null>(null);

    useEffect(() => {
        if (!url) { setSecureUrl(null); return; }
        let isMounted = true;
        (async () => {
            const resolved = await DriverDocumentsService.resolveViewUrl(url);
            if (isMounted) setSecureUrl(resolved || url);
        })();
        return () => { isMounted = false; };
    }, [url]);

    if (!url) return <span className="text-sm text-red-500 font-medium">{missingText}</span>;
    if (!secureUrl) return <span className="text-xs text-slate-400">Cargando...</span>;
    return (
        <a href={secureUrl} target="_blank" rel="noopener noreferrer"
            className="text-sm text-sky-600 hover:text-sky-800 font-semibold"
            onClick={(e) => e.stopPropagation()}>
            {label}
        </a>
    );
};

// Vista previa de imagen firmada. Igual que SignedLink resuelve la URL (firma
// las públicas, usa tal cual las ya firmadas), pero renderiza la imagen en
// línea. Para PDFs cae a un enlace, ya que <img> no los muestra.
const SignedImage: React.FC<{ url?: string | null; alt?: string; missingText?: string }> = ({
    url,
    alt = 'Documento',
    missingText = 'Sin imagen',
}) => {
    const [secureUrl, setSecureUrl] = useState<string | null>(null);

    useEffect(() => {
        if (!url) { setSecureUrl(null); return; }
        let isMounted = true;
        (async () => {
            const resolved = await DriverDocumentsService.resolveViewUrl(url);
            if (isMounted) setSecureUrl(resolved || url);
        })();
        return () => { isMounted = false; };
    }, [url]);

    if (!url) return <span className="text-sm text-red-500 font-medium">{missingText}</span>;
    if (!secureUrl) return <span className="text-xs text-slate-400">Cargando...</span>;

    const isPdf = /\.pdf(\?|$)/i.test(url);
    if (isPdf) {
        return (
            <a href={secureUrl} target="_blank" rel="noopener noreferrer"
                className="text-sm text-sky-600 hover:text-sky-800 font-semibold"
                onClick={(e) => e.stopPropagation()}>
                Ver PDF ↗
            </a>
        );
    }

    return (
        <a href={secureUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            <img
                src={secureUrl}
                alt={alt}
                className="w-full max-h-72 object-contain rounded-lg border border-slate-200 bg-slate-50"
            />
        </a>
    );
};

// Fila de documento con estado en panel + App y subida/reemplazo (admin).
const DocumentManager: React.FC<{
    def: DocDef;
    primaryUrl?: string | null;
    secondaryUrl?: string | null;
    driverId: string;
    driverEmail?: string | null;
    carId?: string | null;
    onUploaded: () => void;
}> = ({ def, primaryUrl, secondaryUrl, driverId, driverEmail, carId, onUploaded }) => {
    const [uploading, setUploading] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const needsCar = def.scope === 'car';
    const canUpload = !needsCar || !!carId;

    const handleFile = async (file?: File | null) => {
        if (!file) return;
        setUploading(true);
        try {
            const res = await DriverDocumentsService.uploadBoth(def.field, file, driverId, carId, driverEmail);
            if (res.secondaryWarning) {
                toast.warning(`${def.label}: guardado en el panel. App: ${res.secondaryWarning}`);
            } else {
                toast.success(`${def.label} actualizado (panel y App).`);
            }
            onUploaded();
        } catch (e: any) {
            toast.error(`Error al subir ${def.label}: ${e?.message || 'desconocido'}`);
        } finally {
            setUploading(false);
            if (inputRef.current) inputRef.current.value = '';
        }
    };

    return (
        <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
            <div className="flex justify-between items-center gap-2">
                <span className="text-sm font-medium text-slate-700">{def.label}</span>
                <div className="flex items-center gap-3">
                    <SignedLink url={primaryUrl} />
                    <button
                        type="button"
                        onClick={() => inputRef.current?.click()}
                        disabled={uploading || !canUpload}
                        className="text-xs font-semibold px-2 py-1 rounded-md border border-sky-200 text-sky-700 hover:bg-sky-50 disabled:opacity-40"
                        title={canUpload ? 'Subir o reemplazar (panel + App)' : 'Requiere vehículo registrado'}
                    >
                        {uploading ? 'Subiendo...' : (primaryUrl ? 'Reemplazar' : 'Subir')}
                    </button>
                </div>
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-[11px]">
                {secondaryUrl ? (
                    <span className="inline-flex items-center gap-1 text-emerald-700">
                        <span className="inline-flex items-center rounded-full px-2 py-0.5 border border-emerald-200 bg-emerald-50 font-medium">En App ✓</span>
                        <SignedLink url={secondaryUrl} label="ver en App ↗" />
                    </span>
                ) : (
                    <span className="text-slate-400">No está en la App</span>
                )}
            </div>
            <input ref={inputRef} type="file" accept={def.accept} className="hidden"
                onChange={(e) => handleFile(e.target.files?.[0])} />
        </div>
    );
};

interface ReferredItem {
    id: string;
    status: string | null;
    referred_at: string | null;
    referred_driver: { first_name?: string | null; last_name?: string | null } | null;
}

export const DriverReviewModal: React.FC<DriverReviewModalProps> = ({
    open, driver, source = 'primary', onClose, onApprove, onReject, onRefresh, management, onChangeManagement
}) => {
    const { categories: carTypes } = useCarTypeCatalog();
    const categoryOptions = activeCategoryOptions(carTypes);
    const { brands: carBrands } = useCarBrands();
    const dbClient: any = source === 'secondary' && supabaseSecondary ? supabaseSecondary : supabase;
    const [loading, setLoading] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const [togglingCar, setTogglingCar] = useState(false);
    const [editForm, setEditForm] = useState<Partial<EnrichedDriverProfile>>({});
    // Copia local que refleja lo realmente guardado. El modo lectura se pinta
    // desde aquí (no desde la prop `driver`, que no se actualiza tras guardar),
    // por eso antes los cambios no se veían reflejados visualmente.
    const [displayDriver, setDisplayDriver] = useState<EnrichedDriverProfile | null>(driver);
    const [ownReferral, setOwnReferral] = useState({ code: 'Generando...', total: 0 });
    // null = cargando. Quienes se registraron con el código de este usuario.
    const [referredList, setReferredList] = useState<ReferredItem[] | null>(null);
    // Nombre del dueño del código con el que este usuario se registró.
    const [referredBy, setReferredBy] = useState<string | null>(null);
    const [referredByType, setReferredByType] = useState('');
    // Foto elegida con "Preseleccionar"; se sube al pulsar "Guardar Cambios".
    const [pendingPhoto, setPendingPhoto] = useState<File | null>(null);
    const [secondaryDocs, setSecondaryDocs] = useState<Record<string, string | null>>({});
    // Documentos que viven en el proyecto PRIMARIO (panel). Cuando el modal se
    // abre desde la lista de la App, `driver`/`driver.vehicle` son filas
    // secundarias y los documentos subidos por el panel no se veían ("Falta").
    const [primaryDocs, setPrimaryDocs] = useState<Record<string, string | null>>({});

    // Confirmación de correo (solo conductores): null = desconocido/no aplica.
    const [emailStatus, setEmailStatus] = useState<{ confirmed: boolean; email: string } | null>(null);
    const [resending, setResending] = useState(false);
    const [fixingEmail, setFixingEmail] = useState(false);
    const [newEmail, setNewEmail] = useState('');

    // Métodos de pago (solo conductores de la App): null = sin configurar o cargando.
    const [payments, setPayments] = useState<DriverPaymentMethods | null>(null);
    const [paymentsLoaded, setPaymentsLoaded] = useState(false);
    const [payForm, setPayForm] = useState<PaymentForm>(paymentFormFrom(null));

    const loadSecondaryDocs = (id: string, email?: string | null) => {
        DriverDocumentsService.getSecondaryDocs(id, email)
            .then(setSecondaryDocs)
            .catch(() => setSecondaryDocs({}));
    };

    const loadPrimaryDocs = (id: string, email?: string | null) => {
        DriverDocumentsService.getPrimaryDocs(id, email)
            .then(setPrimaryDocs)
            .catch(() => setPrimaryDocs({}));
    };

    useEffect(() => {
        if (!driver) return;
        setEditForm(driver);
        setDisplayDriver(driver);
        setIsEditing(false);
        setPendingPhoto(null);
        setSecondaryDocs({});
        setPrimaryDocs({});
        loadSecondaryDocs(driver.id, driver.email);
        if (source === 'secondary') loadPrimaryDocs(driver.id, driver.email);

        setEmailStatus(null);
        setFixingEmail(false);
        setNewEmail('');
        // `supabaseSecondary` es alias de core, así que aplica a ambos orígenes del modal.
        // Aplica a conductores y clientes: el admin puede corregir el correo y reenviar la confirmación.
        UsersSecondaryService.getEmailStatus(driver.id).then(setEmailStatus).catch(() => setEmailStatus(null));

        // Métodos de pago: solo conductores de la App (origen secundario/core).
        setPayments(null);
        setPaymentsLoaded(false);
        setPayForm(paymentFormFrom(null));
        let paymentsCancelled = false;
        if (source === 'secondary' && (driver.user_type || '').toLowerCase() !== 'customer') {
            UsersSecondaryService.getPaymentMethods(driver.id)
                .then(m => {
                    if (paymentsCancelled) return;
                    setPayments(m);
                    setPayForm(paymentFormFrom(m));
                    setPaymentsLoaded(true);
                })
                .catch(() => { /* sin vista/permiso: la sección queda oculta */ });
        }

        // Tanto conductores como clientes tienen su propio código de referido en
        // la tabla referral_codes (driver_id = users.id). Lo cargamos para ambos.
        setOwnReferral({ code: 'Generando...', total: 0 });
        dbClient.from('web_referral_codes').select('referral_code, total_referrals').eq('driver_id', driver.id).maybeSingle()
            .then(({ data }: { data: { referral_code: string; total_referrals: number } | null }) => {
                if (data) setOwnReferral({ code: data.referral_code, total: data.total_referrals });
                else setOwnReferral({ code: 'No asignado (Pendiente)', total: 0 });
            });

        // Personas que se registraron con el código de este usuario.
        let cancelled = false;
        setReferredList(null);
        dbClient.from('web_referred_users')
            .select('id, status, referred_at, referred_driver')
            .eq('referrer_id', driver.id)
            .order('referred_at', { ascending: false })
            .then(({ data, error }: { data: ReferredItem[] | null; error: unknown }) => {
                if (!cancelled) setReferredList(error ? [] : (data ?? []));
            });

        // Quién lo refirió: dueño del código que escribió al registrarse.
        setReferredBy(null);
        setReferredByType('');
        const usedCode = String((driver as any).referral_id ?? '').trim();
        if (usedCode) {
            dbClient.from('web_referral_codes')
                .select('driver')
                .eq('referral_code', formatReferralCode(usedCode))
                .limit(1)
                .then(({ data, error }: { data: { driver: { first_name?: string; last_name?: string; user_type?: string | null } | null }[] | null; error: unknown }) => {
                    if (cancelled || error) return;
                    const owner = data?.[0]?.driver;
                    const name = owner ? [owner.first_name, owner.last_name].filter(Boolean).join(' ') : '';
                    setReferredBy(name || REFERRAL_OWNER_NOT_FOUND);
                    setReferredByType(name ? referralOwnerTypeLabel(owner?.user_type) : '');
                });
        }
        return () => { cancelled = true; paymentsCancelled = true; };
    }, [driver]);

    if (!open || !driver) return null;

    // Fuente de verdad para el modo lectura: la copia local ya guardada.
    const d = displayDriver ?? driver;

    // Activar/desactivar el vehículo. Un vehículo inactivo deja al conductor fuera
    // de la lista de asignación/reasignación de reservas. Solo un administrador
    // puede cambiarlo (lo exige el trigger web_cars_write).
    const handleToggleCarActive = async () => {
        const car = d?.vehicle as any;
        if (!car?.id) return;
        const next = !(car.is_active ?? true);
        const label = `${car.make || ''} ${car.model || ''} ${car.plate || ''}`.trim();
        if (!window.confirm(`¿${next ? 'Activar' : 'Desactivar'} el vehículo ${label}?`)) return;
        setTogglingCar(true);
        try {
            const { error } = await dbClient.from('web_cars').update({ is_active: next }).eq('id', car.id);
            if (error) throw error;
            const updatedCar = { ...car, is_active: next };
            setDisplayDriver(prev => (prev ? { ...prev, vehicle: updatedCar } : prev));
            setEditForm(prev => (prev.vehicle ? { ...prev, vehicle: { ...prev.vehicle, is_active: next } as any } : prev));
            toast.success(next ? 'Vehículo activado' : 'Vehículo desactivado');
            onRefresh?.();
        } catch (e: any) {
            toast.error(e?.message || 'No se pudo cambiar el estado del vehículo');
        } finally {
            setTogglingCar(false);
        }
    };

    const isCustomer = (d.user_type || '').toLowerCase() === 'customer';
    // Solo si la vista de métodos de pago respondió (migración 025 aplicada).
    const showPayments = source === 'secondary' && !isCustomer && paymentsLoaded;
    const carId = d.vehicle?.id ?? null;

    // Cédula a mostrar en modo lectura (desde la copia guardada, no desde el
    // borrador `editForm`, para no enseñar cambios cancelados sin guardar).
    const cedulaShown = (((d as any).document_number ?? (d as any).license_number ?? '') as string);

    // Cédula unificada: en la App (primaria) vive en license_number; en el
    // Dashboard (secundaria) en document_number. Mostramos cualquiera que exista
    // y, al editar, actualizamos ambas claves del formulario para que el guardado
    // escriba en la columna correcta según el origen del registro.
    const cedulaActual = ((editForm as any).document_number ?? (editForm as any).license_number ?? '') as string;
    const setCedula = (value: string) =>
        setEditForm(prev => ({ ...prev, document_number: value, license_number: value } as any));

    const primaryUrlFor = (def: DocDef): string | null =>
        (def.scope === 'car'
            ? ((driver.vehicle as any)?.[def.field] ?? null)
            : ((driver as any)[def.field] ?? null))
        ?? primaryDocs[def.field]
        ?? null;

    const handleDocUploaded = () => {
        loadSecondaryDocs(driver.id, driver.email);
        if (source === 'secondary') loadPrimaryDocs(driver.id, driver.email);
        onRefresh();
    };

    const inspeccionFields = ['car_image_1', 'car_image_2'];
    const verificacionFields = [
        'verify_id_image', 'verify_id_image_bk',
        'license_image', 'license_image_back',
        'card_prop_image', 'card_prop_image_back',
        'soat_image', 'tecnomecanica_image',
    ];

    const handleAction = async (action: 'approve' | 'reject') => {
        setLoading(true);
        try {
            if (action === 'approve') await onApprove(driver.id);
            if (action === 'reject') await onReject(driver.id);
            onClose();
        } finally {
            setLoading(false);
        }
    };

    const handleResendConfirmation = async (email?: string) => {
        setResending(true);
        try {
            const res = await UsersSecondaryService.resendConfirmation(driver.id, email);
            setEmailStatus({ confirmed: false, email: res.email });
            setFixingEmail(false);
            setNewEmail('');
            toast.success(`Correo de confirmación enviado a ${res.email}`);
            if (email) onRefresh();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'No se pudo reenviar la confirmación');
        } finally {
            setResending(false);
        }
    };

    // Solo si la función admin respondió el estado (cuenta Auth enlazada, core).
    const canEditEmail = emailStatus !== null;

    const handleSaveEdit = async () => {
        setLoading(true);
        try {
            const userPayload: any = {
                first_name: editForm.first_name,
                last_name: editForm.last_name,
                mobile: editForm.mobile,
                city: editForm.city,
            };
            const cedula = cedulaActual.trim() || null;
            const carPayload = driver.vehicle && editForm.vehicle
                ? {
                    id: driver.vehicle.id,
                    make: editForm.vehicle.make,
                    model: editForm.vehicle.model,
                    plate: editForm.vehicle.plate,
                    color: editForm.vehicle.color,
                    fuel_type: editForm.vehicle.fuel_type,
                    transmission: editForm.vehicle.transmission,
                    capacity: editForm.vehicle.capacity,
                    // Categoría corregida por el admin (la elegida en el registro).
                    service_type: editForm.vehicle.service_type,
                }
                : undefined;

            userPayload.document_number = cedula;
            if (isCustomer) userPayload.document_type = (editForm as any).document_type ?? null;

            // El correo es el acceso del usuario (conductor o cliente): se cambia en Auth y perfil por la
            // función admin (si no estaba confirmado, además reenvía la confirmación).
            const nextEmail = ((editForm as any).email ?? '').trim().toLowerCase();
            // También se compara con el correo del perfil (el que muestran los listados): si un intento previo dejó
            // Auth corregido pero el perfil desfasado, guardar de nuevo debe sincronizarlos.
            const profileEmail = String((d as any).email ?? '').trim().toLowerCase();
            const emailChanged = canEditEmail && !!nextEmail
                && (nextEmail !== (emailStatus?.email ?? '').toLowerCase() || nextEmail !== profileEmail);
            if (emailChanged) {
                const res = await UsersSecondaryService.resendConfirmation(driver.id, nextEmail);
                setEmailStatus(prev => ({ confirmed: prev?.confirmed ?? false, email: res.email }));
                (editForm as any).email = res.email;
                toast.success(emailStatus?.confirmed ? `Correo actualizado a ${res.email}` : `Correo actualizado; confirmación enviada a ${res.email}`);
            }
            // Primero los métodos de pago: si el dato es inválido, no se guarda nada a medias.
            if (showPayments) {
                const saved = await UsersSecondaryService.setPaymentMethods(driver.id, {
                    daviplata_numero: payForm.daviplata_numero.trim() || null,
                    nequi: payForm.nequi,
                    nequi_numero: payForm.nequi_numero.trim() || null,
                    breb_activo: payForm.breb_activo,
                    nequi_breb: payForm.nequi_breb.trim() || null,
                });
                setPayments(saved);
                setPayForm(paymentFormFrom(saved));
            }
            await UsersSecondaryService.updateViaFunction(driver.id, userPayload, carPayload);

            let newPhotoUrl: string | null = null;
            if (pendingPhoto) {
                newPhotoUrl = await uploadProfilePhoto({ id: driver.id, auth_id: (d as any).auth_id }, pendingPhoto);
                setPendingPhoto(null);
            }

            // Reflejamos de inmediato lo guardado en la copia local para que el
            // modo lectura muestre los valores nuevos sin reabrir el expediente.
            const merged = {
                ...(d as any),
                ...(editForm as any),
                ...(newPhotoUrl ? { profile_image: newPhotoUrl } : {}),
            } as EnrichedDriverProfile;
            setDisplayDriver(merged);
            setEditForm(merged);

            toast.success('Datos actualizados correctamente');
            setIsEditing(false);
            onRefresh();
        } catch (error) {
            toast.error('Error al guardar: ' + (error instanceof Error ? error.message : 'Error desconocido'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
            <div className="bg-white rounded-2xl shadow-xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">

                <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center bg-slate-50">
                    <div>
                        <h2 className="text-xl font-bold text-slate-800">{isCustomer ? 'Expediente del Cliente' : 'Expediente del Conductor'}</h2>
                        <p className="text-sm text-slate-500">ID: {driver.id}</p>
                    </div>
                    <div className="flex items-center gap-3">
                        <Button variant="secondary" onClick={() => {
                            // Al cancelar, descartamos el borrador volviendo a la copia guardada.
                            if (isEditing) {
                                setEditForm(d);
                                setPendingPhoto(null);
                                setPayForm(paymentFormFrom(payments));
                            }
                            setIsEditing(!isEditing);
                        }}>
                            {isEditing ? 'Cancelar Edición' : 'Editar Datos (Admin)'}
                        </Button>
                        <button onClick={onClose} className="text-slate-400 hover:text-slate-600 font-bold text-2xl">&times;</button>
                    </div>
                </div>

                <div className="p-6 overflow-y-auto flex-1 grid grid-cols-1 md:grid-cols-2 gap-8">

                    <div className="space-y-6">
                        <ProfilePhotoEditor
                            photoUrl={(d as any).profile_image}
                            pendingFile={pendingPhoto}
                            name={[d.first_name, d.last_name].filter(Boolean).join(' ')}
                            roleLabel={isCustomer ? 'Cliente' : 'Conductor'}
                            editing={isEditing}
                            onPreselect={setPendingPhoto}
                        />

                        <div className="bg-gradient-to-r from-sky-50 to-indigo-50 p-4 rounded-xl border border-sky-100">
                            <h3 className="text-sm font-bold text-sky-900 mb-2 uppercase tracking-wide">Programa de Referidos</h3>
                            <div className="flex justify-between items-center">
                                <div>
                                    <p className="text-xs text-sky-700">Su Código para invitar:</p>
                                    <p className="text-lg font-bold text-sky-900">{ownReferral.code}</p>
                                </div>
                                <div className="text-right">
                                    <p className="text-xs text-sky-700">{isCustomer ? 'Personas Referidas:' : 'Usuarios Invitados:'}</p>
                                    <p className="text-2xl font-black text-indigo-600">{ownReferral.total}</p>
                                </div>
                            </div>

                            <div className="mt-3 pt-3 border-t border-sky-100 text-sm">
                                <p className="text-xs font-semibold text-sky-700 mb-1">
                                    {isCustomer ? 'Personas que se registraron con su código:' : 'Se registraron con su código:'}
                                </p>
                                {referredList === null ? (
                                    <p className="text-xs text-slate-400">Cargando…</p>
                                ) : referredList.length === 0 ? (
                                    <p className="text-xs text-slate-400">Nadie se ha registrado con su código todavía.</p>
                                ) : (
                                    <ul className="space-y-1 max-h-40 overflow-y-auto">
                                        {referredList.map(r => {
                                            const p = r.referred_driver;
                                            const name = p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : '';
                                            return (
                                                <li key={r.id} className="flex justify-between gap-2 text-slate-700">
                                                    <span className="font-medium">{name || 'Usuario sin nombre'}</span>
                                                    <span className="text-[11px] text-slate-400 whitespace-nowrap">
                                                        {r.referred_at ? new Date(r.referred_at).toLocaleDateString('es') : ''}
                                                    </span>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                            </div>
                            {referredBy && (
                                <p className={`mt-3 p-2 rounded border text-xs ${referredBy === REFERRAL_OWNER_NOT_FOUND ? 'bg-amber-50 text-amber-800 border-amber-200' : 'bg-emerald-50 text-emerald-800 border-emerald-200'}`}>
                                    <span className="font-bold">Se registró con el código de:</span> {referredBy}{referredByType && <span className="ml-1 font-semibold">({referredByType})</span>}
                                    {d.referral_id ? ` (${d.referral_id})` : ''}
                                </p>
                            )}
                        </div>

                        <div>
                            <h3 className="text-lg font-bold text-[#002f45] border-b pb-2 mb-3">Datos Personales</h3>
                            <div className="space-y-3 text-sm">
                                <div>
                                    <span className="font-semibold text-slate-500 block">Nombre Completo:</span>
                                    {isEditing ? (
                                        <div className="flex gap-2 mt-1">
                                            <input className="border p-1 rounded w-full" value={editForm.first_name || ''} onChange={e => setEditForm({ ...editForm, first_name: e.target.value })} />
                                            <input className="border p-1 rounded w-full" value={editForm.last_name || ''} onChange={e => setEditForm({ ...editForm, last_name: e.target.value })} />
                                        </div>
                                    ) : <p>{d.first_name} {d.last_name}</p>}
                                </div>

                                <div>
                                    <span className="font-semibold text-slate-500 block">Teléfono:</span>
                                    {isEditing ? <input className="border p-1 rounded w-full mt-1" value={editForm.mobile || ''} onChange={e => setEditForm({ ...editForm, mobile: e.target.value })} /> : <p>{d.mobile}</p>}
                                </div>

                                {onChangeManagement && (
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Gestión:</span>
                                        <select
                                            className={`border p-1 rounded w-full mt-1 text-sm font-medium ${driverManagementOption(management).style}`}
                                            value={management || 'sin_gestion'}
                                            onChange={e => void onChangeManagement(d.id, e.target.value)}
                                        >
                                            {DRIVER_MANAGEMENT_OPTIONS.map(o => (
                                                <option key={o.value} value={o.value}>{o.label}</option>
                                            ))}
                                        </select>
                                        <p className="text-[11px] text-slate-400 mt-1">Se guarda al elegirla.</p>
                                    </div>
                                )}

                                {showPayments && (
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Métodos de pago:</span>
                                        {isEditing ? (
                                            <div className="mt-1 space-y-2 p-3 border rounded-lg bg-slate-50">
                                                <p className="text-xs text-slate-500">Efectivo siempre está activo.</p>
                                                <label className="block text-xs font-medium text-slate-600">
                                                    Número DaviPlata (10 dígitos; vacío = sin DaviPlata)
                                                    <input
                                                        className="border p-1 rounded w-full mt-1 bg-white"
                                                        inputMode="numeric"
                                                        value={payForm.daviplata_numero}
                                                        onChange={e => setPayForm({ ...payForm, daviplata_numero: e.target.value })}
                                                    />
                                                </label>
                                                <label className="flex items-center gap-2 text-xs font-medium text-slate-600">
                                                    <input
                                                        type="checkbox"
                                                        checked={payForm.nequi}
                                                        onChange={e => setPayForm({ ...payForm, nequi: e.target.checked })}
                                                    />
                                                    Nequi activo
                                                </label>
                                                {payForm.nequi && (
                                                    <input
                                                        className="border p-1 rounded w-full bg-white"
                                                        inputMode="numeric"
                                                        placeholder="Número Nequi (10 dígitos)"
                                                        value={payForm.nequi_numero}
                                                        onChange={e => setPayForm({ ...payForm, nequi_numero: e.target.value })}
                                                    />
                                                )}
                                                <label className="flex items-center gap-2 text-xs font-medium text-slate-600">
                                                    <input
                                                        type="checkbox"
                                                        checked={payForm.breb_activo}
                                                        onChange={e => setPayForm({ ...payForm, breb_activo: e.target.checked })}
                                                    />
                                                    Llave Bre-b activa
                                                </label>
                                                {payForm.breb_activo && (
                                                    <input
                                                        className="border p-1 rounded w-full bg-white"
                                                        placeholder="Llave Bre-b"
                                                        value={payForm.nequi_breb}
                                                        onChange={e => setPayForm({ ...payForm, nequi_breb: e.target.value })}
                                                    />
                                                )}
                                            </div>
                                        ) : (
                                            <div className="mt-1 space-y-0.5">
                                                <p>Efectivo: {payments ? (payments.efectivo ? 'Sí' : 'No') : '-'}</p>
                                                <p>DaviPlata: {dashIfEmpty(payments?.daviplata_numero)}</p>
                                                <p>Nequi: {dashIfEmpty(payments?.nequi_numero)}</p>
                                                <p>Llave Bre-b: {dashIfEmpty(payments?.nequi_breb)}</p>
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div>
                                    <span className="font-semibold text-slate-500 block">Ciudad:</span>
                                    {isEditing ? (
                                        <select
                                            className="border p-1 rounded w-full mt-1 bg-white"
                                            value={editForm.city || ''}
                                            onChange={e => setEditForm({ ...editForm, city: e.target.value })}
                                        >
                                            <option value="">Seleccionar ciudad...</option>
                                            {CITIES.map(city => (
                                                <option key={city} value={city}>{city}</option>
                                            ))}
                                        </select>
                                    ) : <p>{d.city}</p>}
                                </div>

                                {canEditEmail && (
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Correo:</span>
                                        {isEditing ? (
                                            <input
                                                type="email"
                                                className="border p-1 rounded w-full mt-1"
                                                value={(editForm as any).email ?? emailStatus!.email}
                                                onChange={e => setEditForm({ ...editForm, email: e.target.value } as any)}
                                            />
                                        ) : <p className="break-all">{emailStatus!.email}{emailStatus!.confirmed ? ' ✓' : ''}</p>}
                                    </div>
                                )}

                                {emailStatus && !emailStatus.confirmed && (
                                    <div className="p-3 rounded-lg bg-amber-50 border border-amber-200">
                                        <span className="font-semibold text-amber-800 block">Correo sin confirmar</span>
                                        <p className="text-amber-900 break-all">{emailStatus.email}</p>
                                        <div className="flex flex-wrap gap-2 mt-2">
                                            <Button onClick={() => handleResendConfirmation()} disabled={resending}>
                                                {resending ? 'Enviando…' : 'Reenviar confirmación'}
                                            </Button>
                                            <Button variant="secondary" onClick={() => setFixingEmail(v => !v)} disabled={resending}>
                                                {fixingEmail ? 'Cancelar' : 'Corregir correo'}
                                            </Button>
                                        </div>
                                        {fixingEmail && (
                                            <div className="flex gap-2 mt-2">
                                                <input type="email" className="border p-1 rounded w-full" placeholder="Correo correcto" value={newEmail} onChange={e => setNewEmail(e.target.value)} />
                                                <Button onClick={() => handleResendConfirmation(newEmail)} disabled={resending || !newEmail.trim()}>Guardar y enviar</Button>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {isCustomer && !canEditEmail && (
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Email:</span>
                                        <p>{(d as any).email || '—'}</p>
                                    </div>
                                )}

                                {isCustomer && (
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Tipo de Documento:</span>
                                        {isEditing ? (
                                            <select
                                                className="border p-1 rounded w-full mt-1"
                                                value={(editForm as any).document_type || ''}
                                                onChange={e => setEditForm({ ...editForm, document_type: e.target.value } as any)}
                                            >
                                                <option value="">Selecciona…</option>
                                                {DOCUMENT_TYPE_OPTIONS.map((o) => (
                                                    <option key={o.value} value={o.value}>{o.label}</option>
                                                ))}
                                            </select>
                                        ) : (
                                            <p>{getDocumentTypeLabel((d as any).document_type) || '—'}</p>
                                        )}
                                    </div>
                                )}

                                {/* Cédula unificada (cliente y conductor). Editable: si no
                                    existe, se puede ingresar manualmente como texto. */}
                                <div>
                                    <span className="font-semibold text-slate-500 block">Cédula:</span>
                                    {isEditing
                                        ? <input
                                            className="border p-1 rounded w-full mt-1"
                                            placeholder="Ingresar cédula manualmente"
                                            value={cedulaActual}
                                            onChange={e => setCedula(e.target.value)}
                                          />
                                        : <p>{cedulaShown || '—'}</p>}
                                </div>

                            </div>
                        </div>

                        {d.vehicle && (
                            <div>
                                <h3 className="text-lg font-bold text-[#002f45] border-b pb-2 mb-3">Datos del Vehículo</h3>
                                <div className="space-y-3 text-sm">
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Estado del vehículo:</span>
                                        <div className="flex items-center gap-2 mt-1">
                                            <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${(d.vehicle as any).is_active ?? true ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'}`}>
                                                {(d.vehicle as any).is_active ?? true ? 'Activo' : 'Inactivo'}
                                            </span>
                                            <button
                                                type="button"
                                                onClick={handleToggleCarActive}
                                                disabled={togglingCar}
                                                className="text-xs font-semibold px-2 py-1 rounded border border-slate-300 hover:bg-slate-50 disabled:opacity-50"
                                            >
                                                {togglingCar ? 'Guardando…' : ((d.vehicle as any).is_active ?? true) ? 'Desactivar' : 'Activar'}
                                            </button>
                                        </div>
                                        {!((d.vehicle as any).is_active ?? true) && (
                                            <p className="text-xs text-red-600 mt-1">
                                                Con el vehículo inactivo el conductor no aparece al asignar o reasignar reservas.
                                            </p>
                                        )}
                                    </div>
                                    {/* Categoría (service_type). El conductor la elige al registrar el
                                        vehículo; aquí el admin puede corregirla si se equivocó. */}
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Categoría:</span>
                                        {isEditing ? (
                                            <select
                                                className="border p-1 rounded w-full mt-1"
                                                value={editForm.vehicle?.service_type || ''}
                                                onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, service_type: e.target.value } : { service_type: e.target.value } as any })}
                                            >
                                                <option value="">Seleccionar</option>
                                                {categoryOptions.map((opt) => (
                                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                                ))}
                                            </select>
                                        ) : (
                                            <span className="inline-flex items-center rounded-full px-2 py-0.5 mt-1 text-xs border bg-indigo-50 text-indigo-700 border-indigo-200 font-medium">
                                                {categoryNameForValue(carTypes, d.vehicle.service_type)}
                                            </span>
                                        )}
                                    </div>

                                    <div>
                                        <span className="font-semibold text-slate-500 block">Marca / Modelo:</span>
                                        {isEditing ? (
                                            <div className="flex gap-2 mt-1">
                                                {/* Marca: el trigger web_cars_write solo acepta una marca que ya
                                                    exista y esté activa en marca_vehiculo, por eso es un select
                                                    alimentado por el catálogo en vez de texto libre. */}
                                                <select
                                                    className="border p-1 rounded w-full"
                                                    value={
                                                        carBrands.find(b => b.name.trim().toLowerCase() === (editForm.vehicle?.make || '').trim().toLowerCase())?.name
                                                        ?? editForm.vehicle?.make ?? ''
                                                    }
                                                    onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, make: e.target.value } : { make: e.target.value } as any })}
                                                >
                                                    <option value="">Seleccionar</option>
                                                    {editForm.vehicle?.make &&
                                                        !carBrands.some(b => b.name.trim().toLowerCase() === editForm.vehicle!.make!.trim().toLowerCase()) && (
                                                            <option value={editForm.vehicle.make}>{editForm.vehicle.make} (actual)</option>
                                                        )}
                                                    {carBrands.map((b) => (
                                                        <option key={b.id} value={b.name}>{b.name}</option>
                                                    ))}
                                                </select>
                                                <input className="border p-1 rounded w-full" value={editForm.vehicle?.model || ''} onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, model: e.target.value } : { model: e.target.value } as any })} />
                                            </div>
                                        ) : <p>{d.vehicle.make} {d.vehicle.model}</p>}
                                    </div>

                                    <div>
                                        <span className="font-semibold text-slate-500 block">Placa:</span>
                                        {isEditing ? <input className="border p-1 rounded w-full mt-1 uppercase" value={editForm.vehicle?.plate || ''} onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, plate: e.target.value.toUpperCase() } : { plate: e.target.value.toUpperCase() } as any })} /> : <p className="uppercase font-bold">{d.vehicle.plate}</p>}
                                    </div>
                                    <div>
                                        <span className="font-semibold text-slate-500 block">Combustible:</span>
                                        {isEditing ? (
                                            <select className="border p-1 rounded w-full mt-1" value={editForm.vehicle?.fuel_type || ''} onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, fuel_type: e.target.value as any } : { fuel_type: e.target.value as any } as any })}>
                                                <option value="">Seleccionar</option>
                                                <option value="gasolina">Gasolina</option>
                                                <option value="diesel">Diesel</option>
                                                <option value="gas">Gas (GNV)</option>
                                                <option value="electrico">Eléctrico</option>
                                                <option value="hibrido">Híbrido</option>
                                            </select>
                                        ) : <p className="capitalize">{d.vehicle.fuel_type}</p>}
                                    </div>

                                    <div>
                                        <span className="font-semibold text-slate-500 block">Transmisión:</span>
                                        {isEditing ? (
                                            <select className="border p-1 rounded w-full mt-1" value={editForm.vehicle?.transmission || ''} onChange={e => setEditForm({ ...editForm, vehicle: editForm.vehicle ? { ...editForm.vehicle, transmission: e.target.value as any } : { transmission: e.target.value as any } as any })}>
                                                <option value="">Seleccionar</option>
                                                <option value="manual">Manual</option>
                                                <option value="automatico">Automática</option>
                                            </select>
                                        ) : <p className="capitalize">{d.vehicle.transmission}</p>}
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {isCustomer && (
                    <div>
                        <h3 className="text-lg font-bold text-[#002f45] border-b pb-2 mb-3">Documentos del Cliente</h3>
                        <div className="space-y-3">
                            {/* Cédula (frente): la imagen vive en la BD secundaria (App)
                                en users.verify_id_image. La mostramos en línea como la
                                cédula del cliente. */}
                            <div>
                                <span className="text-sm font-medium text-slate-700 block mb-1.5">Cédula (Frente)</span>
                                <SignedImage
                                    url={primaryUrlFor(DOC_DEFS.verify_id_image) ?? secondaryDocs['verify_id_image'] ?? null}
                                    alt="Cédula del cliente (frente)"
                                    missingText="El cliente no tiene cédula registrada."
                                />
                            </div>
                            {/* Solo se solicita una imagen para el cliente. El admin
                                puede subirla/reemplazarla desde el dashboard. */}
                            <DocumentManager
                                def={{ ...DOC_DEFS.verify_id_image, label: 'Documento de Identidad' }}
                                primaryUrl={primaryUrlFor(DOC_DEFS.verify_id_image)}
                                secondaryUrl={secondaryDocs['verify_id_image'] ?? null}
                                driverId={driver.id}
                                driverEmail={driver.email}
                                carId={carId}
                                onUploaded={handleDocUploaded}
                            />
                        </div>
                    </div>
                    )}

                    {!isCustomer && (
                    <div>
                        <h3 className="text-lg font-bold text-[#002f45] border-b pb-2 mb-3">Inspección de Vehículo</h3>
                        {!carId && (
                            <p className="text-xs text-amber-600 mb-2">
                                Sin vehículo registrado: no se pueden subir fotos ni documentos del vehículo.
                            </p>
                        )}
                        <div className="space-y-3 mb-6">
                            {inspeccionFields.map((f) => (
                                <DocumentManager
                                    key={f}
                                    def={DOC_DEFS[f]}
                                    primaryUrl={primaryUrlFor(DOC_DEFS[f])}
                                    secondaryUrl={secondaryDocs[f] ?? null}
                                    driverId={driver.id}
                                    driverEmail={driver.email}
                                    carId={carId}
                                    onUploaded={handleDocUploaded}
                                />
                            ))}
                        </div>

                        <h3 className="text-lg font-bold text-[#002f45] border-b pb-2 mb-3">Documentos de Verificación</h3>
                        <div className="space-y-3">
                            {verificacionFields.map((f) => (
                                <DocumentManager
                                    key={f}
                                    def={DOC_DEFS[f]}
                                    primaryUrl={primaryUrlFor(DOC_DEFS[f])}
                                    secondaryUrl={secondaryDocs[f] ?? null}
                                    driverId={driver.id}
                                    driverEmail={driver.email}
                                    carId={carId}
                                    onUploaded={handleDocUploaded}
                                />
                            ))}
                        </div>
                    </div>
                    )}
                </div>

                <div className="px-6 py-4 border-t border-slate-100 bg-slate-50 flex justify-end gap-3">
                    {isEditing && (
                        <Button onClick={handleSaveEdit} disabled={loading}>Guardar Cambios</Button>
                    )}
                </div>
            </div>
        </div>
    );
};

export default DriverReviewModal;
