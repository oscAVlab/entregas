// osc[AV]lab Entregas · Edge Function "entregas" v0.9 (portadas + escuchas + «se imprime»)
// Única puerta entre la web (GitHub Pages) y Supabase.
// - La web NO lleva ninguna clave: habla solo con esta función.
// - La service role vive aquí (variable de entorno del servidor, nunca en el repo).
// - Las tablas tienen RLS sin políticas: nadie más puede leerlas.
// Desplegar con "Verify JWT" DESACTIVADO (la función valida ella misma la sesión).

import { createClient } from "npm:@supabase/supabase-js@2.120.1";

const URL_SB = Deno.env.get("SUPABASE_URL")!;
const SERVICIO = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const BUCKET = "entregas";
const WEB = Deno.env.get("ENTREGAS_WEB") ?? "https://oscavlab.github.io/entregas/";
// Almacén de audios: Cloudflare R2 si están sus secretos (archivos de hasta 5 GB); si no, Supabase Storage.
const R2 = {
  cuenta: Deno.env.get("R2_ACCOUNT_ID") ?? "",
  clave: Deno.env.get("R2_ACCESS_KEY_ID") ?? "",
  secreto: Deno.env.get("R2_SECRET_ACCESS_KEY") ?? "",
  bucket: Deno.env.get("R2_BUCKET") ?? "entregas",
};
const USA_R2 = !!(R2.cuenta && R2.clave && R2.secreto);
const MAX_MB = Number(Deno.env.get("ENTREGAS_MAX_MB") ?? (USA_R2 ? "4900" : "50"));
const ORIGENES = (Deno.env.get("ENTREGAS_ORIGENES") ??
  "https://oscavlab.github.io,http://localhost:8080,http://127.0.0.1:8080").split(",");

const db = createClient(URL_SB, SERVICIO, { auth: { persistSession: false, autoRefreshToken: false } });
const authPublico = () => createClient(URL_SB, ANON, { auth: { persistSession: false, autoRefreshToken: false } });

const MIMES = new Set([
  "audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/mp3", "audio/flac", "audio/x-flac",
  "audio/aac", "audio/mp4", "audio/x-m4a", "audio/aiff", "audio/x-aiff", "audio/ogg",
]);
const SERVICIOS = new Set(["produ", "mix", "master"]);
const TIPOS = new Set(["referencia", "version"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Fallo extends Error {
  constructor(public estado: number, msg: string, public extra: Record<string, unknown> = {}) { super(msg); }
}

// ---------- utilidades ----------
function cabeceras(origen: string | null): Headers {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Vary": "Origin",
  });
  if (origen && ORIGENES.includes(origen)) {
    h.set("Access-Control-Allow-Origin", origen);
    h.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    h.set("Access-Control-Allow-Headers", "authorization, content-type");
    h.set("Access-Control-Max-Age", "600");
  }
  return h;
}

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const desdeB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

function igualesTiempoConstante(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

async function pbkdf2(clave: string, sal: Uint8Array, iter: number) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(clave), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: sal, iterations: iter }, k, 256));
}
async function hashClave(clave: string) {
  const sal = crypto.getRandomValues(new Uint8Array(16));
  const iter = 120000;
  return `pbkdf2$${iter}$${aB64(sal)}$${aB64(await pbkdf2(clave, sal, iter))}`;
}
async function verificaClave(clave: string, guardado: string) {
  const [alg, iter, sal, hash] = guardado.split("$");
  if (alg !== "pbkdf2") return false;
  return igualesTiempoConstante(await pbkdf2(clave, desdeB64(sal), Number(iter)), desdeB64(hash));
}

function texto(v: unknown, max: number, obligatorio = false): string | null {
  if (v === null || v === undefined || v === "") {
    if (obligatorio) throw new Fallo(400, "Falta un campo");
    return null;
  }
  const s = String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  if (obligatorio && !s) throw new Fallo(400, "Falta un campo");
  return s.slice(0, max);
}
function id(v: unknown): string {
  const s = String(v ?? "");
  if (!UUID.test(s)) throw new Fallo(400, "Identificador no válido");
  return s;
}
function numero(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Fallo(400, "Número fuera de rango");
  return n;
}

async function limite(clave: string, max: number, segundos: number) {
  const { data, error } = await db.rpc("ent_limite", { p_clave: clave, p_max: max, p_segundos: segundos });
  if (error) throw new Fallo(500, "Error interno");
  if (!data) throw new Fallo(429, "Demasiadas peticiones. Espera un momento.");
}

function q<T>(r: { data: T; error: unknown }): T {
  if (r.error) { console.error(r.error); throw new Fallo(500, "Error interno"); }
  return r.data;
}

// ---------- Cloudflare R2 (S3 SigV4 con URLs prefirmadas, sin dependencias) ----------
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
async function hmac(clave: ArrayBuffer | Uint8Array, dato: string) {
  const k = await crypto.subtle.importKey("raw", clave, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(dato));
}
async function r2Firmar(metodo: string, ruta: string, segundos: number, extra: Record<string, string> = {}) {
  const host = `${R2.cuenta}.r2.cloudflarestorage.com`;
  const camino = `/${R2.bucket}/${ruta.split("/").map(rfc3986).join("/")}`;
  const ahora = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dia = ahora.slice(0, 8);
  const ambito = `${dia}/auto/s3/aws4_request`;
  const params: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${R2.clave}/${ambito}`,
    "X-Amz-Date": ahora,
    "X-Amz-Expires": String(Math.min(segundos, 604800)),
    "X-Amz-SignedHeaders": "host",
    ...extra,
  };
  const consulta = Object.keys(params).sort().map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`).join("&");
  const canonica = [metodo, camino, consulta, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const aFirmar = ["AWS4-HMAC-SHA256", ahora, ambito, hex(await crypto.subtle.digest("SHA-256", enc.encode(canonica)))].join("\n");
  let k = await hmac(enc.encode("AWS4" + R2.secreto), dia);
  for (const p of ["auto", "s3", "aws4_request"]) k = await hmac(k, p);
  return `https://${host}${camino}?${consulta}&X-Amz-Signature=${hex(await hmac(k, aFirmar))}`;
}
const disposicion = (nombre: string) => `attachment; filename*=UTF-8''${rfc3986(nombre)}`;

// Operaciones de almacén independientes del proveedor
async function urlEscucha(v: { ruta: string; almacen: string }) {
  if (v.almacen === "r2") return r2Firmar("GET", v.ruta, 7200);
  const r = await db.storage.from(BUCKET).createSignedUrl(v.ruta, 7200);
  return r.data?.signedUrl ?? null;
}
async function urlDescarga(v: { ruta: string; almacen: string; archivo: string }) {
  if (v.almacen === "r2") return r2Firmar("GET", v.ruta, 1800, { "response-content-disposition": disposicion(v.archivo) });
  const r = await db.storage.from(BUCKET).createSignedUrl(v.ruta, 1800, { download: v.archivo });
  return r.data?.signedUrl ?? null;
}
async function existe(ruta: string, almacen: string) {
  if (almacen === "r2") return (await fetch(await r2Firmar("HEAD", ruta, 60), { method: "HEAD" })).ok;
  return !(await db.storage.from(BUCKET).createSignedUrl(ruta, 10)).error;
}
async function borrarArchivos(vs: { ruta: string; almacen: string }[]) {
  for (const v of vs.filter((x) => x.almacen === "r2")) await fetch(await r2Firmar("DELETE", v.ruta, 60), { method: "DELETE" }).catch(() => {});
  const sb = vs.filter((x) => x.almacen !== "r2").map((x) => x.ruta);
  for (let k = 0; k < sb.length; k += 100) await db.storage.from(BUCKET).remove(sb.slice(k, k + 100));
}

// ---------- sesión del dueño ----------
// ---------- portadas (imágenes JPEG pequeñas, siempre en Supabase Storage) ----------
const TABLA_PORTADA: Record<string, string> = { carpeta: "ent_carpetas", proyecto: "ent_proyectos", cancion: "ent_canciones" };
// Devuelve un mapa ruta → URL firmada (2 h) para todas las rutas dadas de una vez.
async function urlsPortadas(rutas: (string | null | undefined)[]) {
  const unicas = [...new Set(rutas.filter(Boolean))] as string[];
  const m = new Map<string, string>();
  if (!unicas.length) return m;
  const { data } = await db.storage.from(BUCKET).createSignedUrls(unicas, 7200);
  for (const x of data ?? []) if (x.path && x.signedUrl) m.set(x.path, x.signedUrl);
  return m;
}
// Cambia { portada: ruta } por { portada_url } (nunca se devuelve la ruta interna).
function ponerPortada(o: Record<string, any> | null, m: Map<string, string>) {
  if (!o) return o;
  const r = o.portada;
  delete o.portada;
  o.portada_url = r ? m.get(r) ?? null : null;
  return o;
}
async function borrarPortadas(rutas: (string | null | undefined)[]) {
  const r = rutas.filter(Boolean) as string[];
  if (r.length) await db.storage.from(BUCKET).remove(r);
}

async function dueno(req: Request): Promise<string> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new Fallo(401, "Sesión requerida");
  const { data, error } = await db.auth.getUser(jwt);
  if (error || !data.user) throw new Fallo(401, "Sesión caducada");
  const fila = q(await db.from("ent_duenos").select("user_id").eq("user_id", data.user.id).maybeSingle());
  if (!fila) throw new Fallo(403, "Sin permiso");
  return data.user.id;
}

// ---------- enlaces de cliente ----------
async function enlaceValido(token: unknown, clave: unknown, ip: string) {
  const t = String(token ?? "");
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(t)) throw new Fallo(404, "Enlace no válido");
  const e = q(await db.from("ent_enlaces").select("*").eq("token", t).maybeSingle());
  if (!e || !e.activo) throw new Fallo(404, "Enlace no válido o revocado");
  if (e.caduca && new Date(e.caduca) < new Date()) throw new Fallo(410, "Este enlace ha caducado");
  if (e.clave_hash) {
    if (!clave) throw new Fallo(401, "Este enlace tiene contraseña", { necesitaClave: true });
    // Solo cuentan los fallos: el cliente con la clave buena puede seguir escuchando y comentando.
    const k = `clave:${ip}:${e.id}`;
    const { data: libre } = await db.rpc("ent_limite_ver", { p_clave: k, p_max: 8, p_segundos: 600 });
    if (libre === false) throw new Fallo(429, "Demasiados intentos. Espera unos minutos.");
    if (!(await verificaClave(String(clave), e.clave_hash))) {
      await db.rpc("ent_limite", { p_clave: k, p_max: 8, p_segundos: 600 });
      throw new Fallo(401, "Contraseña incorrecta", { necesitaClave: true });
    }
  }
  return e;
}

// ---------- desde dónde escucha el cliente (país, ciudad aproximada, dispositivo; nunca la IP) ----------
const DISPOSITIVOS = new Set(["movil", "tablet", "ordenador"]);
function origenCliente(b: Record<string, any>) {
  const o = (b.origen && typeof b.origen === "object") ? b.origen : {};
  const pais = String(o.pais ?? "").toUpperCase();
  return {
    pais: /^[A-Z]{2}$/.test(pais) ? pais : null,
    ciudad: texto(o.ciudad, 80),
    dispositivo: DISPOSITIVOS.has(String(o.dispositivo)) ? String(o.dispositivo) : null,
    navegador: texto(o.navegador, 30),
  };
}

// ---------- lectura de un proyecto ----------
async function cargarProyecto(proyectoId: string, enlaceId: string | null, permiteDescarga: boolean, cancionId: string | null = null) {
  const proyecto = q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio,notas,carpeta_id,creado,portada").eq("id", proyectoId).maybeSingle());
  if (!proyecto) throw new Fallo(404, "Proyecto no encontrado");
  let cq = db.from("ent_canciones").select("id,nombre,orden,creado,portada").eq("proyecto_id", proyectoId);
  if (cancionId) cq = cq.eq("id", cancionId);
  const canciones = q(await cq.order("orden").order("creado")) ?? [];
  const idsC = canciones.map((c: { id: string }) => c.id);
  const versiones = idsC.length
    ? q(await db.from("ent_versiones").select("id,cancion_id,tipo,etiqueta,ruta,almacen,archivo,mime,bytes,duracion,picos,lufs,pico_db,notas,creado").in("cancion_id", idsC).order("creado")) ?? []
    : [];
  // URLs firmadas (2 h) para escuchar; descarga (30 min) solo si se permite.
  for (const v of versiones) {
    v.url = await urlEscucha(v);
    if (permiteDescarga) v.descarga = await urlDescarga(v);
    delete v.ruta; delete v.almacen;
  }
  const comentarios = await cargarComentarios(versiones.map((v: { id: string }) => v.id), enlaceId);
  // Portadas: la de cada canción, la del proyecto y, de respaldo, la de su carpeta.
  const k = proyecto.carpeta_id ? q(await db.from("ent_carpetas").select("portada").eq("id", proyecto.carpeta_id).maybeSingle()) : null;
  const m = await urlsPortadas([proyecto.portada, k?.portada, ...canciones.map((c: any) => c.portada)]);
  ponerPortada(proyecto, m);
  proyecto.carpeta_portada_url = k?.portada ? m.get(k.portada) ?? null : null;
  canciones.forEach((c: any) => ponerPortada(c, m));
  // «Se imprime»: aprobaciones vigentes (el cliente solo ve las de su enlace).
  let aq = db.from("ent_aprobaciones").select(CAMPOS_APR).is("retirada", null).order("creado", { ascending: false });
  aq = idsC.length ? aq.in("cancion_id", idsC) : aq.eq("cancion_id", "00000000-0000-0000-0000-000000000000");
  if (enlaceId) aq = aq.eq("enlace_id", enlaceId);
  const aprobaciones = (q(await aq) ?? []).map((a: any) => (enlaceId ? (({ enlace_id, ...r }) => r)(a) : a));
  return { proyecto, canciones, versiones, comentarios, aprobaciones };
}

const CAMPOS_APR = "id,enlace_id,version_id,cancion_id,quien,nota,etiqueta,archivo,bytes,version_creado,cancion,proyecto,creado";
const CAMPOS_COM = "id,version_id,t,texto,autor,es_dueno,privado,resuelto,creado,enlace_id";
// enlaceId: si se pasa, es la vista de un cliente (sin notas internas) y se marca «mio» en sus comentarios.
async function cargarComentarios(idsV: string[], enlaceId: string | null) {
  if (!idsV.length) return [];
  let consulta = db.from("ent_comentarios").select(CAMPOS_COM).in("version_id", idsV).order("t");
  if (enlaceId) consulta = consulta.eq("privado", false);
  const filas = q(await consulta) ?? [];
  return filas.map((c: Record<string, unknown>) => limpiarCom(c, enlaceId));
}
function limpiarCom(c: Record<string, unknown>, enlaceId: string | null) {
  const { enlace_id, ...resto } = c;
  return { ...resto, mio: enlaceId ? enlace_id === enlaceId : !!c.es_dueno };
}

async function idsVersionesDeProyecto(proyectoId: string): Promise<string[]> {
  const c = q(await db.from("ent_canciones").select("id").eq("proyecto_id", proyectoId)) ?? [];
  if (!c.length) return [];
  const v = q(await db.from("ent_versiones").select("id").in("cancion_id", c.map((x: { id: string }) => x.id))) ?? [];
  return v.map((x: { id: string }) => x.id);
}

// ---------- alcance de un enlace: carpeta, proyecto o canción ----------
type Enlace = { id: string; carpeta_id: string | null; proyecto_id: string | null; cancion_id: string | null; [k: string]: any };
const alcance = (e: Enlace) => (e.carpeta_id ? "carpeta" : e.cancion_id ? "cancion" : "proyecto");
async function proyectosDeEnlace(e: Enlace): Promise<string[]> {
  if (!e.carpeta_id) return [e.proyecto_id!];
  return (q(await db.from("ent_proyectos").select("id").eq("carpeta_id", e.carpeta_id)) ?? []).map((x: { id: string }) => x.id);
}
// Proyecto pedido por el cliente dentro de su enlace (en carpetas elige; si no, es el del enlace).
async function proyectoDeEnlace(e: Enlace, pedido: unknown): Promise<string> {
  if (!e.carpeta_id) return e.proyecto_id!;
  const pid = id(pedido);
  if (!(await proyectosDeEnlace(e)).includes(pid)) throw new Fallo(404, "Proyecto no encontrado");
  return pid;
}
async function idsVersionesEnlace(e: Enlace, soloProyecto: string | null = null): Promise<string[]> {
  const pids = soloProyecto ? [soloProyecto] : await proyectosDeEnlace(e);
  if (!pids.length) return [];
  let cq = db.from("ent_canciones").select("id").in("proyecto_id", pids);
  if (e.cancion_id) cq = cq.eq("id", e.cancion_id);
  const c = q(await cq) ?? [];
  if (!c.length) return [];
  const v = q(await db.from("ent_versiones").select("id").in("cancion_id", c.map((x: { id: string }) => x.id))) ?? [];
  return v.map((x: { id: string }) => x.id);
}
async function resumenProyectos(pids: string[]) {
  if (!pids.length) return [];
  const ps = q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio,creado,portada").in("id", pids).order("creado", { ascending: false })) ?? [];
  const mp = await urlsPortadas(ps.map((p: any) => p.portada));
  ps.forEach((p: any) => ponerPortada(p, mp));
  const cs = q(await db.from("ent_canciones").select("id,proyecto_id").in("proyecto_id", pids)) ?? [];
  const vs = cs.length ? q(await db.from("ent_versiones").select("cancion_id,creado").in("cancion_id", cs.map((c: { id: string }) => c.id))) ?? [] : [];
  const deC = new Map(cs.map((c: { id: string; proyecto_id: string }) => [c.id, c.proyecto_id]));
  return ps.map((p: Record<string, any>) => {
    const misV = vs.filter((v: { cancion_id: string }) => deC.get(v.cancion_id) === p.id);
    return { ...p, canciones: cs.filter((c: { proyecto_id: string }) => c.proyecto_id === p.id).length, versiones: misV.length,
      ultima: misV.reduce((m: string | null, v: { creado: string }) => (!m || v.creado > m ? v.creado : m), null) };
  });
}

async function rutasDe(columna: "cancion_id" | "id", valores: string[]) {
  if (!valores.length) return [];
  return (q(await db.from("ent_versiones").select("ruta,almacen").in(columna, valores)) ?? []) as { ruta: string; almacen: string }[];
}

// ---------- campos permitidos por tipo ----------
const TABLAS: Record<string, { tabla: string; limpiar: (d: Record<string, unknown>, crear: boolean) => Record<string, unknown> }> = {
  carpeta: {
    tabla: "ent_carpetas",
    limpiar: (d, crear) => quitarIndef({
      nombre: crear || "nombre" in d ? texto(d.nombre, 120, true) : undefined,
      orden: "orden" in d ? numero(d.orden, -1e6, 1e6) ?? 0 : undefined,
    }),
  },
  proyecto: {
    tabla: "ent_proyectos",
    limpiar: (d, crear) => quitarIndef({
      nombre: crear || "nombre" in d ? texto(d.nombre, 120, true) : undefined,
      cliente: "cliente" in d ? texto(d.cliente, 120) : undefined,
      servicio: "servicio" in d ? (SERVICIOS.has(String(d.servicio)) ? String(d.servicio) : (() => { throw new Fallo(400, "Servicio no válido"); })()) : undefined,
      notas: "notas" in d ? texto(d.notas, 4000) : undefined,
      carpeta_id: "carpeta_id" in d ? (d.carpeta_id ? id(d.carpeta_id) : null) : undefined,
    }),
  },
  cancion: {
    tabla: "ent_canciones",
    limpiar: (d, crear) => quitarIndef({
      nombre: crear || "nombre" in d ? texto(d.nombre, 120, true) : undefined,
      orden: "orden" in d ? numero(d.orden, -1e6, 1e6) ?? 0 : undefined,
      proyecto_id: crear ? id(d.proyecto_id) : undefined,
    }),
  },
  version: {
    tabla: "ent_versiones",
    limpiar: (d) => {
      if ("tipo" in d && !TIPOS.has(String(d.tipo))) throw new Fallo(400, "Tipo no válido");
      return quitarIndef({
        tipo: "tipo" in d ? String(d.tipo) : undefined,
        etiqueta: "etiqueta" in d ? texto(d.etiqueta, 60, true) : undefined,
        notas: "notas" in d ? texto(d.notas, 2000) : undefined,
      });
    },
  },
};
function quitarIndef(o: Record<string, unknown>) {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

// ---------- acciones ----------
type Ctx = { req: Request; b: Record<string, any>; ip: string };

const PUBLICAS: Record<string, (c: Ctx) => Promise<unknown>> = {
  async login({ b, ip }) {
    await limite(`login:${ip}`, 8, 900);
    const email = texto(b.email, 200, true)!;
    const { data, error } = await authPublico().auth.signInWithPassword({ email, password: String(b.clave ?? "") });
    if (error || !data.session) throw new Fallo(401, "Email o contraseña incorrectos");
    const ok = q(await db.from("ent_duenos").select("user_id").eq("user_id", data.user.id).maybeSingle());
    if (!ok) throw new Fallo(403, "Esta cuenta no tiene acceso al panel");
    return sesion(data.session);
  },
  async refrescar({ b, ip }) {
    await limite(`refresco:${ip}`, 30, 600);
    const { data, error } = await authPublico().auth.refreshSession({ refresh_token: String(b.refresh ?? "") });
    if (error || !data.session) throw new Fallo(401, "Sesión caducada");
    return sesion(data.session);
  },
  async recuperar({ b, ip }) {
    await limite(`recup:${ip}`, 3, 3600);
    const email = texto(b.email, 200, true)!;
    // Respuesta siempre igual, exista o no la cuenta (no revela emails).
    await authPublico().auth.resetPasswordForEmail(email, { redirectTo: WEB });
    return { ok: true };
  },
  async nueva_clave({ b, ip }) {
    await limite(`nueva:${ip}`, 6, 3600);
    const { data, error } = await db.auth.getUser(String(b.acceso ?? ""));
    if (error || !data.user) throw new Fallo(401, "El enlace del email caducó. Pide otro.");
    const ok = q(await db.from("ent_duenos").select("user_id").eq("user_id", data.user.id).maybeSingle());
    if (!ok) throw new Fallo(403, "Esta cuenta no tiene acceso al panel");
    const clave = String(b.clave ?? "");
    if (clave.length < 10) throw new Fallo(400, "La contraseña debe tener al menos 10 caracteres");
    const r = await db.auth.admin.updateUserById(data.user.id, { password: clave });
    if (r.error) throw new Fallo(400, "No se pudo cambiar: " + r.error.message);
    return { ok: true };
  },
  async compartido({ b, ip }) {
    await limite(`ver:${ip}`, 60, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    const enlace = { nombre: e.nombre, permite_comentar: e.permite_comentar, permite_descarga: e.permite_descarga, caduca: e.caduca, alcance: alcance(e) };
    if (!b.proyecto) {
      await db.from("ent_enlaces").update({ visitas: (e.visitas ?? 0) + 1, ultimo_acceso: new Date().toISOString() }).eq("id", e.id);
      if (!b.dueno) await db.from("ent_visitas").insert({ enlace_id: e.id, ...origenCliente(b) });
    }
    let carpeta = null;
    if (e.carpeta_id) {
      carpeta = q(await db.from("ent_carpetas").select("nombre,portada").eq("id", e.carpeta_id).maybeSingle());
      ponerPortada(carpeta, await urlsPortadas([carpeta?.portada]));
      if (!b.proyecto) return { carpeta, proyectos: await resumenProyectos(await proyectosDeEnlace(e)), enlace };
    }
    const pid = await proyectoDeEnlace(e, b.proyecto);
    const datos = await cargarProyecto(pid, e.id, e.permite_descarga, e.cancion_id);
    return {
      ...datos,
      proyecto: { id: pid, nombre: datos.proyecto.nombre, cliente: datos.proyecto.cliente, servicio: datos.proyecto.servicio, notas: datos.proyecto.notas,
        portada_url: datos.proyecto.portada_url, carpeta_portada_url: datos.proyecto.carpeta_portada_url },
      carpeta, enlace,
    };
  },
  async comentarios_cliente({ b, ip }) {
    await limite(`poll:${ip}`, 40, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    const pid = b.proyecto ? await proyectoDeEnlace(e, b.proyecto) : null;
    return { comentarios: await cargarComentarios(await idsVersionesEnlace(e, pid), e.id) };
  },
  async comentar_cliente({ b, ip }) {
    await limite(`com:${ip}`, 15, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    if (!e.permite_comentar) throw new Fallo(403, "Este enlace no permite comentarios");
    await limite(`com-enlace:${e.id}`, 400, 86400);
    const vid = id(b.version_id);
    if (!(await idsVersionesEnlace(e)).includes(vid)) throw new Fallo(404, "Versión no encontrada");
    const fila = q(await db.from("ent_comentarios").insert({
      version_id: vid, t: numero(b.t, 0, 86400) ?? 0, texto: texto(b.texto, 2000, true),
      autor: texto(e.nombre, 60) ?? texto(b.autor, 60) ?? "Cliente", es_dueno: false, enlace_id: e.id,
    }).select(CAMPOS_COM).single());
    return { comentario: limpiarCom(fila, e.id) };
  },
  // El cliente solo puede editar o borrar los comentarios hechos desde su propio enlace.
  async editar_comentario_cliente({ b, ip }) {
    await limite(`com:${ip}`, 15, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    const d = datosComentario(b);
    const fila = q(await db.from("ent_comentarios").update(d).eq("id", id(b.id)).eq("enlace_id", e.id).select(CAMPOS_COM).maybeSingle());
    if (!fila) throw new Fallo(404, "Comentario no encontrado");
    return { comentario: limpiarCom(fila, e.id) };
  },
  async borrar_comentario_cliente({ b, ip }) {
    await limite(`com:${ip}`, 15, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    q(await db.from("ent_comentarios").delete().eq("id", id(b.id)).eq("enlace_id", e.id));
    return { ok: true };
  },
  // «Se imprime»: el cliente aprueba una versión de una canción. Sustituye a su aprobación anterior de esa canción.
  async aprobar_cliente({ b, ip }) {
    await limite(`apr:${ip}`, 10, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    const vid = id(b.version_id);
    if (!(await idsVersionesEnlace(e)).includes(vid)) throw new Fallo(404, "Versión no encontrada");
    const v = q(await db.from("ent_versiones").select("id,cancion_id,etiqueta,archivo,bytes,creado").eq("id", vid).single());
    const c = q(await db.from("ent_canciones").select("nombre,proyecto_id").eq("id", v.cancion_id).single());
    const p = q(await db.from("ent_proyectos").select("nombre").eq("id", c.proyecto_id).single());
    const ahora = new Date().toISOString();
    q(await db.from("ent_aprobaciones").update({ retirada: ahora }).eq("enlace_id", e.id).eq("cancion_id", v.cancion_id).is("retirada", null));
    const fila = q(await db.from("ent_aprobaciones").insert({
      enlace_id: e.id, version_id: v.id, cancion_id: v.cancion_id,
      quien: texto(e.nombre, 60) ?? texto(b.autor, 60) ?? "Cliente", nota: texto(b.nota, 1000),
      etiqueta: v.etiqueta, archivo: v.archivo, bytes: v.bytes, version_creado: v.creado, cancion: c.nombre, proyecto: p.nombre,
    }).select(CAMPOS_APR).single());
    const { enlace_id, ...r } = fila;
    return { aprobacion: r };
  },
  async retirar_aprobacion_cliente({ b, ip }) {
    await limite(`apr:${ip}`, 10, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    q(await db.from("ent_aprobaciones").update({ retirada: new Date().toISOString() }).eq("id", id(b.id)).eq("enlace_id", e.id).is("retirada", null));
    return { ok: true };
  },
  // Una escucha: el navegador la crea a los 20 s sonando y la va actualizando (segundos, hasta dónde, completa).
  async escucha_cliente({ b, ip }) {
    await limite(`esc:${ip}`, 120, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    const eid = id(b.id), vid = id(b.version_id);
    const datos = {
      segundos: numero(b.segundos, 0, 86400) ?? 0, hasta: numero(b.hasta, 0, 86400) ?? 0,
      completa: !!b.completa, actualizado: new Date().toISOString(),
    };
    const ya = q(await db.from("ent_escuchas").select("enlace_id,version_id,segundos").eq("id", eid).maybeSingle());
    if (ya) {
      if (ya.enlace_id !== e.id || ya.version_id !== vid) throw new Fallo(404, "Escucha no encontrada");
      datos.segundos = Math.max(datos.segundos, ya.segundos);
      q(await db.from("ent_escuchas").update(datos).eq("id", eid));
    } else {
      await limite(`esc-nueva:${e.id}`, 600, 86400);
      if (!(await idsVersionesEnlace(e)).includes(vid)) throw new Fallo(404, "Versión no encontrada");
      q(await db.from("ent_escuchas").insert({ id: eid, enlace_id: e.id, version_id: vid, ...datos, ...origenCliente(b) }));
    }
    return { ok: true };
  },
};

const CAMPOS_ENL = "id,nombre,token,caduca,permite_comentar,permite_descarga,activo,creado,clave_hash,carpeta_id,proyecto_id,cancion_id,visitas,ultimo_acceso";
function limpiarEnlace(e: Record<string, any>) {
  const { clave_hash, ...resto } = e;
  return { ...resto, con_clave: !!clave_hash, alcance: alcance(e as Enlace) };
}

function datosComentario(b: Record<string, any>) {
  const d: Record<string, unknown> = {};
  if ("texto" in b) d.texto = texto(b.texto, 2000, true);
  if ("t" in b) d.t = numero(b.t, 0, 86400) ?? 0;
  if (!Object.keys(d).length) throw new Fallo(400, "Nada que cambiar");
  return d;
}

function sesion(s: { access_token: string; refresh_token: string; expires_at?: number }) {
  return { acceso: s.access_token, refresh: s.refresh_token, caduca: s.expires_at ?? 0 };
}

const PRIVADAS: Record<string, (c: Ctx & { uid: string }) => Promise<unknown>> = {
  async limites() {
    return { maxMB: MAX_MB, almacen: USA_R2 ? "r2" : "sb" };
  },
  async arbol() {
    const carpetas = q(await db.from("ent_carpetas").select("id,nombre,orden,portada").order("orden").order("nombre")) ?? [];
    const mk = await urlsPortadas(carpetas.map((k: any) => k.portada));
    carpetas.forEach((k: any) => ponerPortada(k, mk));
    const proyectos = q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio,carpeta_id,creado").order("creado", { ascending: false })) ?? [];
    return { carpetas, proyectos };
  },
  async proyecto({ b }) {
    const pid = id(b.id);
    const datos = await cargarProyecto(pid, null, true);
    const enlaces = (q(await db.from("ent_enlaces").select(CAMPOS_ENL).eq("proyecto_id", pid).order("creado")) ?? []).map(limpiarEnlace);
    return { ...datos, enlaces };
  },
  async comentarios({ b }) {
    return { comentarios: await cargarComentarios(await idsVersionesDeProyecto(id(b.proyecto_id)), null) };
  },
  async crear({ b }) {
    const t = TABLAS[String(b.tipo)];
    if (!t || b.tipo === "version") throw new Fallo(400, "Tipo no válido");
    return { fila: q(await db.from(t.tabla).insert(t.limpiar(b.datos ?? {}, true)).select().single()) };
  },
  async editar({ b }) {
    const t = TABLAS[String(b.tipo)];
    if (!t) throw new Fallo(400, "Tipo no válido");
    const datos = t.limpiar(b.datos ?? {}, false);
    if (!Object.keys(datos).length) throw new Fallo(400, "Nada que cambiar");
    return { fila: q(await db.from(t.tabla).update(datos).eq("id", id(b.id)).select().single()) };
  },
  async borrar({ b }) {
    const tipo = String(b.tipo);
    const i = id(b.id);
    let rutas: { ruta: string; almacen: string }[] = [];
    if (tipo === "version") rutas = await rutasDe("id", [i]);
    else if (tipo === "cancion") rutas = await rutasDe("cancion_id", [i]);
    else if (tipo === "proyecto") {
      const c = q(await db.from("ent_canciones").select("id").eq("proyecto_id", i)) ?? [];
      rutas = await rutasDe("cancion_id", c.map((x: { id: string }) => x.id));
    } else if (tipo !== "carpeta" && tipo !== "comentario" && tipo !== "enlace") throw new Fallo(400, "Tipo no válido");
    // Portadas que se quedarían huérfanas.
    let portadas: string[] = [];
    if (TABLA_PORTADA[tipo]) portadas.push(...((q(await db.from(TABLA_PORTADA[tipo]).select("portada").eq("id", i)) ?? []).map((x: any) => x.portada)));
    if (tipo === "proyecto") portadas.push(...((q(await db.from("ent_canciones").select("portada").eq("proyecto_id", i)) ?? []).map((x: any) => x.portada)));
    const tabla = { version: "ent_versiones", cancion: "ent_canciones", proyecto: "ent_proyectos", carpeta: "ent_carpetas", comentario: "ent_comentarios", enlace: "ent_enlaces" }[tipo]!;
    q(await db.from(tabla).delete().eq("id", i));
    await borrarArchivos(rutas);
    await borrarPortadas(portadas);
    return { ok: true };
  },
  async preparar_subida({ b, uid }) {
    await limite(`subida:${uid}`, 60, 600);
    const cid = id(b.cancion_id);
    const c = q(await db.from("ent_canciones").select("id,proyecto_id").eq("id", cid).maybeSingle());
    if (!c) throw new Fallo(404, "Canción no encontrada");
    const mime = String(b.mime ?? "").toLowerCase();
    if (!MIMES.has(mime)) throw new Fallo(400, "Formato no admitido (usa WAV, AIFF, FLAC, MP3, AAC u OGG)");
    const bytes = numero(b.bytes, 1, 5e9) ?? 0;
    if (bytes > MAX_MB * 1024 * 1024) throw new Fallo(413, `El archivo pasa de ${MAX_MB} MB. Exporta FLAC o MP3 320 para escucha.`);
    const ext = (String(b.archivo ?? "").match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? "audio").toLowerCase();
    const ruta = `${c.proyecto_id}/${cid}/${crypto.randomUUID()}.${ext}`;
    if (USA_R2) return { ruta, url: await r2Firmar("PUT", ruta, 6 * 3600), almacen: "r2" };
    const s = q(await db.storage.from(BUCKET).createSignedUploadUrl(ruta));
    return { ruta, url: s.signedUrl, almacen: "sb" };
  },
  async confirmar_version({ b }) {
    const cid = id(b.cancion_id);
    const c = q(await db.from("ent_canciones").select("id,proyecto_id").eq("id", cid).maybeSingle());
    if (!c) throw new Fallo(404, "Canción no encontrada");
    const ruta = String(b.ruta ?? "");
    if (!ruta.startsWith(`${c.proyecto_id}/${cid}/`) || ruta.includes("..")) throw new Fallo(400, "Ruta no válida");
    const almacen = b.almacen === "r2" && USA_R2 ? "r2" : "sb";
    if (!(await existe(ruta, almacen))) throw new Fallo(400, "El archivo no llegó a subirse");
    const tipo = String(b.tipo ?? "version");
    if (!TIPOS.has(tipo)) throw new Fallo(400, "Tipo no válido");
    let picos = null;
    if (Array.isArray(b.picos) && b.picos.length <= 8000) picos = b.picos.map((x: unknown) => Math.max(-127, Math.min(127, Math.round(Number(x) || 0))));
    const fila = q(await db.from("ent_versiones").insert({
      cancion_id: cid, tipo, etiqueta: texto(b.etiqueta, 60, true), ruta, almacen,
      archivo: texto(b.archivo, 200, true), mime: texto(b.mime, 60), bytes: numero(b.bytes, 0, 5e9),
      duracion: numero(b.duracion, 0, 86400), picos,
      lufs: numero(b.lufs, -120, 10), pico_db: numero(b.pico_db, -200, 30), notas: texto(b.notas, 2000),
    }).select("id").single());
    return { id: fila.id };
  },
  async comentar({ b }) {
    const fila = q(await db.from("ent_comentarios").insert({
      version_id: id(b.version_id), t: numero(b.t, 0, 86400) ?? 0, texto: texto(b.texto, 2000, true),
      autor: texto(b.autor, 60) ?? "osc[AV]lab", es_dueno: true, privado: !!b.privado,
    }).select(CAMPOS_COM).single());
    return { comentario: limpiarCom(fila, null) };
  },
  async editar_comentario({ b }) {
    const fila = q(await db.from("ent_comentarios").update(datosComentario(b)).eq("id", id(b.id)).select(CAMPOS_COM).single());
    return { comentario: limpiarCom(fila, null) };
  },
  async resolver({ b }) {
    return { fila: q(await db.from("ent_comentarios").update({ resuelto: !!b.resuelto }).eq("id", id(b.id)).select("id,resuelto").single()) };
  },
  // Portada de una carpeta, proyecto o canción: la web la recorta a un cuadrado JPEG antes de subirla.
  async preparar_portada({ b, uid }) {
    await limite(`portada:${uid}`, 30, 600);
    const tabla = TABLA_PORTADA[String(b.tipo)];
    if (!tabla) throw new Fallo(400, "Tipo no válido");
    const i = id(b.id);
    if (!q(await db.from(tabla).select("id").eq("id", i).maybeSingle())) throw new Fallo(404, "No encontrado");
    const ruta = `portadas/${b.tipo}/${i}/${crypto.randomUUID()}.jpg`;
    const s = q(await db.storage.from(BUCKET).createSignedUploadUrl(ruta));
    return { ruta, url: s.signedUrl };
  },
  async confirmar_portada({ b }) {
    const tabla = TABLA_PORTADA[String(b.tipo)];
    if (!tabla) throw new Fallo(400, "Tipo no válido");
    const i = id(b.id);
    const ruta = String(b.ruta ?? "");
    if (!new RegExp(`^portadas/${b.tipo}/${i}/[0-9a-f-]{36}\\.jpg$`).test(ruta)) throw new Fallo(400, "Ruta no válida");
    if (!(await existe(ruta, "sb"))) throw new Fallo(400, "La imagen no llegó a subirse");
    const antes = q(await db.from(tabla).select("portada").eq("id", i).maybeSingle());
    if (!antes) throw new Fallo(404, "No encontrado");
    q(await db.from(tabla).update({ portada: ruta }).eq("id", i));
    if (antes.portada && antes.portada !== ruta) await borrarPortadas([antes.portada]);
    return { ok: true };
  },
  async quitar_portada({ b }) {
    const tabla = TABLA_PORTADA[String(b.tipo)];
    if (!tabla) throw new Fallo(400, "Tipo no válido");
    const i = id(b.id);
    const antes = q(await db.from(tabla).select("portada").eq("id", i).maybeSingle());
    q(await db.from(tabla).update({ portada: null }).eq("id", i));
    await borrarPortadas([antes?.portada]);
    return { ok: true };
  },
  async crear_enlace({ b }) {
    // Alcance: carpeta_id, cancion_id (su proyecto se deduce) o proyecto_id.
    let objetivo: Record<string, string>;
    if (b.carpeta_id) objetivo = { carpeta_id: id(b.carpeta_id) };
    else if (b.cancion_id) {
      const c = q(await db.from("ent_canciones").select("id,proyecto_id").eq("id", id(b.cancion_id)).maybeSingle());
      if (!c) throw new Fallo(404, "Canción no encontrada");
      objetivo = { proyecto_id: c.proyecto_id, cancion_id: c.id };
    } else objetivo = { proyecto_id: id(b.proyecto_id) };
    const dias = numero(b.dias, 0, 3650);
    const clave = b.clave ? String(b.clave) : "";
    if (clave && clave.length < 4) throw new Fallo(400, "La contraseña debe tener al menos 4 caracteres");
    const fila = q(await db.from("ent_enlaces").insert({
      ...objetivo, nombre: texto(b.nombre, 120),
      token: b64u(crypto.getRandomValues(new Uint8Array(32))),
      clave_hash: clave ? await hashClave(clave) : null,
      caduca: dias ? new Date(Date.now() + dias * 86400e3).toISOString() : null,
      permite_comentar: b.permite_comentar !== false, permite_descarga: !!b.permite_descarga,
    }).select(CAMPOS_ENL).single());
    return { enlace: limpiarEnlace(fila) };
  },
  async enlaces({ b }) {
    let cq = db.from("ent_enlaces").select(CAMPOS_ENL);
    if (b.tipo === "carpeta") cq = cq.eq("carpeta_id", id(b.id));
    else if (b.tipo === "cancion") cq = cq.eq("cancion_id", id(b.id));
    else if (b.tipo === "proyecto") cq = cq.eq("proyecto_id", id(b.id)).is("cancion_id", null);
    else throw new Fallo(400, "Tipo no válido");
    return { enlaces: (q(await cq.order("creado")) ?? []).map(limpiarEnlace) };
  },
  // Portada del dueño: comentarios por responder, últimas versiones, enlaces y espacio usado.
  async inicio() {
    const pend = q(await db.from("ent_comentarios").select("id,version_id,t,texto,autor,creado").eq("es_dueno", false).eq("resuelto", false).order("creado", { ascending: false }).limit(40)) ?? [];
    const ultV = q(await db.from("ent_versiones").select("id,cancion_id,etiqueta,tipo,archivo,creado").order("creado", { ascending: false }).limit(10)) ?? [];
    const todasV = q(await db.from("ent_versiones").select("id,cancion_id,etiqueta,bytes,almacen")) ?? [];
    const enl = q(await db.from("ent_enlaces").select(CAMPOS_ENL).eq("activo", true).order("ultimo_acceso", { ascending: false, nullsFirst: false }).limit(12)) ?? [];
    const idsC = [...new Set([...todasV.map((v: any) => v.cancion_id), ...enl.map((e: any) => e.cancion_id).filter(Boolean)])];
    const cs = idsC.length ? q(await db.from("ent_canciones").select("id,nombre,proyecto_id").in("id", idsC)) ?? [] : [];
    const idsP = [...new Set([...cs.map((c: any) => c.proyecto_id), ...enl.map((e: any) => e.proyecto_id).filter(Boolean)])];
    const ps = idsP.length ? q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio").in("id", idsP)) ?? [] : [];
    const idsK = enl.map((e: any) => e.carpeta_id).filter(Boolean);
    const ks = idsK.length ? q(await db.from("ent_carpetas").select("id,nombre").in("id", idsK)) ?? [] : [];
    const V = new Map(todasV.map((v: any) => [v.id, v])), C = new Map(cs.map((c: any) => [c.id, c])), P = new Map(ps.map((p: any) => [p.id, p])), K = new Map(ks.map((k: any) => [k.id, k]));
    const donde = (cid: string) => { const c: any = C.get(cid); const p: any = c && P.get(c.proyecto_id); return { cancion_id: cid, cancion: c?.nombre, proyecto_id: c?.proyecto_id, proyecto: p?.nombre, servicio: p?.servicio }; };
    const bytes = { r2: 0, sb: 0 };
    for (const v of todasV as any[]) bytes[v.almacen === "r2" ? "r2" : "sb"] += Number(v.bytes) || 0;
    // «Se imprime»: últimas aprobaciones vigentes, con su proyecto para poder ir a la canción.
    const apr = q(await db.from("ent_aprobaciones").select(CAMPOS_APR).is("retirada", null).order("creado", { ascending: false }).limit(20)) ?? [];
    const idsCA = [...new Set(apr.map((a: any) => a.cancion_id).filter(Boolean))];
    const ca = idsCA.length ? q(await db.from("ent_canciones").select("id,proyecto_id").in("id", idsCA)) ?? [] : [];
    const CA = new Map(ca.map((c: any) => [c.id, c.proyecto_id]));
    const EN = new Map(enl.map((e: any) => [e.id, e.nombre]));
    return {
      aprobaciones: apr.map((a: any) => ({ ...a, proyecto_id: CA.get(a.cancion_id) ?? null, enlace: EN.get(a.enlace_id) ?? null })),
      pendientes: pend.filter((c: any) => V.has(c.version_id)).map((c: any) => ({ ...c, version: (V.get(c.version_id) as any).etiqueta, ...donde((V.get(c.version_id) as any).cancion_id) })),
      versiones: ultV.map((v: any) => ({ ...v, ...donde(v.cancion_id) })),
      enlaces: enl.map((e: any) => ({ ...limpiarEnlace(e), destino: e.carpeta_id ? (K.get(e.carpeta_id) as any)?.nombre : e.cancion_id ? (C.get(e.cancion_id) as any)?.nombre : (P.get(e.proyecto_id) as any)?.nombre })),
      espacio: { ...bytes, archivos: todasV.length, gratisR2: 10 * 1024 ** 3 },
      almacen: USA_R2 ? "r2" : "sb",
    };
  },
  // Estadísticas: escuchas de una canción (por versión) o las últimas de todo; visitas de un enlace.
  async estadisticas({ b }) {
    let vers: any[] = [];
    let cq = db.from("ent_escuchas").select("id,enlace_id,version_id,inicio,actualizado,segundos,hasta,completa,pais,ciudad,dispositivo,navegador").order("inicio", { ascending: false });
    if (b.cancion_id) {
      vers = q(await db.from("ent_versiones").select("id,etiqueta,duracion").eq("cancion_id", id(b.cancion_id))) ?? [];
      if (!vers.length) return { escuchas: [], visitas: [] };
      cq = cq.in("version_id", vers.map((v) => v.id)).limit(500);
    } else if (b.enlace_id) cq = cq.eq("enlace_id", id(b.enlace_id)).limit(200);
    else cq = cq.limit(Math.min(Number(b.limite) || 30, 200));
    const esc = q(await cq) ?? [];
    // Nombres para mostrar: enlace (cliente), versión, canción y proyecto.
    const idsE = [...new Set(esc.map((x: any) => x.enlace_id))], idsV = [...new Set(esc.map((x: any) => x.version_id))];
    const es = idsE.length ? q(await db.from("ent_enlaces").select("id,nombre").in("id", idsE)) ?? [] : [];
    const vs = idsV.length ? q(await db.from("ent_versiones").select("id,etiqueta,duracion,cancion_id").in("id", idsV)) ?? [] : [];
    const idsC = [...new Set(vs.map((v: any) => v.cancion_id))];
    const cs = idsC.length ? q(await db.from("ent_canciones").select("id,nombre,proyecto_id").in("id", idsC)) ?? [] : [];
    const idsP = [...new Set(cs.map((c: any) => c.proyecto_id))];
    const ps = idsP.length ? q(await db.from("ent_proyectos").select("id,nombre").in("id", idsP)) ?? [] : [];
    const E = new Map(es.map((x: any) => [x.id, x])), V = new Map(vs.map((x: any) => [x.id, x])), C = new Map(cs.map((x: any) => [x.id, x])), P = new Map(ps.map((x: any) => [x.id, x]));
    const escuchas = esc.map((x: any) => {
      const v: any = V.get(x.version_id), c: any = v && C.get(v.cancion_id);
      return { ...x, quien: (E.get(x.enlace_id) as any)?.nombre ?? null, version: v?.etiqueta, duracion: v?.duracion, cancion_id: v?.cancion_id, cancion: c?.nombre, proyecto_id: c?.proyecto_id, proyecto: (P.get(c?.proyecto_id) as any)?.nombre };
    });
    const visitas = b.enlace_id ? q(await db.from("ent_visitas").select("creado,pais,ciudad,dispositivo,navegador").eq("enlace_id", id(b.enlace_id)).order("creado", { ascending: false }).limit(100)) ?? [] : [];
    return { escuchas, visitas };
  },
  async retirar_aprobacion({ b }) {
    q(await db.from("ent_aprobaciones").update({ retirada: new Date().toISOString() }).eq("id", id(b.id)).is("retirada", null));
    return { ok: true };
  },
  async editar_enlace({ b }) {
    const d: Record<string, unknown> = {};
    if ("activo" in b) d.activo = !!b.activo;
    if ("permite_comentar" in b) d.permite_comentar = !!b.permite_comentar;
    if ("permite_descarga" in b) d.permite_descarga = !!b.permite_descarga;
    return { fila: q(await db.from("ent_enlaces").update(d).eq("id", id(b.id)).select("id,activo,permite_comentar,permite_descarga").single()) };
  },
};

Deno.serve(async (req) => {
  const origen = req.headers.get("origin");
  const h = cabeceras(origen);
  if (req.method === "OPTIONS") return new Response(null, { status: origen && ORIGENES.includes(origen) ? 204 : 403, headers: h });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "Método no permitido" }), { status: 405, headers: h });
  if (origen && !ORIGENES.includes(origen)) return new Response(JSON.stringify({ error: "Origen no permitido" }), { status: 403, headers: h });
  try {
    const largo = Number(req.headers.get("content-length") ?? "0");
    if (largo > 200_000) throw new Fallo(413, "Petición demasiado grande");
    const b = await req.json().catch(() => { throw new Fallo(400, "JSON no válido"); });
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "0";
    const accion = String(b?.accion ?? "");
    let r: unknown;
    if (Object.hasOwn(PUBLICAS, accion)) r = await PUBLICAS[accion]({ req, b, ip });
    else if (Object.hasOwn(PRIVADAS, accion)) {
      await limite(`api:${ip}`, 300, 60);
      const uid = await dueno(req);
      r = await PRIVADAS[accion]({ req, b, ip, uid });
    } else throw new Fallo(400, "Acción desconocida");
    return new Response(JSON.stringify(r), { status: 200, headers: h });
  } catch (e) {
    const f = e instanceof Fallo ? e : new Fallo(500, "Error interno");
    if (!(e instanceof Fallo)) console.error(e);
    return new Response(JSON.stringify({ error: f.message, ...f.extra }), { status: f.estado, headers: h });
  }
});
