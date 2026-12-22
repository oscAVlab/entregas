// osc[AV]lab Ferro para Mac v0.1
// Ventana propia para la web de Ferro + icono en la barra de menú:
// - soltar audios en el Dock o en la barra de menú para subirlos,
// - avisos de comentarios nuevos de clientes y número en el Dock,
// - las subidas siguen con la ventana cerrada y el Mac no se duerme mientras suben.
// No guarda claves: la sesión es la misma de la web (se pide email y contraseña).

const { app, BrowserWindow, safeStorage, Tray, Menu, nativeImage, ipcMain, dialog, Notification, shell, protocol, net, powerSaveBlocker } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const WEB = process.env.FERRO_URL || "https://oscavlab.github.io/entregas/";
const ORIGEN = new URL(WEB).origin;
const PRUEBA = process.env.FERRO_PRUEBA === "1";
const AUDIO = { wav: "audio/wav", wave: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff", flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg" };
// Descargas permitidas (audios firmados): se bajan con la app en vez de navegar fuera.
const DESCARGA = /(^|\.)r2\.cloudflarestorage\.com$|(^|\.)supabase\.co$/;

// Los audios soltados se sirven a la página por este esquema, solo los que el usuario soltó.
protocol.registerSchemesAsPrivileged([{ scheme: "ferro-archivo", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
const archivos = new Map(); // id → {ruta, tipo}

let win = null, tray = null, saliendo = false, pendientes = 0, bloqueo = null, listo = false;
const cola = [];

if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => mostrar());

// ---------- estado de la ventana ----------
const archivoEstado = () => path.join(app.getPath("userData"), "estado.json");
function leerEstado() { try { return JSON.parse(fs.readFileSync(archivoEstado(), "utf8")); } catch { return {}; } }
function guardarEstado() {
  if (!win) return;
  try { fs.writeFileSync(archivoEstado(), JSON.stringify({ ...leerEstado(), limites: win.getNormalBounds() })); } catch { /* sin estado */ }
}

const deConfianza = (e) => { try { return new URL(e.senderFrame.url).origin === ORIGEN; } catch { return false; } };

function crearVentana() {
  const est = leerEstado();
  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 900, minHeight: 600, ...(est.limites || {}),
    title: "Ferro", backgroundColor: "#0D0D0C",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  // Siempre la última versión de la web: se vacía la caché HTTP antes de cargar.
  win.webContents.session.clearCache().finally(() => win.loadURL(WEB));

  // Solo se navega dentro de Ferro; el resto se abre en el navegador.
  win.webContents.on("will-navigate", (ev, url) => {
    if (url.startsWith(WEB)) return;
    ev.preventDefault();
    let u; try { u = new URL(url); } catch { return; }
    if (u.protocol === "https:" && DESCARGA.test(u.hostname)) win.webContents.downloadURL(url);
    else if (u.protocol === "https:") shell.openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith("https:")) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.session.setPermissionRequestHandler((_wc, permiso, ok) => ok(["clipboard-sanitized-write", "clipboard-read"].includes(permiso)));
  win.webContents.on("did-start-navigation", (_e, _url, enPagina, principal) => { if (principal && !enPagina) listo = false; });

  win.on("close", (ev) => { guardarEstado(); if (!saliendo) { ev.preventDefault(); win.hide(); } });
  win.on("resize", () => { clearTimeout(win._t); win._t = setTimeout(guardarEstado, 500); });
}

function mostrar() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

// ---------- audios soltados ----------
function recibirRutas(rutas) {
  const lista = [];
  for (const ruta of rutas) {
    const ext = path.extname(ruta).slice(1).toLowerCase();
    if (!AUDIO[ext]) continue;
    let tam = 0;
    try { const st = fs.statSync(ruta); if (!st.isFile()) continue; tam = st.size; } catch { continue; }
    const id = crypto.randomUUID();
    archivos.set(id, { ruta, tipo: AUDIO[ext] });
    lista.push({ url: `ferro-archivo://${id}/`, nombre: path.basename(ruta), tam, tipo: AUDIO[ext] });
  }
  if (!lista.length) { if (rutas.length) dialog.showMessageBox({ type: "info", message: "Eso no parece un audio", detail: "Ferro acepta WAV, AIFF, FLAC, MP3, M4A, AAC y OGG." }); return; }
  cola.push(...lista);
  mostrar();
  enviarCola();
}
function enviarCola() {
  if (!win || !listo || !cola.length) return;
  win.webContents.send("archivos", cola.splice(0));
}

async function elegirArchivos() {
  const r = await dialog.showOpenDialog({ title: "Subir audios a Ferro", properties: ["openFile", "multiSelections"], filters: [{ name: "Audio", extensions: Object.keys(AUDIO) }] });
  if (!r.canceled) recibirRutas(r.filePaths);
}

// macOS: audios soltados sobre el icono del Dock (o abiertos con «Abrir con»)
const rutasPrevias = [];
app.on("open-file", (ev, ruta) => {
  ev.preventDefault();
  if (!app.isReady()) { rutasPrevias.push(ruta); return; }
  clearTimeout(app._of); rutasPrevias.push(ruta);
  app._of = setTimeout(() => recibirRutas(rutasPrevias.splice(0)), 150);
});

// ---------- barra de menú ----------
function menuBarra() {
  const inicio = app.getLoginItemSettings().openAtLogin;
  return Menu.buildFromTemplate([
    { label: "Abrir Ferro", click: mostrar },
    { label: "Subir audios…", click: elegirArchivos },
    { type: "separator" },
    { label: pendientes ? `${pendientes} ${pendientes === 1 ? "comentario" : "comentarios"} por responder` : "Nada por responder", enabled: !!pendientes, click: () => { mostrar(); win.webContents.send("abrir", { hash: "#/" }); } },
    { type: "separator" },
    { label: "Abrir al iniciar sesión", type: "checkbox", checked: inicio, click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked, openAsHidden: true }) },
    { label: "Recargar", click: () => win?.reload() },
    { type: "separator" },
    { label: "Salir de Ferro", accelerator: "Cmd+Q", click: () => { saliendo = true; app.quit(); } },
  ]);
}
function crearBarra() {
  const img = nativeImage.createFromPath(path.join(__dirname, "iconos", "barraTemplate.png"));
  img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip("Ferro · suelta aquí audios para subirlos");
  tray.setContextMenu(menuBarra());
  tray.on("drop-files", (_e, rutas) => recibirRutas(rutas));
}
function refrescarBarra() {
  if (!tray) return;
  tray.setTitle(pendientes ? ` ${pendientes}` : "");
  tray.setContextMenu(menuBarra());
  if (app.dock) app.dock.setBadge(pendientes ? String(pendientes) : "");
}

function menuApp() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Ferro", submenu: [
      { label: "Acerca de Ferro", role: "about" }, { type: "separator" },
      { label: "Subir audios…", accelerator: "Cmd+U", click: elegirArchivos },
      { type: "separator" }, { role: "hide", label: "Ocultar Ferro" }, { role: "hideOthers", label: "Ocultar otros" }, { type: "separator" },
      { label: "Salir de Ferro", accelerator: "Cmd+Q", click: () => { saliendo = true; app.quit(); } },
    ] },
    { label: "Edición", submenu: [{ role: "undo", label: "Deshacer" }, { role: "redo", label: "Rehacer" }, { type: "separator" }, { role: "cut", label: "Cortar" }, { role: "copy", label: "Copiar" }, { role: "paste", label: "Pegar" }, { role: "selectAll", label: "Seleccionar todo" }] },
    { label: "Ver", submenu: [{ role: "reload", label: "Recargar" }, { role: "forceReload", label: "Recargar sin caché" }, { role: "resetZoom", label: "Tamaño real" }, { role: "zoomIn", label: "Ampliar" }, { role: "zoomOut", label: "Reducir" }, { type: "separator" }, { role: "togglefullscreen", label: "Pantalla completa" }] },
    { label: "Ventana", submenu: [{ role: "minimize", label: "Minimizar" }, { role: "close", label: "Cerrar ventana" }] },
  ]));
}

// ---------- mensajes de la página ----------
// Sesión recordada: el token de renovación se guarda cifrado por el llavero de macOS en userData/sesion.bin.
const archivoSesion = () => path.join(app.getPath("userData"), "sesion.bin");
ipcMain.handle("sesion-leer", (e) => {
  if (!deConfianza(e) || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(fs.readFileSync(archivoSesion())); } catch { return null; }
});
ipcMain.on("sesion-guardar", (e, refresh) => {
  if (!deConfianza(e)) return;
  try {
    if (typeof refresh === "string" && refresh.length < 4096 && safeStorage.isEncryptionAvailable()) fs.writeFileSync(archivoSesion(), safeStorage.encryptString(refresh), { mode: 0o600 });
    else fs.rmSync(archivoSesion(), { force: true });
  } catch { /* sin sesión recordada */ }
});
ipcMain.on("listo", (e) => { if (!deConfianza(e)) return; listo = true; enviarCola(); });
ipcMain.on("pendientes", (e, n) => { if (!deConfianza(e)) return; pendientes = Math.max(0, Math.min(9999, Number(n) || 0)); refrescarBarra(); });
ipcMain.on("progreso", (e, p) => {
  if (!deConfianza(e) || !win) return;
  p = Number(p);
  const activo = p >= 0 && p < 1;
  win.setProgressBar(activo ? p : -1);
  // Mientras sube, el Mac no suspende la app aunque la ventana esté cerrada
  if (activo && bloqueo === null) bloqueo = powerSaveBlocker.start("prevent-app-suspension");
  if (!activo && bloqueo !== null) { powerSaveBlocker.stop(bloqueo); bloqueo = null; }
});
ipcMain.on("avisar", (e, a) => {
  if (!deConfianza(e) || !Notification.isSupported() || !a) return;
  const n = new Notification({ title: String(a.titulo || "Ferro").slice(0, 120), body: String(a.texto || "").slice(0, 300) });
  n.on("click", () => { mostrar(); win.webContents.send("abrir", { hash: String(a.hash || "#/"), irA: a.irA || null }); });
  n.show();
});

app.whenReady().then(() => {
  app.setName("Ferro");
  protocol.handle("ferro-archivo", async (req) => {
    const a = archivos.get(new URL(req.url).hostname);
    if (!a) return new Response("No encontrado", { status: 404 });
    const r = await net.fetch(pathToFileURL(a.ruta).toString());
    return new Response(r.body, { headers: { "content-type": a.tipo, "access-control-allow-origin": ORIGEN } });
  });
  menuApp();
  crearVentana();
  crearBarra();
  if (rutasPrevias.length) recibirRutas(rutasPrevias.splice(0));
  if (PRUEBA) {
    // Prueba automática (Linux, xvfb): simula soltar un audio y comprueba que la página lo recibe.
    win.webContents.on("page-title-updated", (_e, t) => { if (t.startsWith("PRUEBA")) { console.log(t); saliendo = true; app.quit(); } });
    win.webContents.on("did-finish-load", () => setTimeout(() => recibirRutas([process.env.FERRO_PRUEBA_AUDIO]), 500));
  }
});
app.on("activate", mostrar);
app.on("before-quit", () => { saliendo = true; });
app.on("window-all-closed", () => { /* sigue en la barra de menú */ });
