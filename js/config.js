// Configuración pública. Aquí NO va ninguna clave: la web solo habla con la Edge Function.
window.ENTREGAS = {
  funcion: "https://ywhbfohkfxsrqrgirtlp.supabase.co/functions/v1/entregas",
  maxMB: 50, // límite por archivo del plan gratis de Supabase
  version: "0.11.2",
  // Dirección del Worker de Cloudflare que da a cada enlace su vista previa (vacío = enlace directo a esta web)
  enlaces: "https://ferro.alejandro-mendoza-sd.workers.dev",
};

// Anti-clickjacking: GitHub Pages no deja poner cabeceras, así que la página se niega a vivir dentro de un iframe.
if (window.top !== window.self) {
  document.documentElement.style.display = "none";
  try { window.top.location = window.self.location.href; } catch (e) { /* bloqueado: se queda oculta */ }
}
