// osc[AV]lab Entregas v0.1 — panel de entregas y escucha con clientes.
// Todo el texto que viene del servidor se pinta con textContent (nunca innerHTML) para evitar XSS.
(function () {
  "use strict";
  const CFG = window.ENTREGAS;
  const $ = (s, r = document) => r.querySelector(s);
  const SERVICIOS = { produ: "Producción", mix: "Mezcla", master: "Máster" };
  const REFERENCIA = { produ: "Maqueta", mix: "Rough mix", master: "Mix" }; // nombre típico de la referencia según el servicio
  const TIPOS = { version: "Versión", referencia: "Referencia" };

  // ---------- estado ----------
  const S = {
    modo: null,            // "dueno" | "cliente"
    ses: leerSesion(),
    token: null, claveCliente: null,
    arbol: { carpetas: [], proyectos: [] },
    proyectoId: null,
    datos: null,           // {proyecto, canciones, versiones, comentarios, enlaces?, enlace?}
    activa: null,          // id de la canción activa
    sel: {},               // cancionId → versionId
    todas: false,
    igualar: localStorage.getItem("ent.igualar") === "1",
    prev: {},              // cancionId → versión anterior (para A/B)
    tComentario: 0,
    abiertas: new Set(JSON.parse(localStorage.getItem("ent.carpetas") || "[]")),
  };

  // ---------- utilidades DOM ----------
  function h(tag, attrs, ...hijos) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k === "style") el.style.cssText = v; // CSSOM: permitido por la CSP (setAttribute no)
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of hijos.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }
  function fmtT(s, dec = true) {
    s = Math.max(0, s || 0);
    const m = Math.floor(s / 60), r = s - m * 60;
    return dec ? `${m}:${r.toFixed(1).padStart(4, "0")}` : `${m}:${String(Math.floor(r)).padStart(2, "0")}`;
  }
  function fmtBytes(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.round((b || 0) / 1024) + " KB"; }
  function fmtFecha(f) { return new Date(f).toLocaleString("es-ES", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  function estado(txt, error = false) {
    const e = $("#estado");
    e.textContent = txt || "";
    e.classList.toggle("error", !!error);
    clearTimeout(estado._t);
    if (txt && !error) estado._t = setTimeout(() => (e.textContent = ""), 4000);
  }
  function mostrarVista(id) {
    document.querySelectorAll(".vista").forEach((v) => (v.hidden = v.id !== id));
    $("#transporte").hidden = id !== "vista-panel";
    document.body.classList.remove("cargando");
  }

  // ---------- sesión ----------
  function leerSesion() { try { return JSON.parse(sessionStorage.getItem("ent.ses")); } catch { return null; } }
  function guardarSesion(s) { S.ses = s; s ? sessionStorage.setItem("ent.ses", JSON.stringify(s)) : sessionStorage.removeItem("ent.ses"); }

  async function llamar(accion, datos, auth) {
    const headers = { "content-type": "application/json" };
    if (auth && S.ses) headers.authorization = "Bearer " + S.ses.acceso;
    const r = await fetch(CFG.funcion, { method: "POST", headers, body: JSON.stringify({ accion, ...datos }), credentials: "omit", referrerPolicy: "no-referrer" });
    let j = {};
    try { j = await r.json(); } catch { /* vacío */ }
    if (!r.ok) { const e = new Error(j.error || `Error ${r.status}`); e.estado = r.status; e.datos = j; throw e; }
    return j;
  }

  async function api(accion, datos = {}) {
    if (S.modo === "cliente") return llamar(accion, { token: S.token, clave: S.claveCliente, ...datos }, false);
    if (!S.ses) throw Object.assign(new Error("Sesión requerida"), { estado: 401 });
    if (S.ses.caduca && S.ses.caduca * 1000 - 60000 < Date.now()) await refrescar();
    try { return await llamar(accion, datos, true); }
    catch (e) {
      if (e.estado === 401) { await refrescar(); return llamar(accion, datos, true); }
      throw e;
    }
  }
  async function refrescar() {
    try { guardarSesion(await llamar("refrescar", { refresh: S.ses?.refresh })); }
    catch (e) { guardarSesion(null); mostrarLogin(); throw e; }
  }

  // ---------- router ----------
  let accesoRecuperacion = null;
  async function ruta() {
    // Vuelta desde el email de recuperación: #access_token=…&type=recovery (o #error=…)
    if (/(^#|&)type=recovery(&|$)/.test(location.hash) || /(^#|&)error_code=/.test(location.hash)) {
      const p = new URLSearchParams(location.hash.slice(1));
      history.replaceState(null, "", location.pathname); // quita el token de la barra de direcciones
      if (p.get("access_token")) {
        accesoRecuperacion = p.get("access_token");
        mostrarVista("vista-nueva");
        $("#form-nueva [name=clave]").focus();
        return;
      }
      mostrarLogin();
      $("#login-error").textContent = "El enlace del email no es válido o caducó. Pide otro.";
      return;
    }
    const hsh = location.hash;
    const mC = hsh.match(/^#\/c\/([A-Za-z0-9_-]{30,60})$/);
    pararTodo();
    if (mC) return abrirCompartido(mC[1]);
    S.modo = "dueno";
    document.body.classList.add("es-dueno");
    document.body.classList.remove("es-cliente");
    if (!S.ses) return mostrarLogin();
    $("#btn-salir").hidden = false;
    mostrarVista("vista-panel");
    await cargarArbol();
    const mP = hsh.match(/^#\/p\/([0-9a-f-]{36})$/i);
    if (mP) await abrirProyecto(mP[1]);
    else { S.proyectoId = null; S.datos = null; pintarProyecto(); }
  }

  function mostrarLogin() {
    $("#btn-salir").hidden = true;
    mostrarVista("vista-login");
    $("#form-login [name=email]").focus();
  }

  $("#form-login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    $("#login-error").textContent = "";
    try {
      guardarSesion(await llamar("login", { email: f.get("email"), clave: f.get("clave") }));
      ev.target.reset();
      ruta();
    } catch (e) { $("#login-error").textContent = e.message; }
  });
  $("#btn-olvido").addEventListener("click", async () => {
    const email = $("#form-login [name=email]").value.trim();
    if (!email) { $("#login-error").textContent = "Escribe tu email arriba y vuelve a pulsar."; return; }
    try {
      await llamar("recuperar", { email });
      $("#login-error").textContent = "Si el email es correcto, te llegará un enlace para poner una contraseña nueva.";
    } catch (e) { $("#login-error").textContent = e.message; }
  });
  $("#form-nueva").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    if (f.get("clave") !== f.get("clave2")) { $("#nueva-error").textContent = "No coinciden."; return; }
    try {
      await llamar("nueva_clave", { acceso: accesoRecuperacion, clave: f.get("clave") });
      accesoRecuperacion = null;
      ev.target.reset();
      mostrarLogin();
      $("#login-error").textContent = "Contraseña cambiada. Ya puedes entrar.";
    } catch (e) { $("#nueva-error").textContent = e.message; }
  });
  $("#btn-salir").addEventListener("click", () => { guardarSesion(null); location.hash = "#/"; ruta(); });

  // ---------- biblioteca (dueño) ----------
  async function cargarArbol() {
    try { S.arbol = await api("arbol"); pintarArbol(); }
    catch (e) { estado(e.message, true); }
  }

  function pintarArbol() {
    const nav = $("#arbol");
    nav.replaceChildren();
    const item = (p) => h("a", { class: "proy" + (p.id === S.proyectoId ? " activo" : ""), href: `#/p/${p.id}` },
      h("span", { class: "nombre" }, p.nombre),
      h("span", { class: "cliente" }, [SERVICIOS[p.servicio], p.cliente].filter(Boolean).join(" · ")));
    for (const c of S.arbol.carpetas) {
      const abierta = S.abiertas.has(c.id);
      const dentro = S.arbol.proyectos.filter((p) => p.carpeta_id === c.id);
      nav.append(h("div", { class: "carpeta" + (abierta ? " abierta" : "") },
        h("div", { class: "carpeta-cab" },
          h("button", { class: "plegar", onclick: () => { abierta ? S.abiertas.delete(c.id) : S.abiertas.add(c.id); localStorage.setItem("ent.carpetas", JSON.stringify([...S.abiertas])); pintarArbol(); } },
            h("span", { class: "flecha" }), c.nombre, h("span", { class: "cuenta" }, dentro.length)),
          h("button", { class: "tecla mini fantasma", title: "Renombrar o borrar carpeta", onclick: () => editarCarpeta(c) }, "editar")),
        abierta ? h("div", { class: "carpeta-cuerpo" }, dentro.length ? dentro.map(item) : h("span", { class: "vacio-mini" }, "Vacía")) : null));
    }
    const sueltos = S.arbol.proyectos.filter((p) => !p.carpeta_id);
    if (sueltos.length) nav.append(h("div", { class: "sueltos" }, h("div", { class: "rotulo" }, "Sin carpeta"), sueltos.map(item)));
    if (!S.arbol.proyectos.length && !S.arbol.carpetas.length) nav.append(h("p", { class: "vacio-mini" }, "Todavía no hay nada. Crea un proyecto."));
  }

  $("#btn-nueva-carpeta").addEventListener("click", async () => {
    const v = await pedir("Nueva carpeta", [{ n: "nombre", e: "Nombre", req: true }]);
    if (!v) return;
    const { fila } = await api("crear", { tipo: "carpeta", datos: v });
    S.abiertas.add(fila.id); await cargarArbol();
  });

  async function editarCarpeta(c) {
    const v = await pedir("Carpeta", [{ n: "nombre", e: "Nombre", v: c.nombre, req: true }, { n: "borrar", e: "Borrar la carpeta (los proyectos pasan a «Sin carpeta»)", t: "checkbox" }]);
    if (!v) return;
    if (v.borrar) await api("borrar", { tipo: "carpeta", id: c.id });
    else await api("editar", { tipo: "carpeta", id: c.id, datos: { nombre: v.nombre } });
    await cargarArbol();
  }

  function camposProyecto(p = {}) {
    return [
      { n: "nombre", e: "Nombre del proyecto", v: p.nombre, req: true },
      { n: "cliente", e: "Cliente / artista", v: p.cliente },
      { n: "servicio", e: "Servicio", t: "select", v: p.servicio || "mix", op: Object.entries(SERVICIOS) },
      { n: "carpeta_id", e: "Carpeta", t: "select", v: p.carpeta_id || "", op: [["", "Sin carpeta"], ...S.arbol.carpetas.map((c) => [c.id, c.nombre])] },
      { n: "bpm", e: "BPM (para exportar a Live)", t: "number", v: p.bpm ?? 120, min: 20, max: 400, step: "0.01" },
      { n: "notas", e: "Notas para el cliente", t: "textarea", v: p.notas },
    ];
  }
  $("#btn-nuevo-proyecto").addEventListener("click", async () => {
    const v = await pedir("Nuevo proyecto", camposProyecto());
    if (!v) return;
    const { fila } = await api("crear", { tipo: "proyecto", datos: v });
    await cargarArbol();
    location.hash = `#/p/${fila.id}`;
  });
  $("#btn-editar-proyecto").addEventListener("click", async () => {
    const p = S.datos.proyecto;
    const v = await pedir("Editar proyecto", [...camposProyecto(p), { n: "borrar", e: "Borrar el proyecto con todas sus canciones y audios", t: "checkbox" }]);
    if (!v) return;
    if (v.borrar) {
      const ok = await pedir("¿Borrar de verdad?", [{ n: "conf", e: `Escribe el nombre «${p.nombre}» para confirmar`, req: true }]);
      if (!ok || ok.conf !== p.nombre) return estado("No se borró: el nombre no coincide", true);
      await api("borrar", { tipo: "proyecto", id: p.id });
      location.hash = "#/";
      return;
    }
    delete v.borrar;
    await api("editar", { tipo: "proyecto", id: p.id, datos: v });
    await cargarArbol(); await abrirProyecto(p.id);
  });

  // ---------- cargar proyecto ----------
  async function abrirProyecto(id) {
    S.proyectoId = id;
    pintarArbol();
    try {
      estado("Cargando…");
      S.datos = await api("proyecto", { id });
      estado("");
      prepararDatos();
      pintarProyecto();
    } catch (e) { estado(e.message, true); }
  }

  async function abrirCompartido(token, clave) {
    S.modo = "cliente";
    S.token = token;
    S.claveCliente = clave ?? sessionStorage.getItem("ent.clave." + token);
    document.body.classList.add("es-cliente");
    document.body.classList.remove("es-dueno");
    $("#btn-salir").hidden = true;
    try {
      S.datos = await api("compartido");
      if (S.claveCliente) sessionStorage.setItem("ent.clave." + token, S.claveCliente);
      mostrarVista("vista-panel");
      prepararDatos();
      pintarProyecto();
    } catch (e) {
      if (e.datos?.necesitaClave) {
        mostrarVista("vista-clave");
        $("#clave-error").textContent = S.claveCliente ? e.message : "";
        sessionStorage.removeItem("ent.clave." + token);
        $("#form-clave [name=clave]").focus();
      } else {
        $("#error-titulo").textContent = e.estado === 410 ? "Enlace caducado" : "Enlace no disponible";
        $("#error-texto").textContent = e.estado === 429 ? e.message : "Pide un enlace nuevo a quien te lo envió.";
        mostrarVista("vista-error");
      }
    }
  }
  $("#form-clave").addEventListener("submit", (ev) => {
    ev.preventDefault();
    abrirCompartido(S.token, new FormData(ev.target).get("clave"));
  });

  function prepararDatos() {
    const d = S.datos;
    d.versionesDe = (cid) => d.versiones.filter((v) => v.cancion_id === cid);
    for (const c of d.canciones) {
      const vs = d.versionesDe(c.id);
      if (!vs.find((v) => v.id === S.sel[c.id])) S.sel[c.id] = vs.length ? vs[vs.length - 1].id : null;
    }
    if (!d.canciones.find((c) => c.id === S.activa)) S.activa = d.canciones[0]?.id ?? null;
  }

  // ---------- pintar proyecto ----------
  function pintarProyecto() {
    const d = S.datos;
    $("#sin-proyecto").hidden = !!d;
    $("#proyecto").hidden = !d;
    $("#panel-comentarios").hidden = !d;
    if (!d) { $("#ruta").textContent = ""; return; }
    const p = d.proyecto;
    $("#ruta").textContent = p.nombre;
    document.title = `${p.nombre} · Entregas`;
    $("#p-nombre").textContent = p.nombre;
    document.body.dataset.servicio = p.servicio || "mix";
    const meta = [SERVICIOS[p.servicio], p.cliente, `${d.canciones.length} ${d.canciones.length === 1 ? "canción" : "canciones"}`];
    if (S.modo === "cliente" && d.enlace?.caduca) meta.push("disponible hasta " + new Date(d.enlace.caduca).toLocaleDateString("es-ES"));
    $("#p-meta").textContent = meta.filter(Boolean).join(" · ");
    $("#p-notas").hidden = !p.notas;
    $("#p-notas").textContent = p.notas || "";
    $("#p-acciones").hidden = S.modo !== "dueno";

    const cont = $("#canciones");
    cont.replaceChildren(...d.canciones.map(pintarCancion));
    if (!d.canciones.length) cont.append(h("div", { class: "vacio" }, S.modo === "dueno" ? "Añade una canción y arrastra sus audios encima." : "Aún no hay canciones."));
    requestAnimationFrame(() => d.canciones.forEach(dibujarCancion));
    pintarComentarios();
    actualizarTransporte();
  }

  function pintarCancion(c) {
    const d = S.datos;
    const vs = d.versionesDe(c.id);
    const v = vs.find((x) => x.id === S.sel[c.id]);
    const esDueno = S.modo === "dueno";

    const selector = h("div", { class: "selector", role: "tablist" },
      vs.map((x, i) => h("button", {
        class: `tecla version tipo-${x.tipo}` + (x.id === S.sel[c.id] ? " sel" : ""), role: "tab",
        title: `${TIPOS[x.tipo]} · ${x.archivo}` + (x.lufs != null ? ` · ${x.lufs.toFixed(1)} LUFS` : "") + (i < 9 ? ` (tecla ${i + 1})` : ""),
        onclick: () => elegirVersion(c.id, x.id),
      }, h("span", { class: "led" }), x.etiqueta)));

    const onda = h("div", { class: "onda", dataset: { cancion: c.id } },
      h("canvas", { class: "base" }),
      h("div", { class: "progreso" }, h("canvas", { class: "lleno" })),
      h("div", { class: "cabezal" }),
      h("div", { class: "marcas" }));
    onda.addEventListener("click", (ev) => {
      if (ev.target.closest(".marca-com")) return;
      const r = onda.getBoundingClientRect();
      const ver = versionSel(c.id);
      if (!ver) return;
      const t = ((ev.clientX - r.left) / r.width) * (ver.duracion || audioDe(ver).duration || 0);
      activar(c.id);
      saltar(t);
    });

    const info = v ? h("div", { class: "info" },
      v.tipo === "referencia" ? h("span", { class: "fase-txt" }, "Referencia") : null,
      h("span", null, v.archivo),
      v.bytes ? h("span", null, fmtBytes(v.bytes)) : null,
      v.duracion ? h("span", null, fmtT(v.duracion, false)) : null,
      v.lufs != null ? h("span", { class: "lufs", title: "Sonoridad integrada y pico de muestra" }, `${v.lufs.toFixed(1)} LUFS · pico ${v.pico_db?.toFixed(1) ?? "?"} dBFS`) : null,
      gananciaDe(v) < 0.999 && S.igualar ? h("span", { class: "lufs on" }, `igualado ${(20 * Math.log10(gananciaDe(v))).toFixed(1)} dB`) : null,
      h("span", null, fmtFecha(v.creado)),
      v.notas ? h("span", { class: "notas-v" }, v.notas) : null,
      h("span", { class: "hueco" }),
      v.descarga ? h("a", { class: "tecla mini", href: v.descarga, rel: "noopener" }, "Descargar") : null,
      esDueno ? h("button", { class: "tecla mini", onclick: () => editarVersion(v) }, "Editar versión") : null,
      esDueno ? h("button", { class: "tecla mini", title: "MIDI con marcadores y un clip dummy por versión, para arrastrar a Live", onclick: () => exportarMidi(c) }, "MIDI → Live") : null,
      esDueno ? h("button", { class: "tecla mini", onclick: () => exportarCsv(c) }, "CSV") : null,
    ) : h("div", { class: "info vacia" }, esDueno ? "Arrastra aquí un audio (WAV, AIFF, FLAC, MP3) o usa «+ versión»." : "Sin versiones todavía.");

    const el = h("section", { class: "cancion" + (c.id === S.activa ? " activa" : ""), dataset: { id: c.id } },
      h("div", { class: "cancion-cab" },
        h("button", { class: "tecla redonda chica", title: "Reproducir esta canción", onclick: () => { activar(c.id); alternar(); } }, h("span", { class: "icono-play" })),
        h("h3", null, c.nombre),
        selector,
        h("span", { class: "hueco" }),
        esDueno ? h("label", { class: "tecla mini subir" }, "+ versión",
          h("input", { type: "file", accept: "audio/*,.wav,.aif,.aiff,.flac,.mp3,.m4a,.aac,.ogg", hidden: true, onchange: (ev) => { const f = ev.target.files[0]; ev.target.value = ""; if (f) subirVersion(c, f); } })) : null,
        esDueno ? h("button", { class: "tecla mini fantasma", onclick: () => editarCancion(c) }, "editar") : null),
      onda, info);

    if (esDueno) {
      el.addEventListener("dragover", (ev) => { ev.preventDefault(); el.classList.add("soltar"); });
      el.addEventListener("dragleave", () => el.classList.remove("soltar"));
      el.addEventListener("drop", (ev) => {
        ev.preventDefault(); el.classList.remove("soltar");
        const f = ev.dataTransfer.files[0];
        if (f) subirVersion(c, f);
      });
    }
    el.addEventListener("click", (ev) => { if (!ev.target.closest("button,a,label,input")) activar(c.id); });
    return el;
  }

  function versionSel(cid) { return S.datos?.versiones.find((v) => v.id === S.sel[cid]) || null; }
  function cancionEl(cid) { return document.querySelector(`.cancion[data-id="${cid}"]`); }

  // ---------- forma de onda ----------
  const COL = { base: "rgba(244,241,234,0.38)", lleno: "#00B3A4", plano: "rgba(244,241,234,0.2)" };
  function dibujarOnda(cv, picos, color, ancho, alto) {
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(ancho * dpr); cv.height = Math.round(alto * dpr);
    cv.style.width = ancho + "px"; cv.style.height = alto + "px";
    const g = cv.getContext("2d");
    g.clearRect(0, 0, cv.width, cv.height);
    const mid = cv.height / 2;
    if (!picos || !picos.length) {
      g.fillStyle = COL.plano; g.fillRect(0, mid - dpr / 2, cv.width, dpr); return;
    }
    const n = picos.length / 2;
    const col = Math.max(1, Math.floor(2 * dpr)); // barras de 2 px con 1 px de aire: aspecto de medidor
    const paso = col + Math.max(1, Math.floor(dpr));
    g.fillStyle = color;
    for (let x = 0; x < cv.width; x += paso) {
      const i0 = Math.floor((x / cv.width) * n), i1 = Math.max(i0 + 1, Math.floor(((x + paso) / cv.width) * n));
      let mn = 0, mx = 0;
      for (let i = i0; i < i1 && i < n; i++) { mn = Math.min(mn, picos[2 * i]); mx = Math.max(mx, picos[2 * i + 1]); }
      const y0 = mid - (mx / 127) * mid * 0.95, y1 = mid - (mn / 127) * mid * 0.95;
      g.fillRect(x, y0, col, Math.max(dpr, y1 - y0));
    }
  }

  function dibujarCancion(c) {
    const el = cancionEl(c.id);
    if (!el) return;
    const onda = el.querySelector(".onda");
    const v = versionSel(c.id);
    const w = onda.clientWidth, alto = onda.clientHeight;
    dibujarOnda(onda.querySelector(".base"), v?.picos, COL.base, w, alto);
    dibujarOnda(onda.querySelector(".lleno"), v?.picos, COL.lleno, w, alto);
    pintarMarcas(c.id);
    actualizarCabezal(c.id);
  }

  function pintarMarcas(cid) {
    const el = cancionEl(cid);
    if (!el) return;
    const v = versionSel(cid);
    const cont = el.querySelector(".marcas");
    cont.replaceChildren();
    if (!v) return;
    const dur = v.duracion || audioDe(v).duration || 0;
    if (!dur) return;
    for (const c of S.datos.comentarios.filter((x) => x.version_id === v.id)) {
      cont.append(h("button", {
        class: "marca-com" + (c.es_dueno ? " dueno" : "") + (c.resuelto ? " resuelto" : "") + (c.privado ? " privado" : ""),
        style: `left:${Math.min(100, (c.t / dur) * 100)}%`,
        title: `${fmtT(c.t, false)} · ${c.autor}: ${c.texto}`,
        onclick: () => { activar(cid); saltar(c.t); resaltar(c.id); },
      }));
    }
  }

  // ---------- reproductor ----------
  const audios = new Map(); // versionId → HTMLAudioElement
  let sonando = null;       // versionId que suena
  let raf = 0;

  function audioDe(v) {
    let a = audios.get(v.id);
    if (!a) {
      a = new Audio();
      a.preload = "metadata";
      a.crossOrigin = "anonymous"; // necesario para pasar por Web Audio (ganancia de igualado)
      a.src = v.url || "";
      a.addEventListener("loadedmetadata", () => { if (!v.duracion) { v.duracion = a.duration; pintarMarcas(v.cancion_id); } });
      a.addEventListener("ended", () => { if (sonando === v.id) { sonando = null; actualizarTransporte(); } });
      a.addEventListener("error", () => { if (a.src && sonando === v.id) { estado("El enlace de audio caducó, recargando…", true); recargar(); } });
      audios.set(v.id, a);
      try {
        ctxAudio ||= new (window.AudioContext || window.webkitAudioContext)();
        const g = ctxAudio.createGain();
        ctxAudio.createMediaElementSource(a).connect(g).connect(ctxAudio.destination);
        ganancias.set(v.id, g);
        g.gain.value = S.igualar ? gananciaDe(v) : 1;
      } catch { /* sin Web Audio: suena sin igualar */ }
    }
    return a;
  }

  // ---------- igualar nivel ----------
  // Baja las versiones más fuertes hasta la más suave de la canción (nunca sube: sin riesgo de clip).
  let ctxAudio = null;
  const ganancias = new Map(); // versionId → GainNode
  function gananciaDe(v) {
    if (v?.lufs == null) return 1;
    const otras = S.datos.versionesDe(v.cancion_id).filter((x) => x.lufs != null);
    const ref = Math.min(...otras.map((x) => x.lufs));
    return Math.min(1, Math.pow(10, (ref - v.lufs) / 20));
  }
  function aplicarNiveles() {
    for (const [id, g] of ganancias) {
      const v = S.datos?.versiones.find((x) => x.id === id);
      if (v) g.gain.setTargetAtTime(S.igualar ? gananciaDe(v) : 1, ctxAudio.currentTime, 0.015);
    }
  }
  function alternarIgualar() {
    S.igualar = !S.igualar;
    localStorage.setItem("ent.igualar", S.igualar ? "1" : "0");
    aplicarNiveles();
    if (S.activa) { const c = S.datos.canciones.find((x) => x.id === S.activa); const el = cancionEl(c.id); el.replaceWith(pintarCancion(c)); requestAnimationFrame(() => dibujarCancion(c)); }
    estado(S.igualar ? "Nivel igualado entre versiones" : "Nivel original");
    actualizarTransporte();
  }
  function alternarAB() {
    const cid = S.activa, p = S.prev[cid];
    if (cid && p && S.datos.versiones.some((x) => x.id === p)) elegirVersion(cid, p);
  }

  function activar(cid) {
    if (S.activa === cid) return;
    const antes = S.activa;
    if (sonando) { audioActual()?.pause(); sonando = null; }
    S.activa = cid;
    document.querySelectorAll(".cancion").forEach((e) => e.classList.toggle("activa", e.dataset.id === cid));
    if (antes) actualizarCabezal(antes);
    // precarga de todas las versiones de la canción activa para A/B instantáneo
    S.datos.versionesDe(cid).forEach((v) => { audioDe(v).preload = "auto"; });
    pintarComentarios();
    actualizarTransporte();
  }

  function audioActual() { const v = versionSel(S.activa); return v ? audioDe(v) : null; }

  function elegirVersion(cid, vid) {
    if (S.sel[cid] === vid) return;
    const viejo = versionSel(cid);
    const t = viejo ? audioDe(viejo).currentTime : 0;
    const seguia = sonando && sonando === viejo?.id;
    if (viejo) audioDe(viejo).pause();
    if (viejo) S.prev[cid] = viejo.id;
    S.sel[cid] = vid;
    activar(cid);
    const nuevo = versionSel(cid);
    const a = audioDe(nuevo);
    const fijar = () => { try { a.currentTime = Math.min(t, (a.duration || nuevo.duracion || t) - 0.05); } catch { /* aún sin datos */ } };
    if (a.readyState >= 1) fijar(); else a.addEventListener("loadedmetadata", fijar, { once: true });
    if (seguia) { sonando = nuevo.id; a.play().catch(() => {}); bucle(); } else sonando = null;
    const el = cancionEl(cid);
    el.querySelectorAll(".version").forEach((b, i) => b.classList.toggle("sel", S.datos.versionesDe(cid)[i]?.id === vid));
    const c = S.datos.canciones.find((x) => x.id === cid);
    el.replaceWith(pintarCancion(c));
    requestAnimationFrame(() => dibujarCancion(c));
    pintarComentarios();
    actualizarTransporte();
  }

  function alternar() {
    const v = versionSel(S.activa);
    if (!v) return;
    const a = audioDe(v);
    if (sonando === v.id) { a.pause(); sonando = null; }
    else {
      for (const [id, x] of audios) if (id !== v.id) x.pause();
      sonando = v.id;
      ctxAudio?.resume();
      a.play().catch((e) => { sonando = null; estado("No se pudo reproducir: " + e.message, true); actualizarTransporte(); });
      bucle();
    }
    actualizarTransporte();
  }

  function saltar(t) {
    const v = versionSel(S.activa);
    if (!v) return;
    const a = audioDe(v);
    const fijar = () => { a.currentTime = Math.max(0, Math.min(t, (a.duration || v.duracion || t))); actualizarCabezal(S.activa); actualizarTransporte(); };
    if (a.readyState >= 1) fijar(); else { a.preload = "auto"; a.addEventListener("loadedmetadata", fijar, { once: true }); a.load(); }
  }

  function pararTodo() { for (const a of audios.values()) a.pause(); audios.clear(); ganancias.clear(); sonando = null; cancelAnimationFrame(raf); }

  function bucle() {
    cancelAnimationFrame(raf);
    const paso = () => {
      if (S.activa) actualizarCabezal(S.activa);
      actualizarReloj();
      if (sonando) raf = requestAnimationFrame(paso);
    };
    raf = requestAnimationFrame(paso);
  }

  function actualizarCabezal(cid) {
    const el = cancionEl(cid);
    const v = versionSel(cid);
    if (!el || !v) return;
    const a = audios.get(v.id);
    const dur = v.duracion || a?.duration || 0;
    const p = dur && a ? Math.min(1, a.currentTime / dur) : 0;
    el.querySelector(".progreso").style.width = p * 100 + "%";
    const cab = el.querySelector(".cabezal");
    cab.style.left = p * 100 + "%";
    cab.hidden = cid !== S.activa;
  }

  function actualizarReloj() {
    const v = versionSel(S.activa);
    const a = v ? audios.get(v.id) : null;
    $("#t-tiempo").textContent = fmtT(a?.currentTime || 0);
    $("#t-total").textContent = "/ " + fmtT(v?.duracion || a?.duration || 0);
  }

  function actualizarTransporte() {
    const c = S.datos?.canciones.find((x) => x.id === S.activa);
    const v = c ? versionSel(c.id) : null;
    $("#t-cancion").textContent = c ? c.nombre : "—";
    $("#t-version").textContent = v ? v.etiqueta + (v.tipo === "referencia" ? " · referencia" : "") : "";
    $("#t-igualar").classList.toggle("on", S.igualar);
    $("#t-ab").disabled = !(c && S.prev[c.id] && S.datos.versiones.some((x) => x.id === S.prev[c.id]));
    $("#t-play").classList.toggle("on", !!sonando);
    document.querySelectorAll(".cancion-cab .redonda").forEach((b) => b.classList.toggle("on", !!sonando && b.closest(".cancion").dataset.id === S.activa));
    actualizarReloj();
    if (S.activa) actualizarCabezal(S.activa);
  }

  $("#t-play").addEventListener("click", alternar);
  $("#t-ab").addEventListener("click", alternarAB);
  $("#t-igualar").addEventListener("click", alternarIgualar);
  $("#t-atras").addEventListener("click", () => { const a = audioActual(); if (a) saltar(a.currentTime - 5); });
  $("#t-adelante").addEventListener("click", () => { const a = audioActual(); if (a) saltar(a.currentTime + 5); });

  document.addEventListener("keydown", (ev) => {
    if (ev.target.closest("input,textarea,select,dialog") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (!S.datos || $("#vista-panel").hidden) return;
    if (ev.code === "Space") { ev.preventDefault(); alternar(); }
    else if (ev.key === "ArrowLeft") { const a = audioActual(); if (a) saltar(a.currentTime - 5); }
    else if (ev.key === "ArrowRight") { const a = audioActual(); if (a) saltar(a.currentTime + 5); }
    else if (/^[1-9]$/.test(ev.key) && S.activa) {
      const v = S.datos.versionesDe(S.activa)[Number(ev.key) - 1];
      if (v) elegirVersion(S.activa, v.id);
    } else if (ev.key === "c" || ev.key === "C") { ev.preventDefault(); prepararComentario(); }
    else if (ev.key === "a" || ev.key === "A") alternarAB();
    else if (ev.key === "l" || ev.key === "L") alternarIgualar();
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      const cs = S.datos.canciones, i = cs.findIndex((c) => c.id === S.activa);
      const j = Math.max(0, Math.min(cs.length - 1, i + (ev.key === "ArrowDown" ? 1 : -1)));
      if (cs[j]) { ev.preventDefault(); activar(cs[j].id); cancionEl(cs[j].id)?.scrollIntoView({ block: "nearest" }); }
    }
  });

  // ---------- comentarios ----------
  $("#c-autor").value = localStorage.getItem("ent.autor") || "";
  $("#c-autor").addEventListener("change", (ev) => localStorage.setItem("ent.autor", ev.target.value.trim()));
  $("#c-todas").addEventListener("change", (ev) => { S.todas = ev.target.checked; pintarComentarios(); });
  $("#c-tiempo").addEventListener("click", prepararComentario);
  $("#c-texto").addEventListener("focus", () => { if (!$("#c-texto").value) capturarTiempo(); });
  $("#c-texto").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); $("#form-comentar").requestSubmit(); } });

  function capturarTiempo() {
    const a = audioActual();
    S.tComentario = a ? a.currentTime : 0;
    $("#c-tiempo").textContent = fmtT(S.tComentario, false);
  }
  function prepararComentario() { capturarTiempo(); $("#c-texto").focus(); }

  $("#form-comentar").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const v = versionSel(S.activa);
    const texto = $("#c-texto").value.trim();
    if (!v || !texto) return;
    const autor = $("#c-autor").value.trim();
    if (!autor) { $("#c-autor").focus(); return estado("Pon tu nombre para comentar", true); }
    localStorage.setItem("ent.autor", autor);
    try {
      const datos = { version_id: v.id, t: S.tComentario, texto, autor };
      const r = S.modo === "cliente" ? await api("comentar_cliente", datos) : await api("comentar", { ...datos, privado: $("#c-privado").checked });
      S.datos.comentarios.push(r.comentario);
      $("#c-texto").value = "";
      pintarComentarios(); pintarMarcas(S.activa);
      resaltar(r.comentario.id);
    } catch (e) { estado(e.message, true); }
  });

  function pintarComentarios() {
    const d = S.datos;
    const lista = $("#c-lista");
    lista.replaceChildren();
    if (!d || !S.activa) return;
    const c = d.canciones.find((x) => x.id === S.activa);
    const v = versionSel(S.activa);
    $("#c-titulo").textContent = c ? `Comentarios · ${c.nombre}` : "Comentarios";
    $("#form-comentar").hidden = !v || (S.modo === "cliente" && d.enlace && !d.enlace.permite_comentar);
    const vs = d.versionesDe(S.activa);
    const ids = S.todas ? vs.map((x) => x.id) : v ? [v.id] : [];
    const coms = d.comentarios.filter((x) => ids.includes(x.version_id)).sort((a, b) => a.t - b.t || a.creado.localeCompare(b.creado));
    if (!coms.length) lista.append(h("li", { class: "vacio-mini" }, v ? "Sin comentarios en esta versión. Pulsa C mientras escuchas para dejar uno en ese punto." : ""));
    for (const x of coms) {
      const ver = vs.find((y) => y.id === x.version_id);
      lista.append(h("li", { class: "com" + (x.es_dueno ? " dueno" : "") + (x.resuelto ? " resuelto" : "") + (x.privado ? " privado" : ""), dataset: { id: x.id } },
        h("button", { class: "t", onclick: () => { if (ver && ver.id !== S.sel[S.activa]) elegirVersion(S.activa, ver.id); saltar(x.t); } }, fmtT(x.t, false)),
        h("div", { class: "cuerpo" },
          h("div", { class: "quien" }, h("b", null, x.autor), S.todas && ver ? h("span", { class: "chip-v tipo-" + ver.tipo }, ver.etiqueta) : null,
            x.privado ? h("span", { class: "chip-v" }, "interna") : null, h("span", { class: "cuando" }, fmtFecha(x.creado))),
          h("p", null, x.texto),
          S.modo === "dueno" ? h("div", { class: "acc" },
            h("button", { class: "enlace", onclick: () => resolverCom(x) }, x.resuelto ? "reabrir" : "hecho"),
            h("button", { class: "enlace", onclick: () => borrarCom(x) }, "borrar")) : (x.resuelto ? h("div", { class: "acc" }, h("span", { class: "hecho" }, "hecho")) : null))));
    }
  }

  function resaltar(id) {
    const li = document.querySelector(`.com[data-id="${id}"]`);
    if (!li) return;
    li.scrollIntoView({ block: "nearest", behavior: "smooth" });
    li.classList.add("resaltado"); setTimeout(() => li.classList.remove("resaltado"), 1500);
  }
  async function resolverCom(x) {
    try { await api("resolver", { id: x.id, resuelto: !x.resuelto }); x.resuelto = !x.resuelto; pintarComentarios(); pintarMarcas(S.activa); }
    catch (e) { estado(e.message, true); }
  }
  async function borrarCom(x) {
    try { await api("borrar", { tipo: "comentario", id: x.id }); S.datos.comentarios = S.datos.comentarios.filter((y) => y.id !== x.id); pintarComentarios(); pintarMarcas(S.activa); }
    catch (e) { estado(e.message, true); }
  }

  // sondeo de comentarios nuevos cada 20 s mientras la pestaña está visible
  setInterval(async () => {
    if (!S.datos || document.visibilityState !== "visible" || $("#vista-panel").hidden) return;
    try {
      const r = S.modo === "cliente" ? await api("comentarios_cliente") : await api("comentarios", { proyecto_id: S.proyectoId });
      if (r.comentarios.length !== S.datos.comentarios.length || r.comentarios.some((c, i) => c.id !== S.datos.comentarios[i]?.id || c.resuelto !== S.datos.comentarios[i]?.resuelto)) {
        S.datos.comentarios = r.comentarios;
        pintarComentarios();
        S.datos.canciones.forEach((c) => pintarMarcas(c.id));
      }
    } catch { /* silencio: se reintenta */ }
  }, 20000);

  async function recargar() {
    const t = audioActual()?.currentTime || 0;
    pararTodo();
    if (S.modo === "cliente") await abrirCompartido(S.token, S.claveCliente);
    else await abrirProyecto(S.proyectoId);
    saltar(t);
  }

  // ---------- canciones y versiones (dueño) ----------
  $("#btn-nueva-cancion").addEventListener("click", async () => {
    const v = await pedir("Nueva canción", [{ n: "nombre", e: "Nombre", req: true }, { n: "bpm", e: "BPM (vacío = el del proyecto)", t: "number", min: 20, max: 400, step: "0.01" }]);
    if (!v) return;
    await api("crear", { tipo: "cancion", datos: { ...v, proyecto_id: S.proyectoId, orden: S.datos.canciones.length } });
    await abrirProyecto(S.proyectoId);
  });

  async function editarCancion(c) {
    const v = await pedir("Editar canción", [
      { n: "nombre", e: "Nombre", v: c.nombre, req: true },
      { n: "bpm", e: "BPM (vacío = el del proyecto)", t: "number", v: c.bpm ?? "", min: 20, max: 400, step: "0.01" },
      { n: "orden", e: "Orden en la lista", t: "number", v: c.orden },
      { n: "borrar", e: "Borrar la canción y todas sus versiones", t: "checkbox" },
    ]);
    if (!v) return;
    if (v.borrar) await api("borrar", { tipo: "cancion", id: c.id });
    else { delete v.borrar; await api("editar", { tipo: "cancion", id: c.id, datos: v }); }
    await abrirProyecto(S.proyectoId);
  }

  async function editarVersion(v) {
    const r = await pedir("Editar versión", [
      { n: "etiqueta", e: "Nombre de la versión", v: v.etiqueta, req: true },
      { n: "tipo", e: "Tipo", t: "select", v: v.tipo, op: [["version", "Versión (v1, v2…)"], ["referencia", `Referencia (${REFERENCIA[S.datos.proyecto.servicio] || "maqueta / rough mix"})`]] },
      { n: "notas", e: "Notas de la versión", t: "textarea", v: v.notas },
      { n: "borrar", e: "Borrar esta versión y su audio", t: "checkbox" },
    ]);
    if (!r) return;
    if (r.borrar) await api("borrar", { tipo: "version", id: v.id });
    else { delete r.borrar; await api("editar", { tipo: "version", id: v.id, datos: r }); }
    await abrirProyecto(S.proyectoId);
  }

  const MIME_EXT = { wav: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff", flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg" };

  async function subirVersion(c, archivo) {
    const ext = (archivo.name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
    const mime = MIME_EXT[ext] || archivo.type;
    if (!mime || !mime.startsWith("audio/")) return estado("Eso no parece un audio", true);
    if (!S.limites) S.limites = await api("limites").catch(() => ({ maxMB: CFG.maxMB }));
    if (archivo.size > S.limites.maxMB * 1048576) return estado(`Pasa del máximo de ${S.limites.maxMB} MB por archivo.`, true);
    const vs = S.datos.versionesDe(c.id);
    const serv = S.datos.proyecto.servicio || "mix";
    const nV = vs.filter((x) => x.tipo === "version").length + 1;
    const tipoSug = vs.length ? "version" : "referencia";
    const r = await pedir(`Nueva versión · ${c.nombre}`, [
      { n: "tipo", e: "Tipo", t: "select", v: tipoSug, op: [["version", `Versión (v${nV})`], ["referencia", `Referencia (${REFERENCIA[serv]})`]] },
      { n: "etiqueta", e: `Nombre (vacío = «v${nV}» o «${REFERENCIA[serv]}»)`, ph: tipoSug === "version" ? `v${nV}` : REFERENCIA[serv] },
      { n: "notas", e: "Notas (qué cambió)", t: "textarea" },
    ], archivo.name);
    if (!r) return;
    if (!r.etiqueta) r.etiqueta = r.tipo === "version" ? `v${nV}` : REFERENCIA[serv];
    try {
      estado("Analizando forma de onda…");
      const { picos, duracion, lufs, pico_db } = await analizar(archivo);
      estado("Preparando subida…");
      const prep = await api("preparar_subida", { cancion_id: c.id, archivo: archivo.name, mime, bytes: archivo.size });
      await subirPut(prep.url, archivo, mime, (p) => estado(`Subiendo ${archivo.name} · ${Math.round(p * 100)} %`), prep.almacen);
      await api("confirmar_version", { cancion_id: c.id, ruta: prep.ruta, almacen: prep.almacen, archivo: archivo.name, mime, bytes: archivo.size, duracion, picos, lufs, pico_db, ...r });
      estado("Versión subida");
      await abrirProyecto(S.proyectoId);
    } catch (e) { estado(e.message, true); }
  }

  function subirPut(url, archivo, mime, progreso, almacen) {
    return new Promise((ok, mal) => {
      const x = new XMLHttpRequest();
      x.open("PUT", url);
      x.setRequestHeader("content-type", mime);
      if (almacen !== "r2") x.setRequestHeader("x-upsert", "false"); // solo Supabase; R2 rechazaría la cabecera en CORS
      x.upload.onprogress = (e) => e.lengthComputable && progreso(e.loaded / e.total);
      x.onload = () => (x.status >= 200 && x.status < 300 ? ok() : mal(new Error(`La subida falló (${x.status})`)));
      x.onerror = () => mal(new Error("La subida falló (red)"));
      x.send(archivo);
    });
  }

  async function analizar(archivo) {
    const N = 1600;
    let buf;
    try {
      const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 2, 48000);
      buf = await ctx.decodeAudioData(await archivo.arrayBuffer());
    } catch {
      return { picos: null, duracion: null, lufs: null, pico_db: null }; // formato no decodificable: se sube igual
    }
    const canales = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
    const len = buf.length, bloque = Math.max(1, Math.floor(len / N));
    const picos = [];
    for (let i = 0; i < N; i++) {
      let mn = 0, mx = 0;
      const a = i * bloque, b = Math.min(len, a + bloque);
      for (const ch of canales) for (let k = a; k < b; k += 4) { const x = ch[k]; if (x < mn) mn = x; if (x > mx) mx = x; }
      picos.push(Math.round(mn * 127), Math.round(mx * 127)); // escala real: se ve la diferencia de nivel
    }
    let pico = 0;
    for (const ch of canales) for (let k = 0; k < len; k++) { const x = Math.abs(ch[k]); if (x > pico) pico = x; }
    let lufs = null;
    try { lufs = await sonoridad(buf); } catch { /* sin medida */ }
    return { picos, duracion: buf.duration, lufs, pico_db: pico > 0 ? 20 * Math.log10(pico) : null };
  }

  // Sonoridad integrada ITU-R BS.1770 (filtro K + bloques de 400 ms con 75 % de solape + puertas −70 / −10).
  async function sonoridad(buf) {
    const nc = Math.min(2, buf.numberOfChannels), sr = buf.sampleRate;
    const off = new OfflineAudioContext(nc, buf.length, sr);
    const src = off.createBufferSource(); src.buffer = buf;
    const shelf = off.createBiquadFilter(); shelf.type = "highshelf"; shelf.frequency.value = 1681.97; shelf.gain.value = 4.0;
    const hp = off.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 38.13; hp.Q.value = 0.5;
    src.connect(shelf).connect(hp).connect(off.destination); src.start();
    const k = await off.startRendering();
    const paso = Math.round(0.1 * sr), nPasos = Math.floor(k.length / paso);
    const e = new Float64Array(nPasos); // energía por tramo de 100 ms, sumada en canales
    for (let c = 0; c < nc; c++) {
      const d = k.getChannelData(c);
      for (let p = 0; p < nPasos; p++) { let s = 0; for (let i = p * paso, f = i + paso; i < f; i++) s += d[i] * d[i]; e[p] += s; }
    }
    const bloques = [];
    for (let p = 0; p + 4 <= nPasos; p++) bloques.push((e[p] + e[p + 1] + e[p + 2] + e[p + 3]) / (4 * paso));
    const L = (z) => -0.691 + 10 * Math.log10(z);
    const media = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const abs = bloques.filter((z) => z > 0 && L(z) > -70);
    if (!abs.length) return null;
    const umbral = L(media(abs)) - 10;
    const rel = abs.filter((z) => L(z) > umbral);
    return rel.length ? Math.round(L(media(rel)) * 10) / 10 : null;
  }

  // ---------- compartir ----------
  $("#btn-compartir").addEventListener("click", async () => {
    const d = S.datos;
    const base = location.origin + location.pathname;
    const lista = h("div", { class: "enlaces" });
    const pintarLista = () => {
      lista.replaceChildren();
      if (!d.enlaces.length) lista.append(h("p", { class: "vacio-mini" }, "Aún no hay enlaces para este proyecto."));
      for (const e of d.enlaces) {
        const url = `${base}#/c/${e.token}`;
        const cad = e.caduca ? (new Date(e.caduca) < new Date() ? "caducado" : "hasta " + new Date(e.caduca).toLocaleDateString("es-ES")) : "sin caducidad";
        lista.append(h("div", { class: "enlace-fila" + (e.activo ? "" : " apagado") },
          h("div", { class: "enl-info" },
            h("b", null, e.nombre || "Enlace"),
            h("span", null, [cad, e.con_clave ? "con contraseña" : "sin contraseña", e.permite_comentar ? "comenta" : "solo escucha", e.permite_descarga ? "descarga" : null].filter(Boolean).join(" · ")),
            h("input", { class: "url", value: url, readonly: true, onclick: (ev) => ev.target.select() })),
          h("div", { class: "enl-acc" },
            h("button", { type: "button", class: "tecla mini", onclick: async () => { await navigator.clipboard.writeText(url); estado("Enlace copiado"); } }, "Copiar"),
            h("button", { type: "button", class: "tecla mini", onclick: async () => { const r = await api("editar_enlace", { id: e.id, activo: !e.activo }); e.activo = r.fila.activo; pintarLista(); } }, e.activo ? "Desactivar" : "Activar"),
            h("button", { type: "button", class: "tecla mini fantasma", onclick: async () => { await api("borrar", { tipo: "enlace", id: e.id }); d.enlaces = d.enlaces.filter((x) => x !== e); pintarLista(); } }, "Borrar"))));
      }
    };
    pintarLista();
    const r = await pedir("Compartir proyecto", [
      { n: "nombre", e: "Nombre del enlace (para ti: «Cliente», «Sello»…)" },
      { n: "clave", e: "Contraseña (opcional)", t: "password" },
      { n: "dias", e: "Caduca en días (0 = nunca)", t: "number", v: 30, min: 0, max: 3650 },
      { n: "permite_comentar", e: "Puede comentar", t: "checkbox", v: true },
      { n: "permite_descarga", e: "Puede descargar los audios", t: "checkbox", v: false },
    ], null, { antes: lista, ok: "Crear enlace" });
    if (!r) return;
    try {
      const { enlace } = await api("crear_enlace", { proyecto_id: S.proyectoId, ...r, dias: Number(r.dias) || 0 });
      d.enlaces.push(enlace);
      await navigator.clipboard.writeText(`${base}#/c/${enlace.token}`).catch(() => {});
      estado("Enlace creado y copiado");
      $("#btn-compartir").click();
    } catch (e) { estado(e.message, true); }
  });

  // ---------- exportar ----------
  function datosExport(c) {
    const vs = S.datos.versionesDe(c.id);
    const etq = new Map(vs.map((v) => [v.id, v.etiqueta]));
    const v = versionSel(c.id);
    const coms = S.datos.comentarios.filter((x) => x.version_id === v?.id).map((x) => ({ ...x, etiquetaVersion: etq.get(x.version_id) }));
    return { vs, coms, bpm: c.bpm || S.datos.proyecto.bpm || 120 };
  }
  const nombreArchivo = (s) => s.replace(/[^\p{L}\p{N} _.-]+/gu, "").trim().slice(0, 80) || "cancion";

  function exportarMidi(c) {
    const { vs, coms, bpm } = datosExport(c);
    const bytes = Exportar.midiCancion({ nombre: c.nombre, bpm }, vs, coms);
    Exportar.descargar(`${nombreArchivo(c.nombre)} - comentarios ${versionSel(c.id).etiqueta}.mid`, bytes, "audio/midi");
  }
  function exportarCsv(c) {
    const vs = S.datos.versionesDe(c.id);
    const etq = new Map(vs.map((v) => [v.id, v]));
    const filas = [["Tiempo", "Segundos", "Versión", "Tipo", "Autor", "Comentario", "Estado", "Fecha"]];
    S.datos.comentarios.filter((x) => etq.has(x.version_id)).sort((a, b) => a.t - b.t).forEach((x) => {
      const v = etq.get(x.version_id);
      filas.push([fmtT(x.t), x.t.toFixed(2), v.etiqueta, TIPOS[v.tipo], x.autor, x.texto, x.resuelto ? "hecho" : "pendiente", new Date(x.creado).toISOString()]);
    });
    Exportar.descargar(`${nombreArchivo(c.nombre)} - comentarios.csv`, Exportar.csv(filas), "text/csv;charset=utf-8");
  }

  // ---------- diálogo genérico ----------
  function pedir(titulo, campos, subtitulo, extra = {}) {
    const dlg = $("#dlg");
    $("#dlg-titulo").textContent = titulo;
    $("#dlg-error").textContent = "";
    $("#dlg-ok").textContent = extra.ok || "Aceptar";
    const cuerpo = $("#dlg-cuerpo");
    cuerpo.replaceChildren();
    if (subtitulo) cuerpo.append(h("p", { class: "sub" }, subtitulo));
    if (extra.antes) cuerpo.append(extra.antes, h("hr"));
    const entradas = {};
    for (const c of campos) {
      let inp;
      if (c.t === "select") inp = h("select", { name: c.n }, c.op.map(([val, txt]) => h("option", { value: val, selected: String(c.v ?? "") === String(val) }, txt)));
      else if (c.t === "textarea") { inp = h("textarea", { name: c.n, rows: 3, maxlength: 2000 }); inp.value = c.v ?? ""; }
      else if (c.t === "checkbox") inp = h("input", { type: "checkbox", name: c.n, checked: !!c.v });
      else { inp = h("input", { type: c.t || "text", name: c.n, required: c.req, min: c.min, max: c.max, step: c.step, placeholder: c.ph, maxlength: 200, autocomplete: "off" }); inp.value = c.v ?? ""; }
      entradas[c.n] = inp;
      cuerpo.append(c.t === "checkbox" ? h("label", { class: "check" }, inp, c.e) : h("label", null, c.e, inp));
    }
    return new Promise((resolver) => {
      const cerrar = (val) => { dlg.close(); limpiar(); resolver(val); };
      const enviar = (ev) => {
        ev.preventDefault();
        const out = {};
        for (const c of campos) {
          const i = entradas[c.n];
          if (c.req && !i.value.trim()) { $("#dlg-error").textContent = "Falta: " + c.e; i.focus(); return; }
          out[c.n] = c.t === "checkbox" ? i.checked : c.t === "number" ? (i.value === "" ? null : Number(i.value)) : i.value.trim();
        }
        cerrar(out);
      };
      const cancelar = () => cerrar(null);
      const limpiar = () => { $("#dlg-form").removeEventListener("submit", enviar); $("#dlg-cancelar").removeEventListener("click", cancelar); dlg.removeEventListener("cancel", cancelar); };
      $("#dlg-form").addEventListener("submit", enviar);
      $("#dlg-cancelar").addEventListener("click", cancelar);
      dlg.addEventListener("cancel", cancelar);
      dlg.showModal();
      cuerpo.querySelector("input:not([type=checkbox]),select,textarea")?.focus();
    });
  }

  window.addEventListener("resize", () => { clearTimeout(window._rs); window._rs = setTimeout(() => S.datos?.canciones.forEach(dibujarCancion), 120); });
  window.addEventListener("hashchange", ruta);
  window.addEventListener("unhandledrejection", (e) => estado(e.reason?.message || "Error", true));
  ruta();
})();
