// osc[AV]lab Ferro · Worker de Cloudflare "ferro" v0.3 (portadas + país/ciudad)
// Sirve los enlaces de cliente con su propia vista previa (título = canción, proyecto o carpeta)
// y redirige al instante a la web de Ferro. WhatsApp y compañía no ejecutan JavaScript ni leen
// lo que va detrás de «#», por eso hace falta esta página intermedia.
// Sin claves: solo consulta la función pública "ferro-vista", que devuelve el nombre y nada más.

const WEB = "https://oscavlab.github.io/entregas/";
const VISTA = "https://ywhbfohkfxsrqrgirtlp.supabase.co/functions/v1/ferro-vista";
const ORIGENES = ["https://oscavlab.github.io", "http://localhost:8080"];
const IMAGEN = "https://oscavlab.github.io/entregas/img/og.png";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export default {
  async fetch(req) {
    const url = new URL(req.url);
    // País y ciudad aproximados de quien escucha (los pone Cloudflare). Solo eso: ni IP ni nada más.
    if (url.pathname === "/geo") {
      const origen = req.headers.get("origin") || "";
      const h = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
      if (ORIGENES.includes(origen)) { h["access-control-allow-origin"] = origen; h["vary"] = "Origin"; }
      return new Response(JSON.stringify({ pais: req.cf?.country || null, ciudad: req.cf?.city || null }), { headers: h });
    }
    // Portada del enlace (la pide WhatsApp al leer og:image)
    const mi = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{30,60})\/portada\.jpg$/);
    if (mi) {
      const r = await fetch(`${VISTA}?t=${mi[1]}&img=1`);
      if (!r.ok) return Response.redirect(IMAGEN, 302);
      return new Response(r.body, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
    }
    const m = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{30,60})\/?$/);
    if (!m) return Response.redirect(WEB, 302);
    const token = m[1];
    const destino = `${WEB}#/c/${token}`;

    let info = {};
    try {
      const r = await fetch(`${VISTA}?t=${token}`, { cf: { cacheTtl: 300 } });
      if (r.ok) info = await r.json();
    } catch { /* sin vista previa: se usa el título genérico */ }

    const titulo = info.titulo || "Escucha privada";
    const detalle = [info.detalle, "osc[AV]lab Ferro"].filter(Boolean).join(" · ");
    const html = `<!doctype html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${esc(titulo)} · Ferro</title>
<meta name="description" content="${esc(detalle)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="osc[AV]lab Ferro">
<meta property="og:title" content="${esc(titulo)}">
<meta property="og:description" content="${esc(detalle)}">
${info.imagen
  ? `<meta property="og:image" content="${url.origin}/c/${token}/portada.jpg?v=${esc(info.imagen)}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1000">
<meta property="og:image:height" content="1000">
<meta name="twitter:card" content="summary">`
  : `<meta property="og:image" content="${IMAGEN}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">`}
<meta http-equiv="refresh" content="0;url=${esc(destino)}">
<link rel="icon" href="https://oscavlab.github.io/entregas/img/icono-32.png">
<style>body{margin:0;background:#0D0D0C;color:#F4F1EA;font:15px -apple-system,Helvetica,Arial,sans-serif;display:grid;place-items:center;height:100vh}a{color:#A8E6DF}</style>
</head><body><p>Abriendo <a href="${esc(destino)}">${esc(titulo)}</a>…</p>
<script>location.replace(${JSON.stringify(destino)})</script>
</body></html>`;
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://oscavlab.github.io; base-uri 'none'; form-action 'none'",
      },
    });
  },
};
