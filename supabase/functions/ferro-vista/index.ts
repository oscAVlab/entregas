// osc[AV]lab Ferro · función "ferro-vista" v0.2
// Solo para la vista previa de los enlaces (WhatsApp, iMessage, Slack…): dado un token devuelve
// el nombre de lo compartido (carpeta, proyecto o canción) y si tiene portada. No devuelve audios,
// comentarios ni datos del cliente. Con &img=1 redirige a la portada (URL firmada de 10 min).
// La llama el Worker de Cloudflare que sirve la página del enlace. Desplegar con "Verify JWT" desactivado.
import { createClient } from "npm:@supabase/supabase-js@2.120.1";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const SERV: Record<string, string> = { produ: "Producción", mix: "Mezcla", master: "Máster" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });

// Nombre, detalle y portada (la de la canción, si no la del proyecto, si no la de la carpeta).
async function vista(token: string) {
  const { data: e } = await db.from("ent_enlaces").select("activo,caduca,carpeta_id,proyecto_id,cancion_id").eq("token", token).maybeSingle();
  if (!e || !e.activo || (e.caduca && new Date(e.caduca) < new Date())) return null;
  if (e.carpeta_id) {
    const { data: k } = await db.from("ent_carpetas").select("nombre,portada").eq("id", e.carpeta_id).maybeSingle();
    const { count } = await db.from("ent_proyectos").select("id", { count: "exact", head: true }).eq("carpeta_id", e.carpeta_id);
    return { titulo: k?.nombre ?? null, detalle: `${count ?? 0} ${count === 1 ? "proyecto" : "proyectos"}`, alcance: "carpeta", portada: k?.portada ?? null };
  }
  const { data: p } = await db.from("ent_proyectos").select("nombre,cliente,servicio,portada,carpeta_id").eq("id", e.proyecto_id).maybeSingle();
  if (!p) return null;
  const serv = SERV[p.servicio] ?? "";
  let portada = p.portada;
  let r;
  if (e.cancion_id) {
    const { data: c } = await db.from("ent_canciones").select("nombre,portada").eq("id", e.cancion_id).maybeSingle();
    portada = c?.portada || portada;
    r = { titulo: c?.nombre ?? p.nombre, detalle: [serv, p.nombre, p.cliente].filter(Boolean).join(" · "), alcance: "cancion" };
  } else r = { titulo: p.nombre, detalle: [serv, p.cliente].filter(Boolean).join(" · "), alcance: "proyecto" };
  if (!portada && p.carpeta_id) portada = (await db.from("ent_carpetas").select("portada").eq("id", p.carpeta_id).maybeSingle()).data?.portada ?? null;
  return { ...r, portada };
}

Deno.serve(async (req) => {
  if (req.method !== "GET") return json({ error: "Método no permitido" }, 405);
  const u = new URL(req.url);
  const token = u.searchParams.get("t") ?? "";
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return json({ titulo: null });
  const v = await vista(token);
  if (u.searchParams.get("img") === "1") {
    if (!v?.portada) return new Response(null, { status: 404 });
    const { data } = await db.storage.from("entregas").createSignedUrl(v.portada, 600);
    return data?.signedUrl ? Response.redirect(data.signedUrl, 302) : new Response(null, { status: 404 });
  }
  if (!v) return json({ titulo: null });
  const { portada, ...resto } = v;
  // «imagen» es solo una marca corta para que WhatsApp pida la portada nueva si cambia.
  return json({ ...resto, imagen: portada ? portada.slice(-12, -4) : null });
});
