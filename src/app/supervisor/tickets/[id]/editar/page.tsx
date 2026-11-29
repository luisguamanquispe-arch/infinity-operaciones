"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Loader2, CheckCircle, Search } from "lucide-react";
import { AppHeader } from "@/components/AppHeader";
import { TIPO_LABELS, ESTADO_LABELS } from "@/lib/utils";
import { toDatetimeLocalValue } from "@/lib/calendario";
import { TecnicoMultiSelect } from "@/components/TecnicoMultiSelect";
import { inputMayusculasClass } from "@/lib/mayusculas";
import {
  MODALIDAD_SOPORTE_LABELS,
  TRABAJO_EXPRESS_LABELS,
  TRABAJOS_EXPRESS,
} from "@/lib/soporte-express";
import type { ModalidadSoporte, TrabajoExpress } from "@prisma/client";
import { RESULTADOS_GESTION_RIESGO } from "@/lib/motivo-tecnico/catalogo";
import {
  MotivoTecnicoForm,
  type MotivoTecnicoFormState,
} from "@/components/MotivoTecnicoForm";
import { validarMotivoEstructurado } from "@/lib/motivo-tecnico/validacion";
import { validarObservacionesRecuperacion } from "@/lib/motivo-tecnico/reglas-patch";
import { validarNumeroContratoInstalar } from "@/lib/nueva-instalacion";

interface Tecnico {
  id: string;
  nombre: string;
  estado: string;
}

interface ClienteBusqueda {
  id: string;
  cedula: string;
  nombre: string;
  telefono: string;
  sector: string;
}

const TIPOS = [
  "SOPORTE",
  "INFRAESTRUCTURA",
  "INSTALACION",
  "RECONEXION",
  "CORTE",
  "MIGRACION",
  "RETIRO",
  "CAMBIO_DOMICILIO",
  "MIGRACION_SERVICIO_FIBRA",
  "NUEVA_INSTALACION",
];
const ESTADOS = ["PENDIENTE", "LEIDO", "EN_PROCESO", "FINALIZADO", "CERRADO", "CANCELADO"];

export default function EditarTicketPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [tecnicos, setTecnicos] = useState<Tecnico[]>([]);
  const [codigo, setCodigo] = useState("");
  const [loading, setLoading] = useState(true);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState("");
  const [exito, setExito] = useState("");
  const [editable, setEditable] = useState(true);

  const clienteInicial = useRef({ id: "", nombre: "" });
  const motivoLegacyInicial = useRef({ motivo: "", descripcion: "" });
  const [tieneMotivoEstructurado, setTieneMotivoEstructurado] = useState(false);
  const [motivoForm, setMotivoForm] = useState<MotivoTecnicoFormState>({
    motivoCategoria: "",
    motivoCategoriaOtro: "",
    motivoProblema: "",
    motivoProblemaOtro: "",
    motivoDetalle: "",
    motivoImpacto: "",
    motivoObservaciones: "",
    clienteSituacion: "",
    clienteRiesgoBajaMotivo: "",
    prioridad: "MEDIA",
  });

  const [clienteId, setClienteId] = useState("");
  const [clienteNombre, setClienteNombre] = useState("");
  const [clienteCedula, setClienteCedula] = useState("");
  const [clienteTelefono, setClienteTelefono] = useState("");
  const [clienteSector, setClienteSector] = useState("");
  const [busquedaCliente, setBusquedaCliente] = useState("");
  const [resultadosCliente, setResultadosCliente] = useState<ClienteBusqueda[]>([]);
  const [buscandoCliente, setBuscandoCliente] = useState(false);

  const [form, setForm] = useState({
    tipo: "SOPORTE",
    prioridad: "MEDIA",
    estado: "PENDIENTE",
    motivo: "",
    descripcion: "",
    tecnicoIds: [] as string[],
    programadoEn: "",
    modalidadSoporte: "COMPLETO" as ModalidadSoporte,
    trabajoExpress: "" as TrabajoExpress | "",
    trabajoExpressOtro: "",
    numeroContratoInstalar: "",
  });
  const programadoEnInicial = useRef<string>("");
  const [motivoReprogramacion, setMotivoReprogramacion] = useState("");

  const [riesgoBaja, setRiesgoBaja] = useState(false);
  const [riesgoResuelto, setRiesgoResuelto] = useState(false);
  const [riesgoMotivo, setRiesgoMotivo] = useState("");
  const [riesgoActivadoEn, setRiesgoActivadoEn] = useState<string | null>(null);
  const [gestionResultado, setGestionResultado] = useState("CONTACTO_REALIZADO");
  const [gestionObs, setGestionObs] = useState("");
  const [gestiones, setGestiones] = useState<
    Array<{
      id: string;
      resultado: string;
      observaciones: string | null;
      usuarioNombre: string;
      createdAt: string;
    }>
  >([]);
  const [guardandoGestion, setGuardandoGestion] = useState(false);

  useEffect(() => {
    Promise.all([
      fetch(`/api/tickets/${id}`).then((r) => r.json()),
      fetch("/api/tecnicos").then((r) => r.json()),
    ]).then(([ticketData, tecData]) => {
      if (ticketData.error) {
        setError(ticketData.error);
        setLoading(false);
        return;
      }
      const t = ticketData.ticket;
      setCodigo(t.codigo);
      setEditable(t.editable !== false);
      clienteInicial.current = { id: t.cliente.id, nombre: t.cliente.nombre };
      setClienteId(t.cliente.id);
      setClienteNombre(t.cliente.nombre);
      setClienteCedula(t.cliente.cedula);
      setClienteTelefono(t.cliente.telefono);
      setClienteSector(t.cliente.sector);
      setRiesgoBaja(!!t.clienteRiesgoBaja);
      setRiesgoResuelto(!!t.clienteRiesgoBajaResueltoEn);
      setRiesgoMotivo(t.clienteRiesgoBajaMotivo || "");
      setRiesgoActivadoEn(t.clienteRiesgoBajaActivadoEn || null);
      if (t.clienteRiesgoBaja) {
        fetch(`/api/tickets/${id}/riesgo-baja/gestion`, { cache: "no-store" })
          .then((r) => r.json())
          .then((d) => setGestiones(d.gestiones || []))
          .catch(() => {});
      }
      const estructurado = Boolean(t.motivoCategoria);
      setTieneMotivoEstructurado(estructurado);
      motivoLegacyInicial.current = {
        motivo: t.motivo || "",
        descripcion: t.descripcion || "",
      };
      setMotivoForm({
        motivoCategoria: t.motivoCategoria || "",
        motivoCategoriaOtro: t.motivoCategoriaOtro || "",
        motivoProblema: t.motivoProblema || "",
        motivoProblemaOtro: t.motivoProblemaOtro || "",
        motivoDetalle: t.motivoDetalle || "",
        motivoImpacto: t.motivoImpacto || "",
        motivoObservaciones: t.motivoObservaciones || "",
        clienteSituacion: t.clienteSituacion || "",
        clienteRiesgoBajaMotivo: t.clienteRiesgoBajaMotivo || "",
        prioridad: t.prioridad || "MEDIA",
      });
      setForm({
        tipo: t.tipo,
        prioridad: t.prioridad,
        estado: t.estado,
        motivo: t.motivo || "",
        descripcion: t.descripcion || "",
        tecnicoIds: t.tecnicoIds?.length
          ? t.tecnicoIds
          : t.tecnicoId
            ? [t.tecnicoId]
            : [],
        programadoEn: toDatetimeLocalValue(t.programadoEn),
        modalidadSoporte: t.modalidadSoporte === "EXPRESS" ? "EXPRESS" : "COMPLETO",
        trabajoExpress: (t.trabajoExpress as TrabajoExpress | null) || "",
        trabajoExpressOtro: t.trabajoExpressOtro || "",
        numeroContratoInstalar: t.numeroContratoInstalar || "",
      });
      programadoEnInicial.current = toDatetimeLocalValue(t.programadoEn);
      setMotivoReprogramacion("");
      setTecnicos(tecData.tecnicos);
      setLoading(false);
    });
  }, [id]);

  async function buscarClientes(q: string) {
    setBusquedaCliente(q);
    if (q.length < 2) {
      setResultadosCliente([]);
      return;
    }
    setBuscandoCliente(true);
    try {
      const res = await fetch(`/api/clientes?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      setResultadosCliente(data.clientes ?? []);
    } catch {
      setResultadosCliente([]);
    } finally {
      setBuscandoCliente(false);
    }
  }

  function seleccionarCliente(c: ClienteBusqueda) {
    setClienteId(c.id);
    setClienteNombre(c.nombre);
    setClienteCedula(c.cedula);
    setClienteTelefono(c.telefono);
    setClienteSector(c.sector);
    setResultadosCliente([]);
    setBusquedaCliente("");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!editable) return;

    const esSoporteSubmit = form.tipo === "SOPORTE";
    const esExpressSubmit = esSoporteSubmit && form.modalidadSoporte === "EXPRESS";
    if (esExpressSubmit && !form.trabajoExpress) {
      setError("Seleccione el trabajo Express a realizar");
      return;
    }
    if (
      esExpressSubmit &&
      form.trabajoExpress === "OTRO" &&
      form.trabajoExpressOtro.trim().length < 3
    ) {
      setError("Indique el detalle del trabajo (Otro)");
      return;
    }

    if (tieneMotivoEstructurado) {
      const motivoCheck = validarMotivoEstructurado({
        categoria: motivoForm.motivoCategoria,
        categoriaOtro: motivoForm.motivoCategoriaOtro,
        problema: motivoForm.motivoProblema,
        problemaOtro: motivoForm.motivoProblemaOtro,
        detalle: motivoForm.motivoDetalle,
        impacto: motivoForm.motivoImpacto,
        observaciones: motivoForm.motivoObservaciones,
      });
      if (!motivoCheck.ok) {
        setError(motivoCheck.error);
        return;
      }
    }

    if (riesgoBaja && !riesgoResuelto && form.prioridad !== "ALTA") {
      setError("Con riesgo de baja activo la prioridad debe permanecer en ALTA");
      return;
    }

    setGuardando(true);
    setError("");
    setExito("");

    const cambioFechaProgramada =
      form.tipo !== "INFRAESTRUCTURA" && form.programadoEn !== programadoEnInicial.current;
    if (cambioFechaProgramada && !motivoReprogramacion.trim()) {
      setError("Debe ingresar el motivo de reprogramación al cambiar la fecha programada.");
      setGuardando(false);
      return;
    }

    const payload: Record<string, unknown> = {
      tipo: form.tipo,
      prioridad: riesgoBaja && !riesgoResuelto ? "ALTA" : form.prioridad,
      estado: form.estado,
      tecnicoIds: form.tecnicoIds,
      programadoEn: form.programadoEn || null,
      ...(cambioFechaProgramada ? { motivoReprogramacion: motivoReprogramacion.trim() } : {}),
      modalidadSoporte: esSoporteSubmit ? form.modalidadSoporte : "COMPLETO",
      trabajoExpress: esExpressSubmit ? form.trabajoExpress : null,
      trabajoExpressOtro:
        esExpressSubmit && form.trabajoExpress === "OTRO"
          ? form.trabajoExpressOtro
          : null,
    };

    if (tieneMotivoEstructurado) {
      payload.motivoCategoria = motivoForm.motivoCategoria;
      payload.motivoCategoriaOtro = motivoForm.motivoCategoriaOtro || null;
      payload.motivoProblema = motivoForm.motivoProblema;
      payload.motivoProblemaOtro = motivoForm.motivoProblemaOtro || null;
      payload.motivoDetalle = motivoForm.motivoDetalle;
      payload.motivoImpacto = motivoForm.motivoImpacto;
      payload.motivoObservaciones = motivoForm.motivoObservaciones || null;
      payload.descripcion = form.descripcion;
    } else {
      // Legacy: solo enviar motivo/descripcion si el usuario los cambió.
      if (form.motivo !== motivoLegacyInicial.current.motivo) {
        payload.motivo = form.motivo;
      }
      if (form.descripcion !== motivoLegacyInicial.current.descripcion) {
        payload.descripcion = form.descripcion;
      }
    }

    const tieneClienteEditableSubmit = form.tipo !== "INFRAESTRUCTURA";

    const contratoCheck = validarNumeroContratoInstalar(
      form.tipo,
      form.numeroContratoInstalar
    );
    if (!contratoCheck.ok) {
      setError(contratoCheck.error);
      setGuardando(false);
      return;
    }
    if (form.tipo === "NUEVA_INSTALACION") {
      payload.numeroContratoInstalar = contratoCheck.numeroContratoInstalar;
    }

    if (tieneClienteEditableSubmit) {
      if (!clienteNombre.trim()) {
        setError("El nombre del cliente es obligatorio");
        setGuardando(false);
        return;
      }
      if (form.tipo === "SOPORTE" && clienteId !== clienteInicial.current.id) {
        payload.clienteId = clienteId;
      }
      if (clienteNombre.trim() !== clienteInicial.current.nombre) {
        payload.clienteNombre = clienteNombre.trim();
      }
    }

    const res = await fetch(`/api/tickets/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = await res.json();
    setGuardando(false);

    if (!res.ok) {
      setError(data.error || "Error al guardar");
      return;
    }

    programadoEnInicial.current = form.programadoEn;
    setMotivoReprogramacion("");
    setExito("Ticket actualizado correctamente");
    setTimeout(() => router.push("/supervisor"), 1500);
  }

  const esSoporte = form.tipo === "SOPORTE";
  const esExpress = esSoporte && form.modalidadSoporte === "EXPRESS";
  const esNuevaInstalacion = form.tipo === "NUEVA_INSTALACION";
  const tieneClienteEditable = form.tipo !== "INFRAESTRUCTURA";

  if (loading) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-infinity-600" />
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-slate-50">
      <AppHeader title={`Editar ${codigo}`} subtitle={clienteNombre} />

      <main className="max-w-lg mx-auto p-4 space-y-4">
        <Link
          href="/supervisor"
          className="inline-flex items-center gap-1 text-sm text-infinity-600 hover:underline"
        >
          <ArrowLeft className="w-4 h-4" />
          Volver al panel
        </Link>

        {error && (
          <div className="bg-red-50 text-red-700 p-3 rounded-xl text-sm">{error}</div>
        )}
        {exito && (
          <div className="bg-emerald-50 text-emerald-700 p-3 rounded-xl text-sm flex items-center gap-2">
            <CheckCircle className="w-4 h-4" />
            {exito}
          </div>
        )}

        {!editable && (
          <div className="bg-amber-50 text-amber-900 border border-amber-200 p-3 rounded-xl text-sm">
            La orden de servicio está cerrada. Este ticket no se puede modificar.
          </div>
        )}

        {riesgoBaja && (
          <section className="bg-red-50 border border-red-200 rounded-xl p-4 space-y-3">
            <h2 className="font-semibold text-red-900 text-sm">
              Cliente en riesgo de baja
              {riesgoResuelto ? " (recuperado)" : " — alerta activa"}
            </h2>
            {riesgoMotivo && (
              <p className="text-sm text-red-900">
                <span className="text-red-700">Inconformidad:</span> {riesgoMotivo}
              </p>
            )}
            {riesgoActivadoEn && (
              <p className="text-xs text-red-800">Activado: {riesgoActivadoEn}</p>
            )}
            {!riesgoResuelto && (
              <div className="space-y-2 bg-white/70 rounded-lg p-3 border border-red-100">
                <p className="text-xs text-slate-600">
                  Registrar gestión documentada. Solo «Cliente recuperado» cierra la alerta.
                </p>
                <select
                  className="w-full border rounded-lg px-2 py-1.5 text-sm"
                  value={gestionResultado}
                  onChange={(e) => setGestionResultado(e.target.value)}
                >
                  {RESULTADOS_GESTION_RIESGO.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
                <textarea
                  className={`w-full border rounded-lg px-2 py-1.5 text-sm min-h-[3rem] ${inputMayusculasClass}`}
                  placeholder={
                    gestionResultado === "RECUPERADO"
                      ? "Observaciones obligatorias del resultado de recuperación"
                      : "Observaciones de la gestión"
                  }
                  value={gestionObs}
                  onChange={(e) => setGestionObs(e.target.value)}
                  required={gestionResultado === "RECUPERADO"}
                />
                <button
                  type="button"
                  disabled={guardandoGestion}
                  onClick={async () => {
                    if (gestionResultado === "RECUPERADO") {
                      const obs = validarObservacionesRecuperacion(gestionObs);
                      if (!obs.ok) {
                        setError(obs.error);
                        return;
                      }
                    }
                    setGuardandoGestion(true);
                    setError("");
                    const res = await fetch(`/api/tickets/${id}/riesgo-baja/gestion`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        resultado: gestionResultado,
                        observaciones: gestionObs,
                      }),
                    });
                    const data = await res.json().catch(() => ({}));
                    setGuardandoGestion(false);
                    if (!res.ok) {
                      setError(data.error || "No se pudo registrar la gestión");
                      return;
                    }
                    setExito(
                      data.resuelto
                        ? "Gestión registrada. Cliente recuperado — alerta cerrada."
                        : "Gestión registrada."
                    );
                    if (data.resuelto) setRiesgoResuelto(true);
                    const g = await fetch(`/api/tickets/${id}/riesgo-baja/gestion`, {
                      cache: "no-store",
                    }).then((r) => r.json());
                    setGestiones(g.gestiones || []);
                    setGestionObs("");
                  }}
                  className="px-3 py-1.5 rounded-lg bg-red-700 text-white text-sm font-medium disabled:opacity-50"
                >
                  {guardandoGestion ? "Guardando…" : "Registrar gestión"}
                </button>
              </div>
            )}
            {gestiones.length > 0 && (
              <ul className="text-xs space-y-1 border-t border-red-100 pt-2">
                {gestiones.map((g) => (
                  <li key={g.id} className="text-slate-700">
                    <strong>{g.resultado}</strong> · {g.usuarioNombre} · {g.createdAt}
                    {g.observaciones ? ` — ${g.observaciones}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <form onSubmit={handleSubmit} className="bg-white rounded-xl border p-4 space-y-4">
          <fieldset disabled={!editable} className="space-y-4 disabled:opacity-60">
          {tieneClienteEditable && (
            <section className="space-y-3 pb-4 border-b border-slate-100">
              <h2 className="font-semibold text-slate-900">Cliente</h2>
              <p className="text-xs text-slate-500">
                {esSoporte
                  ? "Puede corregir el nombre o buscar otro cliente para reasignar el ticket."
                  : "Puede corregir el nombre del cliente asociado al ticket."}
              </p>

              {esSoporte && (
              <div className="relative">
                <Search className="absolute left-3 top-3 w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  placeholder="Buscar otro cliente (cédula, nombre, teléfono)…"
                  value={busquedaCliente}
                  onChange={(e) => void buscarClientes(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 border rounded-xl text-sm"
                />
                {buscandoCliente && (
                  <Loader2 className="absolute right-3 top-3 w-4 h-4 animate-spin text-slate-400" />
                )}
                {resultadosCliente.length > 0 && (
                  <div className="absolute z-10 w-full mt-1 bg-white border rounded-xl shadow-lg max-h-48 overflow-y-auto">
                    {resultadosCliente.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => seleccionarCliente(c)}
                        className="w-full text-left px-4 py-2 hover:bg-slate-50 text-sm border-b last:border-0"
                      >
                        <span className="font-medium">{c.nombre}</span>
                        <span className="text-slate-500 ml-2">{c.cedula}</span>
                        <span className="text-slate-400 block text-xs">{c.sector}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              )}

              <div className="grid grid-cols-2 gap-2 text-xs text-slate-500 bg-slate-50 rounded-lg p-3">
                <p>
                  <span className="text-slate-400">Cédula:</span> {clienteCedula}
                </p>
                <p>
                  <span className="text-slate-400">Teléfono:</span> {clienteTelefono}
                </p>
                <p className="col-span-2">
                  <span className="text-slate-400">Sector:</span> {clienteSector}
                </p>
              </div>

              <div>
                <label className="text-xs text-slate-500">Nombre del cliente</label>
                <input
                  type="text"
                  required
                  value={clienteNombre}
                  onChange={(e) => setClienteNombre(e.target.value)}
                  className={`w-full px-3 py-2 border rounded-lg text-sm mt-0.5 ${inputMayusculasClass}`}
                />
              </div>

              {esSoporte && clienteId !== clienteInicial.current.id && (
                <p className="text-xs text-infinity-700 bg-infinity-50 border border-infinity-200 rounded-lg px-3 py-2">
                  El ticket se reasignará al cliente seleccionado al guardar.
                </p>
              )}
            </section>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-slate-500">Tipo de trabajo</label>
              <select
                value={form.tipo}
                onChange={(e) => {
                  const tipo = e.target.value;
                  setForm({
                    ...form,
                    tipo,
                    modalidadSoporte:
                      tipo === "SOPORTE" ? form.modalidadSoporte : "COMPLETO",
                    trabajoExpress: tipo === "SOPORTE" ? form.trabajoExpress : "",
                    trabajoExpressOtro: tipo === "SOPORTE" ? form.trabajoExpressOtro : "",
                  });
                }}
                className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
              >
                {TIPOS.map((t) => (
                  <option key={t} value={t}>{TIPO_LABELS[t]}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs text-slate-500">Prioridad</label>
              <select
                value={form.prioridad}
                onChange={(e) => setForm({ ...form, prioridad: e.target.value })}
                className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
                disabled={riesgoBaja && !riesgoResuelto}
              >
                <option value="ALTA">Alta (SLA 4h)</option>
                <option value="MEDIA">Media (SLA 8h)</option>
                <option value="BAJA">Baja (SLA 24h)</option>
              </select>
              {riesgoBaja && !riesgoResuelto && (
                <p className="text-xs text-red-700 mt-1">
                  Riesgo de baja activo: prioridad fijada en ALTA.
                </p>
              )}
            </div>
          </div>

          {esNuevaInstalacion && (
            <div>
              <label className="text-xs text-slate-500">
                Número de contrato a instalar *
              </label>
              <input
                type="text"
                required
                maxLength={80}
                placeholder="Ingrese el número de contrato"
                value={form.numeroContratoInstalar}
                onChange={(e) =>
                  setForm({ ...form, numeroContratoInstalar: e.target.value })
                }
                className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
              />
            </div>
          )}

          {esSoporte && (
            <div className="space-y-2">
              <label className="text-xs text-slate-500">Modalidad de soporte *</label>
              <div className="grid grid-cols-2 gap-2">
                {(["COMPLETO", "EXPRESS"] as ModalidadSoporte[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() =>
                      setForm({
                        ...form,
                        modalidadSoporte: m,
                        trabajoExpress: m === "EXPRESS" ? form.trabajoExpress : "",
                        trabajoExpressOtro: m === "EXPRESS" ? form.trabajoExpressOtro : "",
                      })
                    }
                    className={`px-3 py-2.5 rounded-lg border text-sm font-medium transition ${
                      form.modalidadSoporte === m
                        ? m === "EXPRESS"
                          ? "border-amber-500 bg-amber-50 text-amber-900"
                          : "border-infinity-600 bg-infinity-50 text-infinity-800"
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {MODALIDAD_SOPORTE_LABELS[m]}
                  </button>
                ))}
              </div>
              <p className="text-xs text-slate-500">
                {esExpress
                  ? "Al guardar, el técnico verá el formulario Express simplificado."
                  : "El técnico completará el formulario técnico completo."}
              </p>
            </div>
          )}

          {esExpress && (
            <div className="space-y-2">
              <div>
                <label className="text-xs text-slate-500">Trabajo Express *</label>
                <select
                  value={form.trabajoExpress}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      trabajoExpress: e.target.value as TrabajoExpress | "",
                    })
                  }
                  className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
                  required
                >
                  <option value="">Seleccionar trabajo…</option>
                  {TRABAJOS_EXPRESS.map((t) => (
                    <option key={t} value={t}>
                      {TRABAJO_EXPRESS_LABELS[t]}
                    </option>
                  ))}
                </select>
              </div>
              {form.trabajoExpress === "OTRO" && (
                <div>
                  <label className="text-xs text-slate-500">Detalle del trabajo *</label>
                  <input
                    type="text"
                    required
                    placeholder="Describa el trabajo Express"
                    value={form.trabajoExpressOtro}
                    onChange={(e) =>
                      setForm({ ...form, trabajoExpressOtro: e.target.value })
                    }
                    className={`w-full px-3 py-2 border rounded-lg text-sm mt-0.5 ${inputMayusculasClass}`}
                  />
                </div>
              )}
            </div>
          )}

          <div>
            <label className="text-xs text-slate-500">Estado</label>
            <select
              value={form.estado}
              onChange={(e) => setForm({ ...form, estado: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
            >
              {ESTADOS.map((est) => (
                <option key={est} value={est}>{ESTADO_LABELS[est]}</option>
              ))}
            </select>
            <p className="text-xs text-slate-400 mt-1">
              Usa &quot;Cancelado&quot; para anular. Cambia a &quot;Pendiente&quot; para reabrir.
            </p>
          </div>

          <TecnicoMultiSelect
            label="Técnicos asignados"
            tecnicos={tecnicos}
            selected={form.tecnicoIds}
            onChange={(tecnicoIds) => setForm({ ...form, tecnicoIds })}
          />

          <div>
            <label className="text-xs text-slate-500">Fecha y hora programada</label>
            <input
              type="datetime-local"
              value={form.programadoEn}
              onChange={(e) => setForm({ ...form, programadoEn: e.target.value })}
              className="w-full px-3 py-2 border rounded-lg text-sm mt-0.5"
            />
          </div>

          {form.tipo !== "INFRAESTRUCTURA" &&
            form.programadoEn !== programadoEnInicial.current && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 p-3 space-y-1.5">
                <label className="text-xs font-semibold text-indigo-900">
                  Motivo de reprogramación *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Ej. Cliente solicitó cambio de horario para el lunes 10:00"
                  value={motivoReprogramacion}
                  onChange={(e) => setMotivoReprogramacion(e.target.value)}
                  className="w-full px-3 py-2 border border-indigo-300 rounded-lg text-sm bg-white"
                />
                <p className="text-[11px] text-indigo-700">
                  Obligatorio al cambiar la fecha programada. Se detendrá el reloj de atención
                  actual y se conservará el historial del ciclo anterior.
                </p>
              </div>
            )}

          {tieneMotivoEstructurado ? (
            <MotivoTecnicoForm
              value={motivoForm}
              onChange={setMotivoForm}
              mostrarSituacionCliente={false}
              autoPrioridadAltaEnRiesgo={false}
            />
          ) : (
            <div>
              <label className="text-xs text-slate-500">Motivo (legacy)</label>
              <input
                type="text"
                value={form.motivo}
                onChange={(e) => setForm({ ...form, motivo: e.target.value })}
                className={`w-full px-3 py-2 border rounded-lg text-sm mt-0.5 ${inputMayusculasClass}`}
              />
              <p className="text-[11px] text-slate-400 mt-1">
                Solo se guarda si modifica este campo. Los tickets nuevos usan motivo
                técnico estructurado.
              </p>
            </div>
          )}

          <div>
            <label className="text-xs text-slate-500">Descripción</label>
            <textarea
              rows={3}
              value={form.descripcion}
              onChange={(e) =>
                setForm({ ...form, descripcion: e.target.value })
              }
              className={`w-full px-3 py-2 border rounded-lg text-sm mt-0.5 resize-none ${inputMayusculasClass}`}
            />
          </div>

          <button
            type="submit"
            disabled={guardando || !editable}
            className="w-full py-3 bg-infinity-600 hover:bg-infinity-700 text-white font-semibold rounded-xl disabled:opacity-50"
          >
            {guardando ? "Guardando..." : "Guardar cambios"}
          </button>
          </fieldset>
        </form>
      </main>
    </div>
  );
}
