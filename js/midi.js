// Exportadores: MIDI (marcadores + clips dummy para Live) y CSV.
(function () {
  const PPQ = 480;

  function vlq(n) {
    n = Math.max(0, Math.round(n));
    const b = [n & 0x7f];
    while ((n >>= 7)) b.unshift((n & 0x7f) | 0x80);
    return b;
  }
  function texto(s) { return Array.from(new TextEncoder().encode(String(s).slice(0, 120))); }
  function meta(tipo, datos) { return [0xff, tipo, ...vlq(datos.length), ...datos]; }

  // eventos: [{tick, bytes}] → chunk MTrk
  function pista(eventos) {
    eventos.sort((a, b) => a.tick - b.tick || (a.orden ?? 0) - (b.orden ?? 0));
    const out = [];
    let ult = 0;
    for (const e of eventos) { out.push(...vlq(e.tick - ult), ...e.bytes); ult = e.tick; }
    out.push(0x00, 0xff, 0x2f, 0x00);
    const n = out.length;
    return [0x4d, 0x54, 0x72, 0x6b, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...out];
  }

  // cancion: {nombre, bpm}, versiones: [{etiqueta, duracion}], comentarios: [{t, autor, texto, etiquetaVersion}]
  function midiCancion(cancion, versiones, comentarios) {
    const bpm = Number(cancion.bpm) || 120;
    const tick = (s) => Math.round(s * (bpm / 60) * PPQ);
    const uspq = Math.round(60000000 / bpm);

    const t0 = [
      { tick: 0, bytes: meta(0x03, texto(cancion.nombre)) },
      { tick: 0, bytes: meta(0x51, [(uspq >> 16) & 255, (uspq >> 8) & 255, uspq & 255]) },
      { tick: 0, bytes: meta(0x58, [4, 2, 24, 8]) },
    ];
    for (const c of comentarios) {
      const etiqueta = `${c.etiquetaVersion ? c.etiquetaVersion + " · " : ""}${c.autor}: ${c.texto}`;
      t0.push({ tick: tick(c.t), bytes: meta(0x06, texto(etiqueta)), orden: 1 });
    }

    const pistas = [pista(t0)];
    // Una pista por versión con un clip dummy del largo exacto del audio.
    versiones.forEach((v, i) => {
      const fin = Math.max(tick(v.duracion || 1), 1);
      const nota = 48 + (i % 24);
      pistas.push(pista([
        { tick: 0, bytes: meta(0x03, texto(v.etiqueta)) },
        { tick: 0, bytes: [0x90, nota, 1], orden: 1 },
        { tick: fin, bytes: [0x80, nota, 0] },
      ]));
    });
    // Pista de comentarios: una nota corta en cada comentario (se ven como marcas dentro del clip).
    if (comentarios.length) {
      const ev = [{ tick: 0, bytes: meta(0x03, texto("Comentarios")) }];
      for (const c of comentarios) {
        const a = tick(c.t);
        ev.push({ tick: a, bytes: [0x90, 72, 100], orden: 1 });
        ev.push({ tick: a + PPQ / 4, bytes: [0x80, 72, 0], orden: 0 });
        ev.push({ tick: a, bytes: meta(0x05, texto(c.texto)), orden: 0 });
      }
      pistas.push(pista(ev));
    }

    const n = pistas.length;
    const cab = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, (n >> 8) & 255, n & 255, (PPQ >> 8) & 255, PPQ & 255];
    return new Uint8Array([...cab, ...pistas.flat()]);
  }

  function csv(filas) {
    const esc = (v) => {
      let s = String(v ?? "");
      if (/^[=+\-@]/.test(s)) s = "'" + s; // evita inyección de fórmulas en Excel/Numbers
      return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return "\ufeff" + filas.map((f) => f.map(esc).join(";")).join("\n");
  }

  function descargar(nombre, datos, tipo) {
    const url = URL.createObjectURL(new Blob([datos], { type: tipo }));
    const a = document.createElement("a");
    a.href = url; a.download = nombre;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  window.Exportar = { midiCancion, csv, descargar };
})();
