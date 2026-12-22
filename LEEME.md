# osc[AV]lab Ferro (nombre interno: entregas)

Web privada para entregar y revisar versiones de producción, mezcla y máster con clientes (estilo Samply).

- **Carpetas → proyectos → canciones → versiones**. Cada proyecto es un servicio (Producción, Mezcla o Máster); las versiones tienen nombre libre (Maqueta, Rough mix, v1, v2, Máster v2…) y pueden marcarse como referencia.
- **Reproductor** con forma de onda; al cambiar de versión sigue en el mismo segundo (A/B). Botón A/B vuelve a la versión anterior. **Igualar nivel** mide los LUFS de cada versión al subirla y baja las más fuertes hasta la más suave, para comparar sin que gane la más alta. Teclas: espacio, ← →, ↑ ↓ canción, 1–9 versión, A anterior, L nivel, C comentar.
- **Comentarios en la línea de tiempo**, con «hecho» y notas internas que el cliente no ve. Se actualizan solos cada 20 s.
- **Enlaces para clientes sin cuenta**: contraseña opcional, caducidad, permitir comentar y/o descargar, se pueden desactivar.
- **Exportar marcas** en tiempo real (h:mm:ss.mmm), sin tempo, para temas con o sin tempo fijo: lista de texto, etiquetas de Audacity, CSV (con SMPTE 25 fps) y MIDI a 120 BPM fijos (en Live: set a 120 y audio sin Warp, cada marca cae en su segundo).
- **Compartir** una carpeta (todos sus proyectos, también los futuros), un proyecto o una sola canción; cada enlace cuenta visitas.
- **Arrastrar audios** a cualquier parte: dentro de una canción o sobre su fila = versiones nuevas; en el proyecto = una canción por archivo (el nombre se saca del archivo).
- **Portadas**: la tuya (por responder, últimas versiones, enlaces activos, espacio usado en R2) y la del cliente (bienvenida con su nombre y cómo usarla).
- **Vista de canción**: versiones en lista vertical (la más nueva arriba); al cambiar de versión sigue sonando en el mismo punto (también con ↑ ↓).
- **Comentarios rápidos**: escribe y pulsa Enter, se guarda en el punto que suena; el nombre lo pone el enlace del cliente (o se pide una vez) y luego se puede editar texto y punto.

## Arquitectura y seguridad

| Pieza | Dónde |
|---|---|
| Web estática (HTML/CSS/JS, sin dependencias) | GitHub Pages |
| API: una sola Edge Function `entregas` | Supabase (proyecto «Tools») |
| Datos: tablas `ent_*` | Postgres con RLS activado y **sin políticas** (nadie entra salvo la función) |
| Audios | Bucket **privado** `entregas`, solo con URLs firmadas (escucha 2 h, descarga 30 min) |

- En la web **no hay ninguna clave**, ni la anon. La service role solo existe dentro de la función (variable de entorno de Supabase).
- Panel solo para dueños (`ent_duenos`). El login pasa por la función, que rechaza cuentas que no sean dueño.
- Contraseñas de enlaces con PBKDF2-SHA256 (120 000 iteraciones, sal aleatoria). Tokens de 256 bits.
- Límites de peticiones por IP: login 8/15 min, contraseña de enlace 8/10 min por enlace, comentarios 15/min, etc.
- CORS solo para `https://oscavlab.github.io` (y localhost para pruebas).
- CSP estricta por `<meta>` (sin scripts inline ni de terceros), `no-referrer`, y la página se niega a cargarse dentro de un iframe (anti-clickjacking; Pages no deja poner cabeceras).
- Todo el texto de usuarios se pinta con `textContent` (sin XSS). El CSV escapa fórmulas.
- La sesión del panel vive en `sessionStorage` (se cierra con la pestaña). Una cookie httpOnly no es posible porque la web y Supabase están en dominios distintos y Safari bloquea esas cookies.

## Puesta en marcha (una vez)

1. **Restaurar «Tools»** si está en pausa: supabase.com → proyecto Tools → *Restore project*.
2. **SQL**: SQL Editor → pegar `supabase/01_esquema.sql` → *Run*. Al final debe salir una fila con tu email.
3. **Edge Function**: Edge Functions → *Deploy a new function* → *Via Editor* → nombre `entregas` → pegar `supabase/functions/entregas/index.ts` → *Deploy*. Luego en *Details* desactiva **Verify JWT** y guarda.
4. **Límite de archivo**: Storage → Settings → *Upload file size limit* = 50 MB (máximo del plan gratis).
5. **Opcional, recomendado**: Authentication → Sign In / Providers → desactiva *Allow new users to sign up* (tu cuenta ya existe).
6. **GitHub Pages**: Settings → Pages → *Deploy from a branch* → `main` / root.

Entra con el mismo email y contraseña de tu cuenta de Supabase «Tools» (la que usas en EUCL).

## Audios grandes: Cloudflare R2 (v0.4)

Si la función tiene los secretos de R2, los audios nuevos van a R2 (hasta ~5 GB por archivo, 10 GB gratis, sin coste por descarga). Si no, siguen en Supabase Storage (50 MB).

1. Cloudflare → R2 → crear bucket `entregas` (privado, sin dominio público).
2. Bucket → Settings → CORS policy → pegar `supabase/r2-cors.json`.
3. R2 → Manage API tokens → Create API token → permiso *Object Read & Write*, solo el bucket `entregas`. Copia Access Key ID, Secret Access Key y tu Account ID.
4. Supabase → Edge Functions → Secrets: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

## Portadas y vista previa de enlaces (v0.8)
- Cada carpeta, proyecto y canción puede tener portada: clic en el recuadro «+ Portada» o suelta una imagen en la página
  (en una canción abierta = portada de la canción; en la lista = del proyecto; la de carpeta, en «editar» de la carpeta).
- La web la recorta a un cuadrado JPEG de 1000 px y la guarda en el bucket privado de Supabase (`portadas/…`).
- Si una canción no tiene portada usa la del proyecto, y si no la de la carpeta.
- Al pegar un enlace en WhatsApp sale el nombre y la portada: el Worker de Cloudflare `cloudflare/worker.js`
  sirve `/c/<token>` con las etiquetas og y `/c/<token>/portada.jpg`. Tras cambiar el Worker hay que pegarlo de nuevo en Cloudflare.

## Estadísticas de escucha (v0.9)
- Solo enlaces de cliente. Una escucha cuenta a los 20 s sonando de una versión; «completa» si sonó al menos el 80 %.
- Se guarda país y ciudad aproximada (los da Cloudflare en `/geo` del Worker), tipo de dispositivo y navegador. Nunca la IP.
  El cliente lo ve avisado en su bienvenida.
- El navegador donde entras como estudio queda marcado y sus escuchas de enlaces no cuentan.
- Se ven en Inicio («Últimas escuchas» y «datos» de cada enlace) y al pie de cada canción, con el número por versión.
- Contraseñas de enlace: ahora solo cuentan los intentos fallidos (antes el sondeo de comentarios podía bloquear al cliente).

## «Se imprime» (v0.10)
- En cada canción el cliente tiene el botón «Se imprime · <versión>» para aprobar la versión elegida (con nota opcional).
  Puede retirarlo; si aprueba otra versión de la misma canción, sustituye a la anterior.
- Se guarda una foto de lo aprobado (versión, archivo, tamaño, fecha de subida, canción, proyecto, quién y cuándo),
  aunque luego se borre la versión. Tabla `ent_aprobaciones`.
- El estudio lo ve en Inicio («Se imprime»), en la cabecera de la canción, con sello en la versión y en la lista.
  La app de Mac avisa con una notificación.

## Límites del plan gratis

- 1 GB de almacenamiento y 50 MB por archivo. Un WAV estéreo 24/48 de 5 min pesa ~86 MB: para escucha sube **FLAC** (~50–60 %) o **MP3 320**. Si se queda corto: Supabase Pro (100 GB) o mover los audios a Cloudflare R2.
- Supabase pausa los proyectos gratis tras 7 días sin uso.

## Pendiente (siguientes versiones)

- `.als` de Live con locators reales a partir de una plantilla guardada desde tu Live 12.
- Subir el WAV original aparte del archivo de escucha.

## App de Mac (mac/)

Ventana propia de Ferro + icono en la barra de menú (Electron 38.8.4 fijo, sin otras dependencias):
soltar audios en el Dock o en la barra de menú, avisos de comentarios nuevos de clientes con número en el Dock,
y las subidas siguen con la ventana cerrada (el Mac no suspende la app mientras sube). La sesión es la de la web: no guarda claves.

Instalar (primera vez):

    brew install node
    mkdir -p "$HOME/_LAB/Devices/Ferro" && git clone https://github.com/oscAVlab/entregas.git "$HOME/_LAB/Devices/Ferro" && zsh "$HOME/_LAB/Devices/Ferro/mac/Compilar.command"

Actualizar: `zsh "$HOME/_LAB/Devices/Ferro/mac/Actualizar.command"`
