// osc[AV]lab Ferro · función "ferro-vista" v0.1
// Solo para la vista previa de los enlaces (WhatsApp, iMessage, Slack…): dado un token devuelve
// el nombre de lo compartido (carpeta, proyecto o canción). No devuelve audios, comentarios ni datos del cliente.
// La llama el Worker de Cloudflare que sirve la página del enlace. Desplegar con "Verify JWT" desactivado.
import { createClient } from "npm:@supabase/supabase-js@2.120.1";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false, autoRefreshToken: false } });
const SERV: Record<string, string> = { produ: "Producción", mix: "Mezcla", master: "Máster" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });

Deno.serve(async (req) => {
  if (req.method !== "GET") return json({ error: "Método no permitido" }, 405);
  const token = new URL(req.url).searchParams.get("t") ?? "";
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return json({ titulo: null });
  const { data: e } = await db.from("ent_enlaces").select("activo,caduca,carpeta_id,proyecto_id,cancion_id").eq("token", token).maybeSingle();
  if (!e || !e.activo || (e.caduca && new Date(e.caduca) < new Date())) return json({ titulo: null });
  if (e.carpeta_id) {
    const { data: k } = await db.from("ent_carpetas").select("nombre").eq("id", e.carpeta_id).maybeSingle();
    const { count } = await db.from("ent_proyectos").select("id", { count: "exact", head: true }).eq("carpeta_id", e.carpeta_id);
    return json({ titulo: k?.nombre ?? null, detalle: `${count ?? 0} ${count === 1 ? "proyecto" : "proyectos"}`, alcance: "carpeta" });
  }
  const { data: p } = await db.from("ent_proyectos").select("nombre,cliente,servicio").eq("id", e.proyecto_id).maybeSingle();
  if (!p) return json({ titulo: null });
  const serv = SERV[p.servicio] ?? "";
  if (e.cancion_id) {
    const { data: c } = await db.from("ent_canciones").select("nombre").eq("id", e.cancion_id).maybeSingle();
    return json({ titulo: c?.nombre ?? p.nombre, detalle: [serv, p.nombre, p.cliente].filter(Boolean).join(" · "), alcance: "cancion" });
  }
  return json({ titulo: p.nombre, detalle: [serv, p.cliente].filter(Boolean).join(" · "), alcance: "proyecto" });
});
