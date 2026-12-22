// Puente mínimo entre la web de Ferro y la app. Solo mensajes; ningún acceso a disco desde la página.
// El proceso principal comprueba además el origen de cada mensaje.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ferroApp", {
  version: "0.2.0",
  // Audios soltados en el Dock / barra de menú o elegidos en «Subir audios…»: [{url, nombre, tam, tipo}]
  alRecibirArchivos: (cb) => ipcRenderer.on("archivos", (_e, lista) => cb(lista)),
  // Abrir un punto concreto (al pulsar una notificación): {hash, irA}
  alAbrir: (cb) => ipcRenderer.on("abrir", (_e, destino) => cb(destino)),
  avisar: (aviso) => ipcRenderer.send("avisar", aviso),
  pendientes: (n) => ipcRenderer.send("pendientes", n),
  progreso: (p) => ipcRenderer.send("progreso", p),
  listo: () => ipcRenderer.send("listo"),
  // Sesión recordada: solo el token de renovación, cifrado con el llavero de macOS (safeStorage).
  sesion: {
    leer: () => ipcRenderer.invoke("sesion-leer"),
    guardar: (refresh) => ipcRenderer.send("sesion-guardar", refresh),
    borrar: () => ipcRenderer.send("sesion-guardar", null),
  },
});
