// osc[AV]lab Entregas · Edge Function "entregas" v0.5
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
    await limite(`clave:${ip}:${e.id}`, 8, 600);
    if (!(await verificaClave(String(clave), e.clave_hash))) {
      throw new Fallo(401, "Contraseña incorrecta", { necesitaClave: true });
    }
  }
  return e;
}

// ---------- lectura de un proyecto ----------
async function cargarProyecto(proyectoId: string, enlaceId: string | null, permiteDescarga: boolean) {
  const proyecto = q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio,bpm,notas,carpeta_id,creado").eq("id", proyectoId).maybeSingle());
  if (!proyecto) throw new Fallo(404, "Proyecto no encontrado");
  const canciones = q(await db.from("ent_canciones").select("id,nombre,bpm,orden,creado").eq("proyecto_id", proyectoId).order("orden").order("creado")) ?? [];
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
  return { proyecto, canciones, versiones, comentarios };
}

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
      bpm: "bpm" in d ? numero(d.bpm, 20, 400) ?? 120 : undefined,
      notas: "notas" in d ? texto(d.notas, 4000) : undefined,
      carpeta_id: "carpeta_id" in d ? (d.carpeta_id ? id(d.carpeta_id) : null) : undefined,
    }),
  },
  cancion: {
    tabla: "ent_canciones",
    limpiar: (d, crear) => quitarIndef({
      nombre: crear || "nombre" in d ? texto(d.nombre, 120, true) : undefined,
      bpm: "bpm" in d ? numero(d.bpm, 20, 400) : undefined,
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
    const datos = await cargarProyecto(e.proyecto_id, e.id, e.permite_descarga);
    return {
      ...datos,
      proyecto: { nombre: datos.proyecto.nombre, cliente: datos.proyecto.cliente, servicio: datos.proyecto.servicio, notas: datos.proyecto.notas },
      enlace: { nombre: e.nombre, permite_comentar: e.permite_comentar, permite_descarga: e.permite_descarga, caduca: e.caduca },
    };
  },
  async comentarios_cliente({ b, ip }) {
    await limite(`poll:${ip}`, 40, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    return { comentarios: await cargarComentarios(await idsVersionesDeProyecto(e.proyecto_id), e.id) };
  },
  async comentar_cliente({ b, ip }) {
    await limite(`com:${ip}`, 15, 60);
    const e = await enlaceValido(b.token, b.clave, ip);
    if (!e.permite_comentar) throw new Fallo(403, "Este enlace no permite comentarios");
    await limite(`com-enlace:${e.id}`, 400, 86400);
    const vid = id(b.version_id);
    if (!(await idsVersionesDeProyecto(e.proyecto_id)).includes(vid)) throw new Fallo(404, "Versión no encontrada");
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
};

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
    const carpetas = q(await db.from("ent_carpetas").select("id,nombre,orden").order("orden").order("nombre")) ?? [];
    const proyectos = q(await db.from("ent_proyectos").select("id,nombre,cliente,servicio,carpeta_id,creado").order("creado", { ascending: false })) ?? [];
    return { carpetas, proyectos };
  },
  async proyecto({ b }) {
    const pid = id(b.id);
    const datos = await cargarProyecto(pid, null, true);
    const enlaces = q(await db.from("ent_enlaces").select("id,nombre,token,caduca,permite_comentar,permite_descarga,activo,creado,clave_hash").eq("proyecto_id", pid).order("creado")) ?? [];
    for (const e of enlaces) { e.con_clave = !!e.clave_hash; delete e.clave_hash; }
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
    const tabla = { version: "ent_versiones", cancion: "ent_canciones", proyecto: "ent_proyectos", carpeta: "ent_carpetas", comentario: "ent_comentarios", enlace: "ent_enlaces" }[tipo]!;
    q(await db.from(tabla).delete().eq("id", i));
    await borrarArchivos(rutas);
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
  async crear_enlace({ b }) {
    const pid = id(b.proyecto_id);
    const dias = numero(b.dias, 0, 3650);
    const clave = b.clave ? String(b.clave) : "";
    if (clave && clave.length < 4) throw new Fallo(400, "La contraseña debe tener al menos 4 caracteres");
    const fila = q(await db.from("ent_enlaces").insert({
      proyecto_id: pid, nombre: texto(b.nombre, 120),
      token: b64u(crypto.getRandomValues(new Uint8Array(32))),
      clave_hash: clave ? await hashClave(clave) : null,
      caduca: dias ? new Date(Date.now() + dias * 86400e3).toISOString() : null,
      permite_comentar: b.permite_comentar !== false, permite_descarga: !!b.permite_descarga,
    }).select("id,nombre,token,caduca,permite_comentar,permite_descarga,activo,creado").single());
    return { enlace: { ...fila, con_clave: !!clave } };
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
