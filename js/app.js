// osc[AV]lab Ferro v0.6.1 (nombre interno: entregas) — panel de entregas y escucha con clientes.
// Todo el texto que viene del servidor se pinta con textContent (nunca innerHTML) para evitar XSS.
(function () {
  "use strict";
  const CFG = window.ENTREGAS;
  const APP = window.ferroApp || null; // presente solo dentro de Ferro.app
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
    activa: null,          // canción cargada en el transporte
    vista: null,           // canción abierta en pantalla (null = lista)
    tFijo: null,           // punto fijado a mano para el próximo comentario
    orden: "tiempo",
    sel: {},               // cancionId → versionId
    todas: false,
    igualar: localStorage.getItem("ent.igualar") === "1",
    prev: {},              // cancionId → versión anterior (para A/B)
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
  function guardarSesion(s) {
    S.ses = s; s ? sessionStorage.setItem("ent.ses", JSON.stringify(s)) : sessionStorage.removeItem("ent.ses");
    // En la app de Mac la sesión se recuerda entre aperturas (token de renovación cifrado en el llavero).
    const mem = window.ferroApp?.sesion;
    if (mem) s?.refresh ? mem.guardar(s.refresh) : mem.borrar();
  }
  // Al abrir la app sin sesión: renueva con el token recordado; si falla, se pide login como siempre.
  async function recuperarSesionApp() {
    const mem = window.ferroApp?.sesion;
    if (S.ses || !mem || /^#\/c\//.test(location.hash)) return;
    try {
      const refresh = await mem.leer();
      if (refresh) guardarSesion(await llamar("refrescar", { refresh }));
    } catch { mem.borrar(); }
  }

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
    if (S.modo === "cliente") return llamar(accion, { token: S.token, clave: S.claveCliente, proyecto: S.cliPid || undefined, ...datos }, false);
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
  // #/p/<proyecto>[/t/<canción>] (dueño) · #/c/<token>[/t/<canción>] (cliente)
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
    const mC = hsh.match(/^#\/c\/([A-Za-z0-9_-]{30,60})(?:\/p\/([0-9a-f-]{36}))?(?:\/t\/([0-9a-f-]{36}))?$/i);
    if (mC) {
      const pid = mC[2] || null;
      if (S.modo !== "cliente" || S.token !== mC[1] || (S.cliPid || null) !== pid || !(S.datos || S.carpeta)) {
        pararTodo();
        if (!(await abrirCompartido(mC[1], undefined, pid))) return;
      }
      return S.datos ? mostrar(mC[3]) : mostrarCarpeta();
    }
    if (S.modo === "cliente") { pararTodo(); S.datos = null; }
    S.modo = "dueno";
    document.body.classList.add("es-dueno");
    document.body.classList.remove("es-cliente");
    if (!S.ses) return mostrarLogin();
    $("#btn-salir").hidden = false;
    mostrarVista("vista-panel");
    if (!ruta.arbol) { ruta.arbol = true; await cargarArbol(); }
    const mP = hsh.match(/^#\/p\/([0-9a-f-]{36})(?:\/t\/([0-9a-f-]{36}))?$/i);
    if (mP) {
      if (S.proyectoId !== mP[1] || !S.datos) { pararTodo(); if (!(await abrirProyecto(mP[1]))) return; }
      return mostrar(mP[2]);
    }
    pararTodo();
    S.proyectoId = null; S.datos = null; S.vista = null;
    pintarArbol();
    mostrar(null);
    pintarInicio();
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
      localStorage.setItem("ent.dueno", "1"); // este navegador es del estudio: sus escuchas de enlaces no cuentan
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
  $("#btn-salir").addEventListener("click", () => { guardarSesion(null); ruta.arbol = false; pararTodo(); S.datos = null; location.hash = "#/"; ruta(); });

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
          h("button", { class: "tecla mini fantasma", title: "Enlace para el cliente con todos los proyectos de esta carpeta", onclick: () => compartir({ tipo: "carpeta", id: c.id, nombre: c.nombre }) }, "compartir"),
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
    // La portada de la carpeta se cambia al momento (no espera a «Aceptar»); la usan sus proyectos sin portada propia.
    const antes = h("div", { class: "dlg-portada" }, cajaPortada({ tipo: "carpeta", id: c.id, propia: c.portada_url, clase: "media" }),
      h("p", { class: "sub" }, "Portada de la carpeta. Sale en el enlace y en los proyectos que no tengan una propia."));
    const v = await pedir("Carpeta", [{ n: "nombre", e: "Nombre", v: c.nombre, req: true }, { n: "borrar", e: "Borrar la carpeta (los proyectos pasan a «Sin carpeta»)", t: "checkbox" }], null, { antes });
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
    await cargarArbol(); await recargarDatos();
  });

  // ---------- portadas ----------
  // La imagen se recorta a un cuadrado de 1000 px y se sube como JPEG (cabe en la vista previa de WhatsApp).
  async function cuadrado(archivo) {
    const bmp = await createImageBitmap(archivo);
    const lado = Math.min(bmp.width, bmp.height), N = Math.min(1000, lado);
    const cv = document.createElement("canvas");
    cv.width = cv.height = N;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#0D0D0C"; ctx.fillRect(0, 0, N, N); // PNG con transparencia → fondo tinta
    ctx.drawImage(bmp, (bmp.width - lado) / 2, (bmp.height - lado) / 2, lado, lado, 0, 0, N, N);
    bmp.close?.();
    return new Promise((ok, mal) => cv.toBlob((b) => (b ? ok(b) : mal(new Error("No se pudo leer la imagen"))), "image/jpeg", 0.85));
  }
  const esImagen = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|heic|avif)$/i.test(f.name);
  // Busca el objeto en los datos cargados para actualizar su portada sin recargar (no corta el audio).
  function objetoPortada(tipo, id) {
    if (tipo === "carpeta") return S.arbol?.carpetas.find((k) => k.id === id);
    if (tipo === "proyecto") return S.datos?.proyecto.id === id ? S.datos.proyecto : null;
    return S.datos?.canciones.find((c) => c.id === id);
  }
  function repintarPortadas() {
    if (S.modo !== "dueno" || $("#vista-panel").hidden) return;
    if (S.datos) mostrar(S.vista);
  }
  async function ponerPortada(tipo, id, archivo) {
    if (!esImagen(archivo)) return estado("Eso no es una imagen (usa JPG, PNG o WebP)", true);
    try {
      estado("Preparando portada…");
      const blob = await cuadrado(archivo);
      const { ruta, url } = await api("preparar_portada", { tipo, id });
      await subirPut(url, blob, "image/jpeg", () => {}, "sb");
      await api("confirmar_portada", { tipo, id, ruta });
      const o = objetoPortada(tipo, id);
      if (o) o.portada_url = URL.createObjectURL(blob);
      if (tipo === "carpeta" && S.datos?.proyecto.carpeta_id === id) S.datos.proyecto.carpeta_portada_url = o?.portada_url;
      repintarPortadas();
      estado("Portada guardada");
      return o?.portada_url;
    } catch (e) { estado(e.message, true); }
  }
  async function quitarPortada(tipo, id) {
    try {
      await api("quitar_portada", { tipo, id });
      const o = objetoPortada(tipo, id);
      if (o) o.portada_url = null;
      if (tipo === "carpeta" && S.datos?.proyecto.carpeta_id === id) S.datos.proyecto.carpeta_portada_url = null;
      repintarPortadas();
      estado("Portada quitada");
    } catch (e) { estado(e.message, true); }
  }
  // Recuadro de portada. Dueño: clic o soltar una imagen para cambiarla. Cliente: solo se ve si hay imagen.
  // propia = la del objeto; heredada = la que se ve por defecto (proyecto o carpeta).
  function cajaPortada({ tipo, id, propia, heredada, clase = "", deQuien = "" }) {
    const url = propia || heredada;
    if (S.modo !== "dueno") return url ? h("img", { class: "portada " + clase, src: url, alt: "" }) : null;
    const inp = h("input", { type: "file", accept: "image/*", hidden: true, onchange: () => inp.files[0] && ponerPortada(tipo, id, inp.files[0]) });
    const caja = h("div", {
      class: "portada editable " + clase + (url ? "" : " vacia") + (!propia && heredada ? " heredada" : ""),
      title: propia ? "Cambiar portada (clic o suelta una imagen)" : heredada ? `Usa la portada ${deQuien}. Clic o suelta una imagen para ponerle una propia` : "Poner portada (clic o suelta una imagen)",
      onclick: (ev) => { if (!ev.target.closest(".portada-quitar")) inp.click(); },
      ondragover: (ev) => { ev.preventDefault(); ev.stopPropagation(); caja.classList.add("soltar"); },
      ondragleave: () => caja.classList.remove("soltar"),
      ondrop: (ev) => { ev.preventDefault(); ev.stopPropagation(); caja.classList.remove("soltar"); capaN = 0; $("#capa-soltar").hidden = true; const f = ev.dataTransfer.files[0]; if (f) ponerPortada(tipo, id, f); },
    },
      url ? h("img", { src: url, alt: "" }) : h("span", { class: "portada-mas" }, "+ Portada"),
      propia ? h("button", { type: "button", class: "portada-quitar", title: "Quitar portada", onclick: () => quitarPortada(tipo, id) }, "×") : null,
      inp);
    return caja;
  }

  // ---------- cargar proyecto ----------
  async function abrirProyecto(id) {
    S.proyectoId = id;
    pintarArbol();
    try {
      estado("Cargando…");
      S.datos = await api("proyecto", { id });
      estado("");
      prepararDatos();
      return true;
    } catch (e) { estado(e.message, true); return false; }
  }

  async function abrirCompartido(token, clave, pid = null) {
    S.modo = "cliente";
    S.token = token;
    S.cliPid = pid;
    S.claveCliente = clave ?? sessionStorage.getItem("ent.clave." + token);
    document.body.classList.add("es-cliente");
    document.body.classList.remove("es-dueno");
    $("#btn-salir").hidden = true;
    try {
      const r = await api("compartido", { origen: await origenCliente(), dueno: esDelEstudio || undefined });
      if (S.claveCliente) sessionStorage.setItem("ent.clave." + token, S.claveCliente);
      mostrarVista("vista-panel");
      S.enlace = r.enlace;
      if (r.proyectos) { S.carpeta = r; S.datos = null; return true; } // enlace a carpeta, en su portada
      S.datos = r;
      if (r.enlace.alcance !== "carpeta") S.carpeta = null;
      prepararDatos();
      return true;
    } catch (e) {
      S.datos = null;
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
      return false;
    }
  }
  $("#form-clave").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (await abrirCompartido(S.token, new FormData(ev.target).get("clave"))) ruta();
  });

  // Vuelve a pedir los datos sin cortar lo que suena (tras subir, editar, borrar…).
  async function recargarDatos() {
    const t = audioActual()?.currentTime || 0, seguia = !!sonando;
    pararTodo();
    const ok = S.modo === "cliente" ? await abrirCompartido(S.token, S.claveCliente) : await abrirProyecto(S.proyectoId);
    if (!ok) return;
    mostrar(S.vista);
    if (S.activa) { saltar(t); if (seguia) alternar(); }
  }

  function prepararDatos() {
    const d = S.datos;
    d.versiones.sort((a, b) => a.creado.localeCompare(b.creado));
    d.versionesDe = (cid) => d.versiones.filter((v) => v.cancion_id === cid);
    d.aprobaciones ||= [];
    d.aprobadasDe = (cid) => d.aprobaciones.filter((a) => a.cancion_id === cid);
    for (const c of d.canciones) {
      const vs = d.versionesDe(c.id);
      if (!vs.find((v) => v.id === S.sel[c.id])) S.sel[c.id] = vs.length ? vs[vs.length - 1].id : null;
    }
    if (!d.canciones.find((c) => c.id === S.activa)) S.activa = null;
  }

  const base = () => (S.modo === "cliente" ? `#/c/${S.token}` + (S.cliPid ? `/p/${S.cliPid}` : "") : `#/p/${S.proyectoId}`);
  const cancion = (cid) => S.datos?.canciones.find((c) => c.id === cid) || null;
  function versionSel(cid) { return S.datos?.versiones.find((v) => v.id === S.sel[cid]) || null; }

  // ---------- mostrar: lista de canciones o una canción ----------
  function mostrar(cid) {
    const d = S.datos;
    if (cid && !cancion(cid)) { history.replaceState(null, "", base()); cid = null; }
    // El cliente con una sola canción entra directo a ella.
    if (!cid && d && S.modo === "cliente" && d.canciones.length === 1 && !d.carpeta) { cid = d.canciones[0].id; history.replaceState(null, "", `${base()}/t/${cid}`); }
    S.vista = cid || null;
    $("#vista-carpeta").hidden = true;
    $("#vista-inicio").hidden = !!d || S.modo === "cliente";
    $("#sin-proyecto").hidden = true;
    $("#vista-lista").hidden = !d || !!S.vista;
    $("#vista-track").hidden = !d || !S.vista;
    if (!d) { $("#ruta").textContent = ""; document.title = "Ferro · osc[AV]lab"; actualizarTransporte(); return; }
    pintarBienvenida();
    const p = d.proyecto;
    document.body.dataset.servicio = p.servicio || "mix";
    $("#ruta").textContent = [d.carpeta?.nombre, p.nombre, S.vista ? cancion(S.vista).nombre : null].filter(Boolean).join(" / ");
    document.title = `${S.vista ? cancion(S.vista).nombre + " · " : ""}${p.nombre} · Ferro`;
    if (S.vista) {
      if (S.activa !== S.vista) activar(S.vista);
      pintarTrack();
      aplicarIrA();
    } else pintarLista();
    $("#principal").scrollTop = 0;
    actualizarTransporte();
  }

  // ---------- portada del cliente ----------
  function bienvenida(titulo, detalle, portada) {
    const e = S.enlace || {};
    const disponible = e.caduca ? "Disponible hasta el " + new Date(e.caduca).toLocaleDateString("es-ES", { day: "numeric", month: "long" }) + "." : "";
    return [
      h("div", { class: "bv-marca" }, h("img", { src: "img/marca-oscuro-ancha.png", alt: "" }), h("span", null, "osc[AV]lab Ferro · escucha privada")),
      h("h1", null, e.nombre ? `Hola, ${e.nombre}` : "Hola"),
      h("p", { class: "bv-titulo" }, titulo),
      detalle ? h("p", { class: "bv-detalle" }, detalle) : null,
      h("ol", { class: "bv-pasos" },
        h("li", null, h("b", null, "Escucha. "), "Pulsa una canción y cambia entre versiones mientras suena: sigue en el mismo punto."),
        e.permite_comentar ? h("li", null, h("b", null, "Comenta. "), "Escribe lo que oyes y pulsa Enter: queda marcado en ese segundo. Luego puedes editarlo.") : null,
        e.permite_descarga ? h("li", null, h("b", null, "Descarga. "), "Cada versión tiene su botón de descarga.") : null),
      h("p", { class: "bv-aviso" }, "Para el estudio se registra qué versiones se escuchan, desde qué país y ciudad aproximada y con qué tipo de dispositivo. No se guarda tu IP."),
      disponible ? h("p", { class: "bv-detalle" }, disponible) : null,
      portada ? h("img", { class: "portada bv-portada", src: portada, alt: "" }) : null,
    ];
  }
  function pintarBienvenida() {
    const caja = $("#bienvenida");
    const d = S.datos;
    const ver = S.modo === "cliente" && d && !S.vista && !d.carpeta;
    caja.hidden = !ver;
    caja.classList.toggle("con-portada", !!(d?.proyecto.portada_url || d?.proyecto.carpeta_portada_url));
    if (ver) caja.replaceChildren(...bienvenida(`${d.proyecto.nombre}${d.proyecto.cliente ? " · " + d.proyecto.cliente : ""}`, SERVICIOS[d.proyecto.servicio], d.proyecto.portada_url || d.proyecto.carpeta_portada_url).filter(Boolean));
    // En la vista de una canción el cliente ve un recordatorio corto (se puede cerrar)
    const pista = $("#pista-cliente");
    pista.hidden = !(S.modo === "cliente" && S.vista && d?.enlace?.permite_comentar && !localStorage.getItem("ent.pista"));
  }
  $("#pista-cerrar").addEventListener("click", () => { localStorage.setItem("ent.pista", "1"); $("#pista-cliente").hidden = true; });

  // Enlace a una carpeta: portada con sus proyectos
  function mostrarCarpeta() {
    const k = S.carpeta;
    S.vista = null;
    ["#sin-proyecto", "#vista-lista", "#vista-track", "#vista-inicio"].forEach((x) => ($(x).hidden = true));
    $("#vista-carpeta").hidden = false;
    $("#ruta").textContent = k.carpeta?.nombre || "";
    document.title = `${k.carpeta?.nombre || "Carpeta"} · Ferro`;
    $("#bv-carpeta").classList.toggle("con-portada", !!k.carpeta?.portada_url);
    $("#bv-carpeta").replaceChildren(...bienvenida(k.carpeta?.nombre || "", `${k.proyectos.length} ${k.proyectos.length === 1 ? "proyecto" : "proyectos"}`, k.carpeta?.portada_url).filter(Boolean));
    const cont = $("#proyectos-carpeta");
    cont.replaceChildren();
    if (!k.proyectos.length) cont.append(h("div", { class: "vacio" }, "Esta carpeta está vacía de momento."));
    k.proyectos.forEach((p, i) => cont.append(h("a", { class: "fila-cancion fila-proy", href: `#/c/${S.token}/p/${p.id}`, dataset: { servicio: p.servicio } },
      numOPortada(i, p.portada_url || k.carpeta?.portada_url),
      h("span", { class: "fc-nombre" }, h("b", null, p.nombre), h("span", null, [SERVICIOS[p.servicio], p.cliente].filter(Boolean).join(" · "))),
      h("span", { class: "fc-dato" }, `${p.canciones} ${p.canciones === 1 ? "canción" : "canciones"}`),
      h("span", { class: "fc-dato" }, p.ultima ? "act. " + new Date(p.ultima).toLocaleDateString("es-ES", { day: "numeric", month: "short" }) : ""),
      h("span", { class: "flecha-der" }))));
    actualizarTransporte();
  }

  // ---------- portada del dueño ----------
  async function pintarInicio() {
    const caja = $("#vista-inicio");
    $("#sin-proyecto").hidden = true;
    caja.hidden = false;
    let r, re = { escuchas: [] };
    try { [r, re] = await Promise.all([api("inicio"), api("estadisticas", { limite: 15 }).catch(() => re)]); } catch (e) { estado(e.message, true); return; }
    if (S.datos) return; // ya abrió un proyecto mientras cargaba
    const gb = (b) => (b / 1024 ** 3).toFixed(b > 1024 ** 3 ? 2 : 3);
    const usado = r.espacio.r2, pct = Math.min(100, (usado / r.espacio.gratisR2) * 100);
    const irCancion = (x, extra) => { S.irA = extra || null; location.hash = `#/p/${x.proyecto_id}/t/${x.cancion_id}`; };
    const bloque = (titulo, cuenta, ...hijos) => h("section", { class: "bloque" }, h("div", { class: "bloque-titulo" }, h("span", null, titulo), cuenta != null ? h("span", { class: "cuenta" }, cuenta) : null), ...hijos);

    const pend = r.pendientes.length ? h("ol", { class: "lista-com" }, r.pendientes.map((x) => h("li", { class: "com clicable", onclick: () => irCancion(x, { version_id: x.version_id, t: x.t, id: x.id }) },
      h("span", { class: "avatar" }, iniciales(x.autor)),
      h("div", { class: "cuerpo" },
        h("div", { class: "quien" }, h("b", null, x.autor),
          h("span", { class: "chip-tiempo" }, h("span", { class: "reloj" }), fmtT(x.t, false)),
          h("span", { class: "chip-v" }, x.version),
          h("span", null, `${x.proyecto} / ${x.cancion}`),
          h("span", { class: "cuando" }, fmtFecha(x.creado))),
        h("p", null, x.texto)))))
      : h("p", { class: "vacio-mini" }, "Nada pendiente. Los comentarios de clientes sin marcar como «hecho» aparecen aquí.");

    const vers = r.versiones.length ? h("ol", { class: "lista-simple" }, r.versiones.map((v) => h("li", { onclick: () => irCancion(v) },
      h("b", null, v.etiqueta), h("span", null, `${v.proyecto} / ${v.cancion}`), h("span", { class: "cuando" }, fmtFecha(v.creado)))))
      : h("p", { class: "vacio-mini" }, "Todavía no hay versiones.");

    const enl = r.enlaces.length ? h("ol", { class: "lista-simple" }, r.enlaces.map((e) => h("li", null,
      h("b", null, e.nombre || "Sin nombre"),
      h("span", null, `${ALCANCE[e.alcance]} · ${e.destino || "—"}`),
      h("span", { class: "cuando" }, e.visitas ? `${e.visitas} vis. · ${fmtFecha(e.ultimo_acceso)}` : "sin abrir"),
      h("button", { class: "tecla mini fantasma", title: "Visitas y escuchas de este enlace", onclick: () => datosEnlace(e) }, "datos"),
      h("button", { class: "tecla mini fantasma", onclick: async () => { await navigator.clipboard.writeText(urlEnlace(e)); estado("Enlace copiado"); } }, "copiar"))))
      : h("p", { class: "vacio-mini" }, "No hay enlaces activos. Comparte una carpeta, un proyecto o una canción.");

    caja.replaceChildren(
      h("div", { class: "proyecto-cab" },
        h("div", null, h("h2", null, "Inicio"), h("div", { class: "meta" }, `${S.arbol.proyectos.length} proyectos · ${r.espacio.archivos} audios`)),
        h("span", { class: "hueco" }),
        h("button", { class: "tecla", onclick: () => $("#btn-nuevo-proyecto").click() }, "+ Proyecto")),
      r.aprobaciones?.length ? bloque("Se imprime", r.aprobaciones.length, h("ol", { class: "lista-simple lista-aprob" }, r.aprobaciones.map((a) => h("li", { onclick: () => a.proyecto_id && irCancion({ proyecto_id: a.proyecto_id, cancion_id: a.cancion_id }, a.version_id ? { version_id: a.version_id, t: 0 } : null) },
        h("span", { class: "sello-imprime" }, "se imprime"),
        h("b", null, `${a.cancion} · ${a.etiqueta}`),
        h("span", null, `${a.proyecto} · ${a.archivo} · subida ${fmtFecha(a.version_creado)}`),
        h("span", null, `${a.quien}${a.nota ? ` · «${a.nota}»` : ""}`),
        h("span", { class: "cuando" }, fmtFecha(a.creado)))))) : null,
      h("div", { class: "inicio-rejilla" },
        h("div", { class: "inicio-col" },
          bloque("Por responder", r.pendientes.length, pend),
          bloque("Últimas escuchas", null, re.escuchas.length ? h("ol", { class: "lista-esc" }, re.escuchas.map((x) => filaEscucha(x, true)))
            : h("p", { class: "vacio-mini" }, "Cuando un cliente escuche 20 s o más de una versión aparecerá aquí, con su ciudad y dispositivo."))),
        h("div", { class: "inicio-col" },
          bloque("Últimas versiones", null, vers),
          bloque("Enlaces activos", r.enlaces.length, enl),
          bloque("Espacio", null,
            h("div", { class: "medidor" }, h("div", { class: "medidor-lleno", style: `width:${pct.toFixed(1)}%` })),
            h("p", { class: "meta" }, `R2: ${gb(usado)} GB de 10 GB gratis` + (r.espacio.sb ? ` · Supabase: ${gb(r.espacio.sb)} GB` : ""))))));
  }

  // Al llegar desde la portada a un comentario: elige su versión, salta al punto y lo resalta.
  function aplicarIrA() {
    const x = S.irA;
    if (!x || !S.vista) return;
    S.irA = null;
    if (S.datos.versiones.some((v) => v.id === x.version_id)) elegirVersion(S.vista, x.version_id);
    saltar(x.t);
    setTimeout(() => resaltar(x.id), 100);
  }

  // ---------- lista de canciones ----------
  // En las filas: miniatura si hay portada propia; si no, el número.
  function numOPortada(i, url) {
    return url ? h("span", { class: "num con-mini" }, h("img", { class: "portada mini", src: url, alt: "" })) : h("span", { class: "num" }, String(i + 1).padStart(2, "0"));
  }
  function pintarLista() {
    const d = S.datos, p = d.proyecto, esDueno = S.modo === "dueno";
    $("#p-nombre").textContent = p.nombre;
    const pp = cajaPortada({ tipo: "proyecto", id: p.id, propia: p.portada_url, heredada: p.carpeta_portada_url, deQuien: "de la carpeta", clase: "media" });
    // El cliente ya ve la portada en la bienvenida; en la cabecera solo si la bienvenida no sale.
    $("#p-portada").replaceChildren(...(pp && (esDueno || $("#bienvenida").hidden) ? [pp] : []));
    $("#p-portada").hidden = !$("#p-portada").firstChild;
    const meta = [SERVICIOS[p.servicio], p.cliente, `${d.canciones.length} ${d.canciones.length === 1 ? "canción" : "canciones"}`];
    if (S.modo === "cliente" && d.enlace?.caduca) meta.push("disponible hasta " + new Date(d.enlace.caduca).toLocaleDateString("es-ES"));
    $("#p-meta").textContent = meta.filter(Boolean).join(" · ");
    $("#p-volver").hidden = !(S.modo === "cliente" && d.carpeta);
    $("#p-volver").href = `#/c/${S.token}`;
    $("#p-volver").textContent = "← " + (d.carpeta?.nombre || "Carpeta");
    $("#p-notas").hidden = !p.notas;
    $("#p-notas").textContent = p.notas || "";
    const cont = $("#canciones");
    cont.replaceChildren();
    if (!d.canciones.length) cont.append(h("div", { class: "vacio" }, esDueno ? "Añade una canción con «+ Canción»." : "Aún no hay canciones."));
    d.canciones.forEach((c, i) => {
      const vs = d.versionesDe(c.id), v = vs[vs.length - 1];
      const nCom = d.comentarios.filter((x) => vs.some((y) => y.id === x.version_id)).length;
      const fila = h("a", { class: "fila-cancion" + (c.id === S.activa && sonando ? " suena" : ""), href: `${base()}/t/${c.id}`, dataset: { id: c.id } },
        numOPortada(i, c.portada_url),
        h("span", { class: "fc-nombre" }, h("b", null, c.nombre),
          h("span", null, vs.length ? `${vs.length} ${vs.length === 1 ? "versión" : "versiones"} · última ${v.etiqueta}` : "sin versiones",
            ...d.aprobadasDe(c.id).slice(0, 1).map((a) => h("span", { class: "sello-imprime" }, `se imprime ${a.etiqueta}`)))),
        h("span", { class: "mini-onda" }, h("canvas")),
        h("span", { class: "fc-dato" }, v?.duracion ? fmtT(v.duracion, false) : ""),
        h("span", { class: "fc-dato", title: "Comentarios" }, nCom ? `${nCom} com.` : ""),
        h("span", { class: "flecha-der" }));
      cont.append(fila);
    });
    requestAnimationFrame(() => cont.querySelectorAll(".fila-cancion").forEach((f) => {
      const vs = d.versionesDe(f.dataset.id), v = vs[vs.length - 1];
      const cv = f.querySelector("canvas"), caja = cv.parentElement;
      dibujarOnda(cv, v?.picos, COL.base, caja.clientWidth, caja.clientHeight);
    }));
  }

  // ---------- vista de una canción ----------
  function pintarTrack() {
    const c = cancion(S.vista), p = S.datos.proyecto;
    $("#t-volver").href = base();
    $("#t-volver").hidden = S.modo === "cliente" && S.datos.canciones.length === 1 && !S.datos.carpeta;
    $("#t-volver").href = S.modo === "cliente" && S.datos.canciones.length === 1 && S.datos.carpeta ? `#/c/${S.token}` : base();
    $("#tr-proy").textContent = [p.nombre, SERVICIOS[p.servicio], p.cliente].filter(Boolean).join(" · ");
    $("#tr-nombre").textContent = c.nombre;
    const tp = cajaPortada({ tipo: "cancion", id: c.id, propia: c.portada_url, heredada: p.portada_url || p.carpeta_portada_url, deQuien: p.portada_url ? "del proyecto" : "de la carpeta", clase: "media" });
    $("#tr-portada").replaceChildren(...(tp ? [tp] : []));
    $("#tr-portada").hidden = !tp;
    if (S.modo === "dueno") cargarEscuchas(c.id);
    pintarAprobacion();
    pintarVersiones();
    dibujarTrack();
    pintarEscribir();
    pintarComentarios();
  }

  function pintarVersiones() {
    const c = cancion(S.vista), esDueno = S.modo === "dueno";
    const vs = S.datos.versionesDe(c.id).slice().reverse(); // la más nueva arriba
    const ol = $("#versiones");
    ol.replaceChildren();
    if (esDueno) {
      const li = h("li", { class: "ver-nueva" },
        h("label", { class: "tecla subir" }, "+ Añadir versión",
          h("input", { type: "file", multiple: true, accept: "audio/*,.wav,.aif,.aiff,.flac,.mp3,.m4a,.aac,.ogg", hidden: true, onchange: (ev) => { const fs = [...ev.target.files]; ev.target.value = ""; if (fs.length) subirVersiones(c, fs); } })),
        h("span", { class: "pista" }, "o arrastra uno o varios audios a cualquier parte de la página"));
      ol.append(li);
    }
    if (!vs.length) ol.append(h("li", { class: "vacio-mini" }, "Sin versiones todavía."));
    for (const v of vs) {
      const g = S.igualar ? gananciaDe(v) : 1;
      const li = h("li", {
        class: `ver tipo-${v.tipo}` + (v.id === S.sel[c.id] ? " sel" : "") + (v.id === sonando ? " suena" : ""),
        dataset: { id: v.id }, tabindex: "0", title: v.notas || v.archivo,
        onclick: (ev) => { if (!ev.target.closest("a,button")) elegirVersion(c.id, v.id, true); },
        onkeydown: (ev) => { if (ev.key === "Enter") elegirVersion(c.id, v.id, true); },
      },
        h("span", { class: "ver-play" }, h("span", { class: "icono-play" })),
        h("span", { class: "ver-nombre" }, h("b", null, v.etiqueta), h("span", null, v.archivo),
          ...S.datos.aprobadasDe(c.id).filter((a) => a.version_id === v.id).slice(0, 1).map((a) =>
            h("span", { class: "sello-imprime", title: `Aprobada por ${a.quien} el ${fmtFecha(a.creado)}` }, "se imprime"))),
        h("span", { class: "chip-v tipo-" + v.tipo }, v.tipo === "referencia" ? "ref" : "versión"),
        h("span", { class: "lufs" + (g < 0.999 ? " on" : ""), title: "Sonoridad integrada · pico de muestra" + (g < 0.999 ? ` · igualado ${(20 * Math.log10(g)).toFixed(1)} dB` : "") },
          v.lufs != null ? `${v.lufs.toFixed(1)} LUFS` : ""),
        h("span", { class: "ver-dur" }, v.duracion ? fmtT(v.duracion, false) : ""),
        h("span", { class: "ver-fecha" }, fmtFecha(v.creado)),
        h("span", { class: "ver-acc" },
          esDueno && S.esc?.cancion_id === c.id ? h("span", { class: "ver-esc", title: "Escuchas de clientes (20 s o más)" }, `${S.esc.escuchas.filter((x) => x.version_id === v.id).length} esc.`) : null,
          v.descarga ? h("a", { class: "tecla mini fantasma", href: v.descarga, rel: "noopener", title: "Descargar el archivo original" }, "descargar") : null,
          esDueno ? h("button", { class: "tecla mini fantasma", onclick: () => editarVersion(v) }, "editar") : null));
      ol.append(li);
    }
  }

  function marcarVersiones() {
    document.querySelectorAll("#versiones .ver").forEach((li) => {
      li.classList.toggle("sel", li.dataset.id === S.sel[S.vista]);
      li.classList.toggle("suena", li.dataset.id === sonando);
    });
  }

  // ---------- «Se imprime»: el cliente aprueba la versión final ----------
  function pintarAprobacion() {
    const c = cancion(S.vista);
    if (!c) return;
    const v = versionSel(c.id), mias = S.datos.aprobadasDe(c.id);
    const btn = $("#tr-aprobar");
    btn.hidden = S.modo !== "cliente" || !v;
    if (S.modo === "cliente" && v) {
      const ya = mias.find((a) => a.version_id === v.id);
      btn.classList.toggle("aprobada", !!ya);
      btn.textContent = ya ? `✓ Se imprime · ${v.etiqueta}` : `Se imprime · ${v.etiqueta}`;
      btn.title = ya ? `Aprobaste esta versión el ${fmtFecha(ya.creado)}. Pulsa para retirarlo.` : "Aprueba esta versión como la final";
    }
    // Estudio: qué versión aprobó cada enlace, con archivo y fechas.
    const info = $("#tr-aprob-info");
    info.hidden = S.modo !== "dueno" || !mias.length;
    if (S.modo === "dueno") info.replaceChildren(...mias.map((a) => h("div", { class: "aprob" },
      h("span", { class: "sello-imprime grande" }, "se imprime"),
      h("b", null, a.etiqueta),
      h("span", null, a.archivo),
      h("span", { class: "tenue" }, `subida ${fmtFecha(a.version_creado)}`),
      h("span", null, `aprobada por ${a.quien} · ${fmtFecha(a.creado)}`),
      a.nota ? h("span", { class: "aprob-nota" }, `«${a.nota}»`) : null,
      a.version_id && S.datos.versiones.some((x) => x.id === a.version_id) ? null : h("span", { class: "error" }, "(esa versión ya no está en Ferro)"),
      h("button", { class: "enlace", onclick: async () => { await api("retirar_aprobacion", { id: a.id }); S.datos.aprobaciones = S.datos.aprobaciones.filter((x) => x.id !== a.id); pintarAprobacion(); pintarVersiones(); } }, "retirar"))));
  }
  $("#tr-aprobar").addEventListener("click", async () => {
    const c = cancion(S.vista), v = versionSel(S.vista);
    if (!c || !v) return;
    const ya = S.datos.aprobadasDe(c.id).find((a) => a.version_id === v.id);
    try {
      if (ya) {
        const r = await pedir("¿Retirar «se imprime»?", [], `Dejarás de dar «${v.etiqueta}» de «${c.nombre}» como versión final.`, { ok: "Retirar" });
        if (!r) return;
        await api("retirar_aprobacion_cliente", { id: ya.id });
        S.datos.aprobaciones = S.datos.aprobaciones.filter((x) => x.id !== ya.id);
        estado("Aprobación retirada");
      } else {
        const otra = S.datos.aprobadasDe(c.id)[0];
        const r = await pedir("Se imprime", [{ n: "nota", e: "Nota para el estudio (opcional)", t: "textarea" }],
          `Confirmas que «${v.etiqueta}» (${v.archivo}) es la versión final de «${c.nombre}».` + (otra ? ` Sustituye a tu aprobación de «${otra.etiqueta}».` : ""), { ok: "Se imprime" });
        if (!r) return;
        const { aprobacion } = await api("aprobar_cliente", { version_id: v.id, nota: r.nota || undefined, autor: firma() || undefined });
        S.datos.aprobaciones = [aprobacion, ...S.datos.aprobaciones.filter((x) => x.cancion_id !== c.id)];
        estado(`«${v.etiqueta}» se imprime. El estudio ya lo sabe.`);
      }
      pintarAprobacion(); pintarVersiones();
    } catch (e) { estado(e.message, true); }
  });

  // ---------- forma de onda ----------
  // Colores de la onda según el tema (variables --onda-* del CSS).
  const COL = {};
  function leerColores() {
    const cs = getComputedStyle(document.documentElement);
    COL.base = cs.getPropertyValue("--onda-base").trim() || "rgba(244,241,234,0.38)";
    COL.lleno = cs.getPropertyValue("--onda-lleno").trim() || "#00B3A4";
    COL.plano = cs.getPropertyValue("--onda-plano").trim() || "rgba(244,241,234,0.2)";
  }
  leerColores();
  function pintarSelectorTema() {
    const t = window.ferroTema ? window.ferroTema.actual() : "dark";
    document.querySelectorAll(".selector-tema button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tema === t)));
  }
  document.querySelectorAll(".selector-tema button").forEach((b) => b.addEventListener("click", () => window.ferroTema && window.ferroTema.poner(b.dataset.tema)));
  document.addEventListener("ferro:tema", () => {
    leerColores(); pintarSelectorTema();
    if (S.vista) dibujarTrack(); else if (S.datos) pintarLista();
  });
  pintarSelectorTema();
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

  function dibujarTrack() {
    if (!S.vista) return;
    const onda = $("#onda-track");
    const v = versionSel(S.vista);
    const w = onda.clientWidth, alto = onda.clientHeight;
    if (!w) return;
    dibujarOnda(onda.querySelector(".base"), v?.picos, COL.base, w, alto);
    dibujarOnda(onda.querySelector(".lleno"), v?.picos, COL.lleno, w, alto);
    pintarMarcas();
    actualizarCabezal();
  }

  $("#onda-track").addEventListener("click", (ev) => {
    if (ev.target.closest(".marca-com")) return;
    const onda = $("#onda-track"), r = onda.getBoundingClientRect();
    const v = versionSel(S.vista);
    if (!v) return;
    saltar(((ev.clientX - r.left) / r.width) * (v.duracion || audioDe(v).duration || 0));
  });

  function iniciales(nombre) {
    const p = String(nombre || "?").replace(/[[\]()]/g, " ").trim().split(/\s+/).filter(Boolean);
    return ((p[0]?.[0] || "?") + (p.length > 1 ? p[p.length - 1][0] : p[0]?.[1] || "")).toUpperCase();
  }

  function pintarMarcas() {
    const cont = $("#onda-track .marcas");
    cont.replaceChildren();
    const v = versionSel(S.vista);
    if (!v) return;
    const dur = v.duracion || audioDe(v).duration || 0;
    if (!dur) return;
    for (const c of S.datos.comentarios.filter((x) => x.version_id === v.id)) {
      const puede = S.modo === "dueno" || c.mio;
      const b = h("button", {
        class: "marca-com" + (c.es_dueno ? " dueno" : "") + (c.resuelto ? " resuelto" : "") + (c.privado ? " privado" : "") + (puede ? " movible" : ""),
        style: `left:${Math.min(100, (c.t / dur) * 100)}%`,
        title: `${fmtT(c.t, false)} · ${c.autor}: ${c.texto}` + (puede ? "\n(arrástralo para ajustar el punto)" : ""),
        onclick: () => { if (b._arrastrado) { b._arrastrado = false; return; } saltar(c.t); resaltar(c.id); },
      }, iniciales(c.autor));
      if (puede) arrastrarMarca(b, c, dur, cont);
      cont.append(b);
    }
  }

  // Arrastrar un marcador (propio, o cualquiera si eres el estudio) para ajustar su punto. Al soltar se guarda.
  function arrastrarMarca(b, c, dur, cont) {
    let x0 = 0, activo = false, t = c.t;
    b.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      x0 = ev.clientX; activo = false;
      b.setPointerCapture(ev.pointerId);
    });
    b.addEventListener("pointermove", (ev) => {
      if (!b.hasPointerCapture(ev.pointerId)) return;
      if (!activo && Math.abs(ev.clientX - x0) < 4) return; // umbral: un clic normal no mueve
      activo = true;
      const r = cont.getBoundingClientRect();
      t = Math.round(Math.max(0, Math.min(dur, ((ev.clientX - r.left) / r.width) * dur)) * 10) / 10;
      b.style.left = `${(t / dur) * 100}%`;
      b.dataset.t = fmtT(t);
      b.classList.add("arrastrando");
    });
    const soltar = async (ev) => {
      if (!b.hasPointerCapture(ev.pointerId)) return;
      b.releasePointerCapture(ev.pointerId);
      b.classList.remove("arrastrando");
      if (!activo) return;
      b._arrastrado = true; activo = false;
      if (Math.abs(t - c.t) < 0.05) return;
      const antes = c.t;
      c.t = t; // se ve al momento; si falla se deshace
      pintarComentarios(); resaltar(c.id);
      try {
        const { comentario } = await api(S.modo === "cliente" ? "editar_comentario_cliente" : "editar_comentario", { id: c.id, t });
        Object.assign(c, comentario);
        estado(`Marcador movido a ${fmtT(t)}`);
      } catch (e) { c.t = antes; estado(e.message, true); }
      pintarComentarios(); pintarMarcas();
    };
    b.addEventListener("pointerup", soltar);
    b.addEventListener("pointercancel", soltar);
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
      a.addEventListener("loadedmetadata", () => { if (!v.duracion) { v.duracion = a.duration; if (S.vista === v.cancion_id) pintarMarcas(); } });
      a.addEventListener("ended", () => { finEscucha(v.id); if (sonando === v.id) { sonando = null; actualizarTransporte(); } });
      a.addEventListener("error", () => { if (a.src && sonando === v.id) { estado("El enlace de audio caducó, recargando…", true); recargarDatos(); } });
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

  // ---------- escuchas del cliente (estadísticas para el estudio) ----------
  // Una escucha cuenta a los 20 s sonando de una versión; se actualiza cada 15 s y al pausar.
  // Al llegar al final se cierra (completa) y la siguiente vuelta cuenta como otra escucha.
  const esDelEstudio = localStorage.getItem("ent.dueno") === "1";
  let origenP = null;
  function origenCliente() {
    if (origenP) return origenP;
    const ua = navigator.userAgent;
    const dispositivo = /iPad|Tablet/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "tablet"
      : /Mobi|Android|iPhone|iPod/i.test(ua) ? "movil" : "ordenador";
    const nav = navigator.brave ? "Brave" : /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox"
      : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "otro";
    const so = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
    const base = { dispositivo, navegador: [nav, so].filter(Boolean).join(" · ") };
    if (!CFG.enlaces) return (origenP = Promise.resolve(base));
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 1500);
    origenP = fetch(CFG.enlaces + "/geo", { signal: ctl.signal, credentials: "omit" })
      .then((r) => r.json()).then((g) => ({ ...base, pais: g.pais || null, ciudad: g.ciudad || null }))
      .catch(() => base);
    return origenP;
  }
  const escuchas = new Map(); // versionId → { id, segundos, hasta, creada, enviada }
  let tickPrevio = 0, sonabaPrevio = null;
  async function enviarEscucha(vid, e, completa = false, alSalir = false) {
    if (!e.creada) return;
    e.enviada = performance.now();
    const cuerpo = JSON.stringify({ accion: "escucha_cliente", token: S.token, clave: S.claveCliente, id: e.id, version_id: vid,
      segundos: Math.round(e.segundos * 10) / 10, hasta: Math.round(e.hasta * 10) / 10, completa, origen: await origenCliente() });
    // text/plain: sin preflight, y keepalive deja salir el último envío al cerrar la pestaña
    fetch(CFG.funcion, { method: "POST", body: cuerpo, headers: { "content-type": "text/plain" }, keepalive: alSalir, credentials: "omit", referrerPolicy: "no-referrer" }).catch(() => {});
  }
  function finEscucha(vid) {
    const e = escuchas.get(vid);
    if (!e) return;
    escuchas.delete(vid);
    // «completa» solo si de verdad sonó casi toda (saltar al final no cuenta)
    const dur = audios.get(vid)?.duration || 0;
    if (S.modo === "cliente") enviarEscucha(vid, e, dur > 0 && e.segundos >= dur * 0.8);
  }
  setInterval(() => {
    const ahora = performance.now(), dt = Math.min(2, (ahora - (tickPrevio || ahora)) / 1000);
    tickPrevio = ahora;
    if (S.modo !== "cliente" || esDelEstudio || !S.datos) return;
    const a = sonando && audios.get(sonando);
    const suena = a && !a.paused ? sonando : null;
    if (sonabaPrevio && sonabaPrevio !== suena && escuchas.get(sonabaPrevio)?.creada) enviarEscucha(sonabaPrevio, escuchas.get(sonabaPrevio)); // pausa o cambio de versión
    sonabaPrevio = suena;
    if (!suena) return;
    let e = escuchas.get(suena);
    if (!e) escuchas.set(suena, (e = { id: crypto.randomUUID(), segundos: 0, hasta: 0, creada: false, enviada: 0 }));
    e.segundos += dt;
    e.hasta = Math.max(e.hasta, a.currentTime || 0);
    if (!e.creada && e.segundos >= 20) { e.creada = true; enviarEscucha(suena, e); }
    else if (e.creada && ahora - e.enviada > 15000) enviarEscucha(suena, e);
  }, 1000);
  addEventListener("pagehide", () => { for (const [vid, e] of escuchas) if (e.creada) enviarEscucha(vid, e, false, true); });

  // Lado del estudio: escuchas de una canción (cuenta por versión y lista).
  const lugar = (x) => [x.ciudad, x.pais].filter(Boolean).join(", ");
  const DISP = { movil: "móvil", tablet: "tableta", ordenador: "ordenador" };
  function filaEscucha(x, conCancion) {
    const dur = x.duracion || 0;
    const parte = x.completa ? "completa" : dur ? `${fmtT(x.hasta, false)} de ${fmtT(dur, false)}` : fmtT(x.hasta, false);
    return h("li", { class: "esc" + (x.completa ? " completa" : ""), onclick: conCancion ? () => (location.hash = `#/p/${x.proyecto_id}/t/${x.cancion_id}`) : null },
      h("span", { class: "avatar chico" }, iniciales(x.quien || "?")),
      h("b", null, x.quien || "Sin nombre"),
      h("span", { class: "chip-v" }, x.version),
      conCancion ? h("span", { class: "esc-donde" }, `${x.proyecto} / ${x.cancion}`) : null,
      h("span", { class: "esc-parte", title: `Sonó ${fmtT(x.segundos, false)} en total` }, parte),
      h("span", { class: "esc-lugar" }, [lugar(x), DISP[x.dispositivo]].filter(Boolean).join(" · ") || "—"),
      h("span", { class: "cuando" }, fmtFecha(x.inicio)));
  }
  async function cargarEscuchas(cid) {
    if (S.esc?.cancion_id !== cid) S.esc = null;
    try {
      const r = await api("estadisticas", { cancion_id: cid });
      if (S.vista !== cid) return;
      S.esc = { cancion_id: cid, escuchas: r.escuchas };
      pintarVersiones();
      pintarEscuchas();
    } catch { /* las estadísticas no son críticas */ }
  }
  function pintarEscuchas() {
    const caja = $("#tr-escuchas");
    const lista = S.esc?.escuchas || [];
    caja.hidden = S.modo !== "dueno";
    const clientes = new Set(lista.map((x) => x.enlace_id)).size;
    caja.replaceChildren(
      h("div", { class: "lista-cab" }, h("span", null, lista.length ? `${lista.length} ${lista.length === 1 ? "escucha" : "escuchas"} · ${clientes} ${clientes === 1 ? "enlace" : "enlaces"} · ${lista.filter((x) => x.completa).length} completas` : "Escuchas")),
      lista.length ? h("ol", { class: "lista-esc" }, lista.slice(0, 60).map((x) => filaEscucha(x, false)))
        : h("p", { class: "vacio-mini" }, "Aún nadie ha escuchado esta canción desde un enlace (cuenta a partir de 20 s sonando)."));
  }
  // Detalle de un enlace: visitas (desde dónde se abrió) y escuchas.
  async function datosEnlace(e) {
    let r;
    try { r = await api("estadisticas", { enlace_id: e.id }); } catch (err) { return estado(err.message, true); }
    const vis = r.visitas.length ? h("ol", { class: "lista-esc" }, r.visitas.map((v) => h("li", { class: "esc" },
      h("span", { class: "esc-lugar" }, lugar(v) || "lugar desconocido"), h("span", { class: "esc-parte" }, [DISP[v.dispositivo], v.navegador].filter(Boolean).join(" · ")), h("span", { class: "cuando" }, fmtFecha(v.creado)))))
      : h("p", { class: "vacio-mini" }, "Sin visitas registradas todavía.");
    const esc = r.escuchas.length ? h("ol", { class: "lista-esc" }, r.escuchas.map((x) => filaEscucha(x, true))) : h("p", { class: "vacio-mini" }, "Sin escuchas todavía.");
    $("#dlg-cancelar").hidden = true;
    await pedir(`Enlace «${e.nombre || "sin nombre"}»`, [], `${ALCANCE[e.alcance]} · ${e.destino || ""} · ${e.visitas || 0} visitas`, {
      ok: "Cerrar", antes: h("div", { class: "dlg-datos" }, h("h4", null, `Visitas (${r.visitas.length})`), vis, h("h4", null, `Escuchas (${r.escuchas.length})`), esc),
    });
    $("#dlg-cancelar").hidden = false;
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
    if (S.vista) pintarVersiones();
    estado(S.igualar ? "Nivel igualado entre versiones" : "Nivel original");
    actualizarTransporte();
  }
  function alternarAB() {
    const cid = S.activa, p = S.prev[cid];
    if (cid && p && S.datos.versiones.some((x) => x.id === p)) elegirVersion(cid, p);
  }

  // Canción cargada en el transporte (la que se ve, o la última que sonó si estás en la lista).
  function activar(cid) {
    if (S.activa === cid) return;
    if (sonando) { audioActual()?.pause(); sonando = null; }
    S.activa = cid;
    // precarga de todas las versiones para cambiar sin cortes
    S.datos.versionesDe(cid).forEach((v) => { audioDe(v).preload = "auto"; });
    actualizarTransporte();
  }

  function audioActual() { const v = versionSel(S.activa); return v ? audioDe(v) : null; }

  // Cambia de versión manteniendo el punto exacto y, si sonaba, sigue sonando.
  // Si se pulsa la versión que ya está elegida, hace play/pausa.
  function elegirVersion(cid, vid, clicFila) {
    if (S.sel[cid] === vid) { if (clicFila) { activar(cid); alternar(); } return; }
    const viejo = versionSel(cid);
    const t = viejo && audios.has(viejo.id) ? audioDe(viejo).currentTime : 0;
    const seguia = sonando && sonando === viejo?.id;
    if (viejo) { audioDe(viejo).pause(); S.prev[cid] = viejo.id; }
    S.sel[cid] = vid;
    activar(cid);
    const nuevo = versionSel(cid);
    const a = audioDe(nuevo);
    a.preload = "auto";
    const fijar = () => { try { a.currentTime = Math.min(t, Math.max(0, (a.duration || nuevo.duracion || t) - 0.05)); } catch { /* aún sin datos */ } };
    if (a.readyState >= 1) fijar(); else a.addEventListener("loadedmetadata", fijar, { once: true });
    if (seguia || clicFila) { sonando = nuevo.id; ctxAudio?.resume(); a.play().catch((e) => { if (e.name !== "AbortError" && sonando === nuevo.id) { sonando = null; actualizarTransporte(); } }); bucle(); } else sonando = null;
    if (S.vista === cid) { marcarVersiones(); dibujarTrack(); pintarComentarios(); pintarAprobacion(); }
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
      a.play().catch((e) => { if (e.name === "AbortError" || sonando !== v.id) return; sonando = null; estado("No se pudo reproducir: " + e.message, true); actualizarTransporte(); });
      bucle();
    }
    actualizarTransporte();
  }

  function saltar(t) {
    const v = versionSel(S.activa);
    if (!v) return;
    const a = audioDe(v);
    const fijar = () => { a.currentTime = Math.max(0, Math.min(t, (a.duration || v.duracion || t))); actualizarCabezal(); actualizarTransporte(); };
    if (a.readyState >= 1) fijar(); else { a.preload = "auto"; a.addEventListener("loadedmetadata", fijar, { once: true }); a.load(); }
  }

  function pararTodo() { for (const a of audios.values()) a.pause(); audios.clear(); ganancias.clear(); sonando = null; cancelAnimationFrame(raf); }

  function bucle() {
    cancelAnimationFrame(raf);
    const paso = () => {
      actualizarCabezal();
      actualizarReloj();
      if (sonando) raf = requestAnimationFrame(paso);
    };
    raf = requestAnimationFrame(paso);
  }

  function actualizarCabezal() {
    if (!S.vista || S.vista !== S.activa) return;
    const onda = $("#onda-track");
    const v = versionSel(S.vista);
    if (!v) { onda.querySelector(".progreso").style.width = "0"; onda.querySelector(".cabezal").hidden = true; return; }
    const a = audios.get(v.id);
    const dur = v.duracion || a?.duration || 0;
    const p = dur && a ? Math.min(1, a.currentTime / dur) : 0;
    onda.querySelector(".progreso").style.width = p * 100 + "%";
    const cab = onda.querySelector(".cabezal");
    cab.style.left = p * 100 + "%";
    cab.hidden = false;
  }

  function tiempoActual() { return audioActual()?.currentTime || 0; }

  function actualizarReloj() {
    const v = versionSel(S.activa);
    const a = v ? audios.get(v.id) : null;
    $("#t-tiempo").textContent = fmtT(a?.currentTime || 0);
    $("#t-total").textContent = "/ " + fmtT(v?.duracion || a?.duration || 0);
    if (S.tFijo == null) $("#c-tiempo-txt").textContent = fmtT(a?.currentTime || 0, false);
  }

  function actualizarTransporte() {
    const c = cancion(S.activa);
    const v = c ? versionSel(c.id) : null;
    $("#t-cancion").textContent = c ? c.nombre : "—";
    $("#t-version").textContent = v ? v.etiqueta + (v.tipo === "referencia" ? " · referencia" : "") : "";
    $("#t-igualar").classList.toggle("on", S.igualar);
    $("#t-ab").disabled = !(c && S.prev[c.id] && S.datos.versiones.some((x) => x.id === S.prev[c.id]));
    $("#t-play").classList.toggle("on", !!sonando);
    document.querySelectorAll(".fila-cancion").forEach((f) => f.classList.toggle("suena", !!sonando && f.dataset.id === S.activa));
    if (S.vista) marcarVersiones();
    actualizarReloj();
    actualizarCabezal();
  }

  $("#t-play").addEventListener("click", alternar);
  $("#t-ab").addEventListener("click", alternarAB);
  $("#t-igualar").addEventListener("click", alternarIgualar);
  $("#t-atras").addEventListener("click", () => saltar(tiempoActual() - 5));
  $("#t-adelante").addEventListener("click", () => saltar(tiempoActual() + 5));

  // ↑ ↓ cambian de versión dentro de la canción (sin perder el punto)
  function versionVecina(paso) {
    if (!S.vista) return;
    const vs = S.datos.versionesDe(S.vista).slice().reverse();
    const i = vs.findIndex((v) => v.id === S.sel[S.vista]);
    const j = Math.max(0, Math.min(vs.length - 1, i + paso));
    if (vs[j]) elegirVersion(S.vista, vs[j].id);
  }

  document.addEventListener("keydown", (ev) => {
    if (ev.target.closest("input,textarea,select,dialog") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (!S.datos || $("#vista-panel").hidden) return;
    if (ev.code === "Space") { ev.preventDefault(); if (!S.activa && S.vista) activar(S.vista); alternar(); }
    else if (ev.key === "ArrowLeft") saltar(tiempoActual() - 5);
    else if (ev.key === "ArrowRight") saltar(tiempoActual() + 5);
    else if (ev.key === "ArrowDown") { ev.preventDefault(); versionVecina(1); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); versionVecina(-1); }
    else if (/^[1-9]$/.test(ev.key) && S.vista) {
      const v = S.datos.versionesDe(S.vista).slice().reverse()[Number(ev.key) - 1];
      if (v) elegirVersion(S.vista, v.id);
    } else if ((ev.key === "c" || ev.key === "C") && S.vista) { ev.preventDefault(); $("#c-texto").focus(); }
    else if (ev.key === "a" || ev.key === "A") alternarAB();
    else if (ev.key === "l" || ev.key === "L") alternarIgualar();
  });

  // ---------- firma (quién comenta) ----------
  // Dueño: su nombre, pedido una vez. Cliente: el nombre del enlace; si el enlace no tiene, lo pide una vez.
  function firma() {
    if (S.modo === "cliente") return S.datos?.enlace?.nombre || localStorage.getItem("ent.autor." + S.token) || "";
    return localStorage.getItem("ent.firma") || "";
  }
  const firmaFija = () => S.modo === "cliente" && !!S.datos?.enlace?.nombre;
  async function pedirFirma() {
    const r = await pedir("¿Con qué nombre comentas?", [{ n: "nombre", e: "Tu nombre (se guarda en este navegador)", v: firma(), req: true, ph: S.modo === "cliente" ? "Ej. Laura" : "osc[AV]lab" }]);
    if (!r) return "";
    const n = r.nombre.slice(0, 60);
    localStorage.setItem(S.modo === "cliente" ? "ent.autor." + S.token : "ent.firma", n);
    pintarEscribir();
    return n;
  }

  function pintarEscribir() {
    const d = S.datos, v = versionSel(S.vista);
    $("#form-comentar").hidden = !v || (S.modo === "cliente" && d.enlace && !d.enlace.permite_comentar);
    const f = firma(), cont = $("#c-firma");
    cont.replaceChildren(
      h("span", { class: "avatar chico" + (S.modo === "dueno" ? " dueno" : "") }, iniciales(f || "?")),
      f ? h("span", null, f) : h("span", { class: "tenue" }, "sin nombre"),
      ...(firmaFija() ? [] : [h("button", { type: "button", class: "enlace", onclick: pedirFirma }, f ? "cambiar" : "poner nombre")]));
    $("#c-tiempo").classList.toggle("fijo", S.tFijo != null);
    $("#c-tiempo-txt").textContent = fmtT(S.tFijo ?? tiempoActual(), false);
  }

  // ---------- comentarios ----------
  $("#c-todas").addEventListener("change", (ev) => { S.todas = ev.target.checked; pintarComentarios(); });
  $("#c-buscar").addEventListener("input", () => pintarComentarios());
  $("#c-orden").addEventListener("click", () => {
    S.orden = S.orden === "tiempo" ? "reciente" : "tiempo";
    $("#c-orden").textContent = S.orden === "tiempo" ? "por tiempo" : "más recientes";
    pintarComentarios();
  });
  // Chip de tiempo: pulsarlo fija el punto actual (vuelve a pulsar para soltarlo).
  $("#c-tiempo").addEventListener("click", () => {
    S.tFijo = S.tFijo == null ? tiempoActual() : null;
    pintarEscribir();
    $("#c-texto").focus();
  });
  $("#c-texto").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $("#form-comentar").requestSubmit(); }
    else if (ev.key === "Escape") { ev.target.blur(); }
  });

  $("#form-comentar").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const v = versionSel(S.vista);
    const texto = $("#c-texto").value.trim();
    if (!v || !texto) return;
    const t = S.tFijo ?? (S.activa === S.vista ? tiempoActual() : 0); // Enter = el punto que suena ahora
    let autor = firma();
    if (!autor) autor = await pedirFirma();
    if (!autor) return;
    try {
      const datos = { version_id: v.id, t, texto, autor };
      const r = S.modo === "cliente" ? await api("comentar_cliente", datos) : await api("comentar", { ...datos, privado: $("#c-privado").checked });
      S.datos.comentarios.push(r.comentario);
      $("#c-texto").value = "";
      S.tFijo = null;
      pintarEscribir(); pintarComentarios(); pintarMarcas();
      resaltar(r.comentario.id);
    } catch (e) { estado(e.message, true); }
  });

  function pintarComentarios() {
    const d = S.datos, lista = $("#c-lista");
    lista.replaceChildren();
    if (!d || !S.vista) return;
    const v = versionSel(S.vista);
    const vs = d.versionesDe(S.vista);
    const ids = S.todas ? vs.map((x) => x.id) : v ? [v.id] : [];
    const q = $("#c-buscar").value.trim().toLowerCase();
    let coms = d.comentarios.filter((x) => ids.includes(x.version_id));
    const total = coms.length;
    if (q) coms = coms.filter((x) => (x.texto + " " + x.autor).toLowerCase().includes(q));
    coms.sort(S.orden === "reciente" ? (a, b) => b.creado.localeCompare(a.creado) : (a, b) => a.t - b.t || a.creado.localeCompare(b.creado));
    $("#c-cuenta").textContent = total ? `${total} ${total === 1 ? "comentario" : "comentarios"}` + (q ? ` · ${coms.length} con «${q}»` : "") : "";
    if (!coms.length) lista.append(h("li", { class: "vacio-mini" }, q ? "Nada coincide." : v ? "Sin comentarios en esta versión. Escribe arriba mientras suena y pulsa Enter: se guarda en ese punto." : ""));
    for (const x of coms) {
      const ver = vs.find((y) => y.id === x.version_id);
      const puedeEditar = S.modo === "dueno" || x.mio;
      lista.append(h("li", { class: "com" + (x.es_dueno ? " dueno" : "") + (x.resuelto ? " resuelto" : "") + (x.privado ? " privado" : ""), dataset: { id: x.id } },
        h("span", { class: "avatar" + (x.es_dueno ? " dueno" : "") }, iniciales(x.autor)),
        h("div", { class: "cuerpo" },
          h("div", { class: "quien" },
            h("b", null, x.autor),
            h("button", { class: "chip-tiempo", title: "Ir a este punto", onclick: () => irA(x) }, h("span", { class: "reloj" }), fmtT(x.t, false)),
            S.todas && ver ? h("span", { class: "chip-v tipo-" + ver.tipo }, ver.etiqueta) : null,
            x.privado ? h("span", { class: "chip-v" }, "interna") : null,
            x.resuelto ? h("span", { class: "chip-v hecho" }, "hecho") : null,
            h("span", { class: "cuando" }, fmtFecha(x.creado))),
          h("p", null, x.texto),
          h("div", { class: "acc" },
            S.modo === "dueno" ? h("button", { class: "enlace", onclick: () => resolverCom(x) }, x.resuelto ? "reabrir" : "hecho") : null,
            puedeEditar ? h("button", { class: "enlace", onclick: () => editarCom(x) }, "editar") : null,
            puedeEditar ? h("button", { class: "enlace", onclick: () => borrarCom(x) }, "borrar") : null))));
    }
  }

  function irA(x) {
    if (x.version_id !== S.sel[S.vista]) elegirVersion(S.vista, x.version_id);
    if (S.activa !== S.vista) activar(S.vista);
    saltar(x.t);
  }

  function resaltar(id) {
    const li = document.querySelector(`.com[data-id="${id}"]`);
    if (!li) return;
    li.scrollIntoView({ block: "nearest", behavior: "smooth" });
    li.classList.add("resaltado"); setTimeout(() => li.classList.remove("resaltado"), 1500);
  }

  function leerTiempo(s) {
    s = String(s || "").trim().replace(",", ".");
    if (!s) return null;
    const p = s.split(":").map(Number);
    if (p.some((n) => !Number.isFinite(n) || n < 0)) return null;
    return p.reduce((a, n) => a * 60 + n, 0);
  }

  async function editarCom(x) {
    const ahora = tiempoActual();
    const r = await pedir("Editar comentario", [
      { n: "texto", e: "Comentario", t: "textarea", v: x.texto, req: true },
      { n: "tiempo", e: "Punto (min:seg)", v: fmtT(x.t) },
      { n: "ahora", e: `Moverlo al punto que suena ahora (${fmtT(ahora)})`, t: "checkbox" },
    ]);
    if (!r) return;
    const t = r.ahora ? ahora : leerTiempo(r.tiempo);
    if (t == null) return estado("El punto no se entiende: usa min:seg, por ejemplo 1:23.5", true);
    try {
      const datos = { id: x.id, texto: r.texto, t };
      const { comentario } = await api(S.modo === "cliente" ? "editar_comentario_cliente" : "editar_comentario", datos);
      Object.assign(x, comentario);
      pintarComentarios(); pintarMarcas(); resaltar(x.id);
    } catch (e) { estado(e.message, true); }
  }
  async function resolverCom(x) {
    try { await api("resolver", { id: x.id, resuelto: !x.resuelto }); x.resuelto = !x.resuelto; pintarComentarios(); pintarMarcas(); }
    catch (e) { estado(e.message, true); }
  }
  async function borrarCom(x) {
    try {
      if (S.modo === "cliente") await api("borrar_comentario_cliente", { id: x.id });
      else await api("borrar", { tipo: "comentario", id: x.id });
      S.datos.comentarios = S.datos.comentarios.filter((y) => y.id !== x.id);
      pintarComentarios(); pintarMarcas();
    } catch (e) { estado(e.message, true); }
  }

  // sondeo de comentarios nuevos cada 20 s mientras la pestaña está visible
  setInterval(async () => {
    if (!S.datos || document.visibilityState !== "visible" || $("#vista-panel").hidden) return;
    try {
      const r = S.modo === "cliente" ? await api("comentarios_cliente") : await api("comentarios", { proyecto_id: S.proyectoId });
      const firmaDe = (cs) => cs.map((c) => `${c.id}:${c.resuelto}:${c.t}:${c.texto.length}`).sort().join("|");
      if (firmaDe(r.comentarios) !== firmaDe(S.datos.comentarios)) {
        S.datos.comentarios = r.comentarios;
        if (S.vista) { pintarComentarios(); pintarMarcas(); } else pintarLista();
      }
    } catch { /* silencio: se reintenta */ }
  }, 20000);

  // ---------- canciones y versiones (dueño) ----------
  $("#btn-nueva-cancion").addEventListener("click", async () => {
    const v = await pedir("Nueva canción", [{ n: "nombre", e: "Nombre", req: true }]);
    if (!v) return;
    const { fila } = await api("crear", { tipo: "cancion", datos: { ...v, proyecto_id: S.proyectoId, orden: S.datos.canciones.length } });
    await recargarDatos();
    if (fila?.id) location.hash = `${base()}/t/${fila.id}`;
  });
  $("#btn-subir-audios").addEventListener("change", (ev) => { const fs = [...ev.target.files]; ev.target.value = ""; if (fs.length) crearDesdeArchivos(fs); });
  $("#tr-editar").addEventListener("click", () => editarCancion(cancion(S.vista)));

  async function editarCancion(c) {
    const v = await pedir("Editar canción", [
      { n: "nombre", e: "Nombre", v: c.nombre, req: true },
      { n: "orden", e: "Orden en la lista", t: "number", v: c.orden },
      { n: "borrar", e: "Borrar la canción y todas sus versiones", t: "checkbox" },
    ]);
    if (!v) return;
    if (v.borrar) { await api("borrar", { tipo: "cancion", id: c.id }); location.hash = base(); }
    else { delete v.borrar; await api("editar", { tipo: "cancion", id: c.id, datos: v }); }
    await recargarDatos();
  }

  async function editarVersion(v) {
    const r = await pedir("Editar versión", [
      { n: "etiqueta", e: "Nombre de la versión", v: v.etiqueta, req: true },
      { n: "tipo", e: "Tipo", t: "select", v: v.tipo, op: [["version", "Versión (v1, v2…)"], ["referencia", `Referencia (${REFERENCIA[S.datos.proyecto.servicio] || "maqueta / rough mix"})`]] },
      { n: "notas", e: "Notas de la versión", t: "textarea", v: v.notas },
      { n: "borrar", e: "Borrar esta versión y su audio", t: "checkbox" },
    ], v.archivo);
    if (!r) return;
    if (r.borrar) await api("borrar", { tipo: "version", id: v.id });
    else { delete r.borrar; await api("editar", { tipo: "version", id: v.id, datos: r }); }
    await recargarDatos();
  }

  // ---------- exportar marcas (por tiempo real, sin tempo) ----------
  const nombreArchivo = (s) => s.replace(/[^\p{L}\p{N} _.-]+/gu, "").trim().slice(0, 80) || "cancion";
  const FORMATOS = {
    txt: "Lista de texto (h:mm:ss.mmm)",
    audacity: "Etiquetas de Audacity (.txt)",
    csv: "Hoja CSV (tiempo, segundos, SMPTE 25 fps)",
    midi: "MIDI para Live (a 120 BPM fijos: pon el set a 120 y el audio sin Warp)",
  };
  $("#tr-exportar").addEventListener("click", async () => {
    const c = cancion(S.vista);
    const v = versionSel(c.id);
    const r = await pedir("Exportar marcas", [
      { n: "formato", e: "Formato", t: "select", v: localStorage.getItem("ent.formato") || "txt", op: Object.entries(FORMATOS) },
      { n: "todas", e: "Incluir comentarios de todas las versiones (si no, solo " + (v?.etiqueta || "la elegida") + ")", t: "checkbox", v: false },
    ], "Las marcas van en minutos y segundos reales, así sirven para temas sin tempo fijo.", { ok: "Descargar" });
    if (!r) return;
    localStorage.setItem("ent.formato", r.formato);
    const vs = S.datos.versionesDe(c.id);
    const etq = new Map(vs.map((x) => [x.id, x]));
    const coms = S.datos.comentarios
      .filter((x) => (r.todas ? etq.has(x.version_id) : x.version_id === v?.id))
      .sort((a, b) => a.t - b.t)
      .map((x) => ({ ...x, etiquetaVersion: etq.get(x.version_id)?.etiqueta }));
    if (!coms.length) return estado("No hay comentarios que exportar", true);
    const nom = `${nombreArchivo(c.nombre)} - marcas ${r.todas ? "todas" : nombreArchivo(v.etiqueta)}`;
    const linea = (x) => `${r.todas ? "[" + x.etiquetaVersion + "] " : ""}${x.autor}: ${x.texto}`.replace(/\s+/g, " ");
    if (r.formato === "txt") {
      const txt = [`${c.nombre} · ${r.todas ? "todas las versiones" : v.etiqueta}`, ""].concat(coms.map((x) => `${Exportar.hms(x.t)}  ${linea(x)}${x.resuelto ? "  (hecho)" : ""}`)).join("\n");
      Exportar.descargar(nom + ".txt", txt + "\n", "text/plain;charset=utf-8");
    } else if (r.formato === "audacity") {
      const txt = coms.map((x) => `${x.t.toFixed(6)}\t${x.t.toFixed(6)}\t${linea(x)}`).join("\n");
      Exportar.descargar(nom + " (Audacity).txt", txt + "\n", "text/plain;charset=utf-8");
    } else if (r.formato === "csv") {
      const filas = [["Tiempo", "Segundos", "SMPTE 25 fps", "Versión", "Autor", "Comentario", "Estado", "Fecha"]];
      coms.forEach((x) => filas.push([Exportar.hms(x.t), x.t.toFixed(3), Exportar.smpte(x.t, 25), x.etiquetaVersion, x.autor, x.texto, x.resuelto ? "hecho" : "pendiente", new Date(x.creado).toISOString()]));
      Exportar.descargar(nom + ".csv", Exportar.csv(filas), "text/csv;charset=utf-8");
    } else {
      const bytes = Exportar.midiCancion({ nombre: c.nombre }, r.todas ? vs : [v], coms);
      Exportar.descargar(nom + ".mid", bytes, "audio/midi");
    }
  });

  const MIME_EXT = { wav: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff", flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg" };

  const mimeDe = (archivo) => { const ext = (archivo.name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase(); return MIME_EXT[ext] || archivo.type || ""; };
  const esAudio = (archivo) => mimeDe(archivo).startsWith("audio/");
  const audiosDe = (lista) => [...(lista || [])].filter(esAudio).sort((a, b) => a.name.localeCompare(b.name, "es", { numeric: true }));

  // Nombre de canción a partir del archivo: «02_Grieta_mix_v3.wav» → «Grieta»
  function nombreDesdeArchivo(n) {
    let s = n.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ");
    s = s.replace(/^\s*\d{1,3}\s*[-.)]?\s+/, "");
    s = s.replace(/[\s-]+(v\d+|ver\s*\d+|version\s*\d+|mix|master|máster|mst|rough|maqueta|demo|final|bounce|print|\d{2,4}(bpm)?|\d{6,8})\b.*$/i, "");
    return s.trim() || n;
  }

  async function prepararLimites() {
    if (!S.limites) S.limites = await api("limites").catch(() => ({ maxMB: CFG.maxMB }));
  }

  // Sube un archivo a una canción (sin recargar la vista). meta: {tipo, etiqueta, notas}
  async function subirArchivo(c, archivo, meta, rotulo = "") {
    const mime = mimeDe(archivo);
    if (archivo.size > S.limites.maxMB * 1048576) throw new Error(`${archivo.name} pasa del máximo de ${S.limites.maxMB} MB por archivo.`);
    estado(`${rotulo}Analizando ${archivo.name}…`);
    const { picos, duracion, lufs, pico_db } = await analizar(archivo);
    const prep = await api("preparar_subida", { cancion_id: c.id, archivo: archivo.name, mime, bytes: archivo.size });
    await subirPut(prep.url, archivo, mime, (p) => { estado(`${rotulo}Subiendo ${archivo.name} · ${Math.round(p * 100)} %`); APP?.progreso(Math.min(0.999, p)); }, prep.almacen);
    await api("confirmar_version", { cancion_id: c.id, ruta: prep.ruta, almacen: prep.almacen, archivo: archivo.name, mime, bytes: archivo.size, duracion, picos, lufs, pico_db, ...meta });
  }

  // Uno o varios audios como versiones nuevas de una canción.
  async function subirVersiones(c, lista) {
    const archivos = audiosDe(lista);
    if (!archivos.length) return estado("Eso no parece un audio (WAV, AIFF, FLAC, MP3, M4A, OGG)", true);
    await prepararLimites();
    const vs = S.datos.versionesDe(c.id);
    const serv = S.datos.proyecto.servicio || "mix";
    let nV = vs.filter((x) => x.tipo === "version").length + 1;
    const tipoSug = vs.length ? "version" : "referencia";
    const varios = archivos.length > 1;
    const r = await pedir(varios ? `${archivos.length} versiones nuevas · ${c.nombre}` : `Nueva versión · ${c.nombre}`, varios ? [
      { n: "tipo", e: "Tipo", t: "select", v: "version", op: [["version", `Versiones (v${nV}, v${nV + 1}…)`], ["referencia", `Referencias (${REFERENCIA[serv]})`]] },
      { n: "notas", e: "Notas (iguales para todas)", t: "textarea" },
    ] : [
      { n: "tipo", e: "Tipo", t: "select", v: tipoSug, op: [["version", `Versión (v${nV})`], ["referencia", `Referencia (${REFERENCIA[serv]})`]] },
      { n: "etiqueta", e: `Nombre (vacío = «v${nV}» o «${REFERENCIA[serv]}»)`, ph: tipoSug === "version" ? `v${nV}` : REFERENCIA[serv] },
      { n: "notas", e: "Notas (qué cambió)", t: "textarea" },
    ], archivos.map((a) => a.name).join(" · "), { ok: "Subir" });
    if (!r) return;
    let fallos = 0;
    for (const [k, archivo] of archivos.entries()) {
      const etiqueta = r.etiqueta || (r.tipo === "version" ? `v${nV}` : REFERENCIA[serv] + (varios && k ? ` ${k + 1}` : ""));
      try {
        await subirArchivo(c, archivo, { tipo: r.tipo, etiqueta, notas: r.notas }, varios ? `${k + 1}/${archivos.length} · ` : "");
        if (r.tipo === "version") nV++;
      } catch (e) { fallos++; estado(e.message, true); }
    }
    APP?.progreso(-1);
    if (!fallos) estado(varios ? `${archivos.length} versiones subidas` : "Versión subida");
    await recargarDatos();
  }
  const subirVersion = (c, archivo) => subirVersiones(c, [archivo]);

  // Varios audios sueltos en el proyecto: una canción por archivo (o versión si el nombre ya existe).
  async function crearDesdeArchivos(lista) {
    const archivos = audiosDe(lista);
    if (!archivos.length) return estado("Eso no parece un audio (WAV, AIFF, FLAC, MP3, M4A, OGG)", true);
    if (!S.datos || S.modo !== "dueno") return estado("Abre un proyecto y suelta ahí los audios", true);
    await prepararLimites();
    const serv = S.datos.proyecto.servicio || "mix";
    const campos = archivos.map((a, k) => ({ n: "c" + k, e: a.name, v: nombreDesdeArchivo(a.name), req: true }));
    const r = await pedir(`Subir ${archivos.length} ${archivos.length === 1 ? "audio" : "audios"} a ${S.datos.proyecto.nombre}`, [
      { n: "tipo", e: "Tipo", t: "select", v: "version", op: [["version", "Versión (v1, o la siguiente si la canción ya existe)"], ["referencia", `Referencia (${REFERENCIA[serv]})`]] },
      ...campos,
    ], "Pon el nombre de la canción de cada archivo. Si ya existe una canción con ese nombre, se añade como versión nueva.", { ok: "Subir" });
    if (!r) return;
    const norm = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    let fallos = 0;
    for (const [k, archivo] of archivos.entries()) {
      const nombre = r["c" + k];
      try {
        let c = S.datos.canciones.find((x) => norm(x.nombre) === norm(nombre));
        if (!c) {
          const { fila } = await api("crear", { tipo: "cancion", datos: { nombre, proyecto_id: S.proyectoId, orden: S.datos.canciones.length } });
          c = fila; S.datos.canciones.push(c);
        }
        const nV = S.datos.versiones.filter((x) => x.cancion_id === c.id && x.tipo === "version").length + 1;
        await subirArchivo(c, archivo, { tipo: r.tipo, etiqueta: r.tipo === "version" ? `v${nV}` : REFERENCIA[serv] }, `${k + 1}/${archivos.length} · `);
        S.datos.versiones.push({ cancion_id: c.id, tipo: r.tipo, creado: new Date().toISOString() }); // cuenta provisional para el siguiente vN
      } catch (e) { fallos++; estado(e.message, true); }
    }
    APP?.progreso(-1);
    if (!fallos) estado("Audios subidos");
    await recargarDatos();
  }

  // ---------- arrastrar archivos a cualquier parte ----------
  // Sobre una canción de la lista o dentro de la canción abierta → versiones; en el resto del proyecto → canciones nuevas.
  let capaN = 0;
  const llevaArchivos = (ev) => [...(ev.dataTransfer?.types || [])].includes("Files");
  document.addEventListener("dragenter", (ev) => {
    if (!llevaArchivos(ev) || S.modo !== "dueno" || $("#vista-panel").hidden) return;
    capaN++;
    const capa = $("#capa-soltar");
    capa.hidden = false;
    $("#capa-texto").textContent = !S.datos ? "Abre un proyecto para soltar audios (o una imagen en la portada)"
      : S.vista ? `Suelta para añadir versiones a «${cancion(S.vista).nombre}»`
      : `Suelta para subir a «${S.datos.proyecto.nombre}» (o sobre una canción para añadirle versiones). Una imagen = portada.`;
  });
  document.addEventListener("dragleave", (ev) => { if (!llevaArchivos(ev)) return; if (--capaN <= 0) { capaN = 0; $("#capa-soltar").hidden = true; } });
  document.addEventListener("dragover", (ev) => {
    if (!llevaArchivos(ev)) return;
    ev.preventDefault();
    document.querySelectorAll(".fila-cancion.soltar").forEach((f) => f.classList.remove("soltar"));
    ev.target.closest?.(".fila-cancion")?.classList.add("soltar");
  });
  document.addEventListener("drop", (ev) => {
    if (!llevaArchivos(ev)) return;
    ev.preventDefault();
    capaN = 0; $("#capa-soltar").hidden = true;
    const fila = ev.target.closest?.(".fila-cancion");
    document.querySelectorAll(".fila-cancion.soltar").forEach((f) => f.classList.remove("soltar"));
    if (S.modo !== "dueno" || !S.datos) return;
    const archivos = ev.dataTransfer.files;
    // Una imagen suelta en cualquier parte: portada de la canción abierta o del proyecto.
    if (archivos.length && [...archivos].every(esImagen)) return S.vista ? ponerPortada("cancion", S.vista, archivos[0]) : ponerPortada("proyecto", S.datos.proyecto.id, archivos[0]);
    if (S.vista) subirVersiones(cancion(S.vista), archivos);
    else if (fila) subirVersiones(cancion(fila.dataset.id), archivos);
    else crearDesdeArchivos(archivos);
  });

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

  // ---------- compartir: carpeta, proyecto o canción ----------
  const ALCANCE = { carpeta: "carpeta", proyecto: "proyecto", cancion: "canción" };
  // Con el Worker de Cloudflare configurado, el enlace lleva su propia vista previa (nombre de lo compartido).
  const urlEnlace = (e) => (CFG.enlaces ? `${CFG.enlaces.replace(/\/$/, "")}/c/${e.token}` : `${location.origin}${location.pathname}#/c/${e.token}`);
  function describirEnlace(e) {
    const cad = e.caduca ? (new Date(e.caduca) < new Date() ? "caducado" : "hasta " + new Date(e.caduca).toLocaleDateString("es-ES")) : "sin caducidad";
    const visto = e.visitas ? `${e.visitas} ${e.visitas === 1 ? "visita" : "visitas"}, última ${fmtFecha(e.ultimo_acceso)}` : "sin abrir todavía";
    return [cad, e.con_clave ? "con contraseña" : "sin contraseña", e.permite_comentar ? "comenta" : "solo escucha", e.permite_descarga ? "descarga" : null, visto].filter(Boolean).join(" · ");
  }

  // objetivo: {tipo: "carpeta"|"proyecto"|"cancion", id, nombre}
  async function compartir(objetivo) {
    let enlaces = [];
    try { enlaces = (await api("enlaces", { tipo: objetivo.tipo, id: objetivo.id })).enlaces; }
    catch (e) { return estado(e.message, true); }
    const lista = h("div", { class: "enlaces" });
    const pintarLista = () => {
      lista.replaceChildren();
      if (!enlaces.length) lista.append(h("p", { class: "vacio-mini" }, `Aún no hay enlaces para esta ${ALCANCE[objetivo.tipo]}.`));
      for (const e of enlaces) {
        const url = urlEnlace(e);
        lista.append(h("div", { class: "enlace-fila" + (e.activo ? "" : " apagado") },
          h("div", { class: "enl-info" },
            h("b", null, e.nombre || "Enlace sin nombre"),
            h("span", null, describirEnlace(e)),
            h("input", { class: "url", value: url, readonly: true, onclick: (ev) => ev.target.select() })),
          h("div", { class: "enl-acc" },
            h("button", { type: "button", class: "tecla mini", onclick: async () => { await navigator.clipboard.writeText(url); estado("Enlace copiado"); } }, "Copiar"),
            h("button", { type: "button", class: "tecla mini", onclick: async () => { const r = await api("editar_enlace", { id: e.id, activo: !e.activo }); e.activo = r.fila.activo; pintarLista(); } }, e.activo ? "Desactivar" : "Activar"),
            h("button", { type: "button", class: "tecla mini fantasma", onclick: async () => { await api("borrar", { tipo: "enlace", id: e.id }); enlaces = enlaces.filter((x) => x !== e); pintarLista(); } }, "Borrar"))));
      }
    };
    pintarLista();
    const que = objetivo.tipo === "carpeta" ? "Verá todos los proyectos de la carpeta, también los que añadas después."
      : objetivo.tipo === "cancion" ? "Verá solo esta canción con todas sus versiones." : "Verá todas las canciones del proyecto.";
    const r = await pedir(`Compartir ${ALCANCE[objetivo.tipo]} · ${objetivo.nombre}`, [
      { n: "nombre", e: "Nombre del cliente (así firmarán sus comentarios; vacío = cada uno pone el suyo la primera vez)" },
      { n: "clave", e: "Contraseña (opcional)", t: "password" },
      { n: "dias", e: "Caduca en días (0 = nunca)", t: "number", v: 30, min: 0, max: 3650 },
      { n: "permite_comentar", e: "Puede comentar", t: "checkbox", v: true },
      { n: "permite_descarga", e: "Puede descargar los audios", t: "checkbox", v: false },
    ], que, { antes: lista, ok: "Crear enlace" });
    if (!r) return;
    try {
      const { enlace } = await api("crear_enlace", { [objetivo.tipo + "_id"]: objetivo.id, ...r, dias: Number(r.dias) || 0 });
      await navigator.clipboard.writeText(urlEnlace(enlace)).catch(() => {});
      estado("Enlace creado y copiado");
      compartir(objetivo);
    } catch (e) { estado(e.message, true); }
  }
  $("#btn-compartir").addEventListener("click", () => compartir({ tipo: "proyecto", id: S.proyectoId, nombre: S.datos.proyecto.nombre }));
  $("#tr-compartir").addEventListener("click", () => { const c = cancion(S.vista); compartir({ tipo: "cancion", id: c.id, nombre: c.nombre }); });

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

  // ---------- app de Mac (Ferro.app) ----------
  // La app solo pasa mensajes: audios soltados en el Dock o la barra de menú, avisos y progreso.
  if (APP) {
    document.body.classList.add("en-app");
    APP.alRecibirArchivos(async (lista) => {
      if (S.modo !== "dueno" || !S.ses) return estado("Entra en tu cuenta para subir audios", true);
      try {
        estado("Leyendo audios…");
        const archivos = [];
        for (const x of lista) archivos.push(new File([await (await fetch(x.url)).blob()], x.nombre, { type: x.tipo }));
        if (!S.datos) {
          const ps = S.arbol.proyectos;
          if (!ps.length) return estado("Crea antes un proyecto", true);
          const r = await pedir(`¿A qué proyecto subo ${archivos.length === 1 ? "el audio" : `los ${archivos.length} audios`}?`, [
            { n: "p", e: "Proyecto", t: "select", v: ps[0].id, op: ps.map((p) => [p.id, [p.nombre, SERVICIOS[p.servicio], p.cliente].filter(Boolean).join(" · ")]) }]);
          if (!r) return estado("");
          history.replaceState(null, "", `#/p/${r.p}`);
          await ruta();
        }
        if (S.vista) subirVersiones(cancion(S.vista), archivos); else crearDesdeArchivos(archivos);
      } catch (e) { estado(e.message, true); }
    });
    APP.alAbrir((d) => { S.irA = d.irA || null; if (location.hash === d.hash) ruta(); else location.hash = d.hash; });
    APP.listo();
    // Avisos de comentarios nuevos de clientes (cada minuto) y número en el Dock
    const vistos = new Set(JSON.parse(localStorage.getItem("ent.vistos") || "[]"));
    let primera = !localStorage.getItem("ent.vistos");
    const revisar = async () => {
      if (S.modo !== "dueno" || !S.ses) return;
      try {
        const r = await api("inicio");
        APP.pendientes(r.pendientes.length);
        for (const x of r.pendientes.slice().reverse()) {
          if (vistos.has(x.id)) continue;
          vistos.add(x.id);
          if (!primera) APP.avisar({ titulo: `${x.autor} · ${x.proyecto} / ${x.cancion}`, texto: `${fmtT(x.t, false)} · ${x.texto}`, hash: `#/p/${x.proyecto_id}/t/${x.cancion_id}`, irA: { version_id: x.version_id, t: x.t, id: x.id } });
        }
        for (const a of (r.aprobaciones || []).slice().reverse()) {
          if (vistos.has(a.id)) continue;
          vistos.add(a.id);
          if (!primera) APP.avisar({ titulo: `Se imprime · ${a.proyecto} / ${a.cancion}`, texto: `${a.quien} aprobó ${a.etiqueta} (${a.archivo})`, hash: `#/p/${a.proyecto_id}/t/${a.cancion_id}`, irA: a.version_id ? { version_id: a.version_id, t: 0 } : null });
        }
        primera = false;
        localStorage.setItem("ent.vistos", JSON.stringify([...vistos].slice(-500)));
      } catch { /* se reintenta */ }
    };
    setTimeout(revisar, 4000);
    setInterval(revisar, 60000);
  }

  window.addEventListener("resize", () => { clearTimeout(window._rs); window._rs = setTimeout(() => { if (S.vista) dibujarTrack(); else if (S.datos) pintarLista(); }, 120); });
  window.addEventListener("hashchange", ruta);
  window.addEventListener("unhandledrejection", (e) => estado(e.reason?.message || "Error", true));
  recuperarSesionApp().finally(ruta);
})();
