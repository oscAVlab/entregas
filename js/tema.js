// Tema dark / paper. Se carga en <head> para que no parpadee al abrir.
// Sin elección guardada sigue al sistema; el botón de la barra la fija.
(function () {
  var CLAVE = "ferro.tema";
  var sistema = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  function elegido() { try { return localStorage.getItem(CLAVE); } catch (e) { return null; } }
  function actual() { var t = elegido(); return t === "paper" || t === "dark" ? t : (sistema && sistema.matches ? "paper" : "dark"); }
  function aplicar() {
    var t = actual();
    document.documentElement.dataset.tema = t;
    document.dispatchEvent(new CustomEvent("ferro:tema", { detail: t }));
  }
  window.ferroTema = {
    actual: actual,
    poner: function (t) { try { localStorage.setItem(CLAVE, t); } catch (e) {} aplicar(); },
  };
  if (sistema && sistema.addEventListener) sistema.addEventListener("change", function () { if (!elegido()) aplicar(); });
  aplicar();
})();
