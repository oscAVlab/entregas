-- osc[AV]lab Entregas · esquema v0.1
-- Pegar entero en Supabase → SQL Editor → Run (proyecto "Tools").
-- Todas las tablas llevan RLS activado y NINGUNA política: ni anon ni usuarios
-- logueados pueden leer o escribir directo. Solo la Edge Function "entregas"
-- (con la service role, que vive en el servidor) toca estos datos.

create extension if not exists pgcrypto;

-- Dueños (admin). Solo estos usuarios pueden entrar al panel.
create table if not exists public.ent_duenos (
  user_id uuid primary key references auth.users(id) on delete cascade,
  creado  timestamptz not null default now()
);

create table if not exists public.ent_carpetas (
  id      uuid primary key default gen_random_uuid(),
  nombre  text not null check (char_length(nombre) between 1 and 120),
  orden   int  not null default 0,
  creado  timestamptz not null default now()
);

create table if not exists public.ent_proyectos (
  id         uuid primary key default gen_random_uuid(),
  carpeta_id uuid references public.ent_carpetas(id) on delete set null,
  nombre     text not null check (char_length(nombre) between 1 and 120),
  cliente    text check (char_length(cliente) <= 120),
  servicio   text not null default 'mix' check (servicio in ('produ','mix','master')), -- Producción / Mezcla / Máster
  bpm        numeric(6,2) not null default 120 check (bpm between 20 and 400),
  notas      text check (char_length(notas) <= 4000),
  creado     timestamptz not null default now()
);

create table if not exists public.ent_canciones (
  id          uuid primary key default gen_random_uuid(),
  proyecto_id uuid not null references public.ent_proyectos(id) on delete cascade,
  nombre      text not null check (char_length(nombre) between 1 and 120),
  bpm         numeric(6,2) check (bpm between 20 and 400),
  orden       int not null default 0,
  creado      timestamptz not null default now()
);

create table if not exists public.ent_versiones (
  id          uuid primary key default gen_random_uuid(),
  cancion_id  uuid not null references public.ent_canciones(id) on delete cascade,
  tipo        text not null default 'version' check (tipo in ('referencia','version')), -- referencia = maqueta / rough mix / mix del cliente
  etiqueta    text not null check (char_length(etiqueta) between 1 and 60),       -- libre: v1, v2, Rough mix, Máster v2…
  ruta        text not null unique,           -- ruta dentro del bucket privado
  almacen     text not null default 'sb' check (almacen in ('sb','r2')), -- Supabase Storage o Cloudflare R2
  archivo     text not null,                  -- nombre original
  mime        text,
  bytes       bigint,
  duracion    real,
  picos       jsonb,                          -- forma de onda precalculada
  lufs        real,                           -- sonoridad integrada (para igualar nivel)
  pico_db     real,                           -- pico de muestra en dBFS
  notas       text check (char_length(notas) <= 2000),
  creado      timestamptz not null default now()
);

create table if not exists public.ent_enlaces (
  id               uuid primary key default gen_random_uuid(),
  proyecto_id      uuid not null references public.ent_proyectos(id) on delete cascade,
  nombre           text check (char_length(nombre) <= 120),
  token            text not null unique,      -- 32 bytes aleatorios en base64url
  clave_hash       text,                      -- PBKDF2, null = sin contraseña
  caduca           timestamptz,
  permite_comentar boolean not null default true,
  permite_descarga boolean not null default false,
  activo           boolean not null default true,
  creado           timestamptz not null default now()
);

create table if not exists public.ent_comentarios (
  id          uuid primary key default gen_random_uuid(),
  version_id  uuid not null references public.ent_versiones(id) on delete cascade,
  t           real not null check (t >= 0),
  texto       text not null check (char_length(texto) between 1 and 2000),
  autor       text not null check (char_length(autor) between 1 and 60),
  es_dueno    boolean not null default false,
  privado     boolean not null default false, -- nota interna, el cliente no la ve
  resuelto    boolean not null default false,
  enlace_id   uuid references public.ent_enlaces(id) on delete set null,
  creado      timestamptz not null default now()
);

-- Límite de peticiones (anti fuerza bruta / bots)
create table if not exists public.ent_limites (
  clave   text primary key,
  ventana timestamptz not null,
  n       int not null
);

create index if not exists ent_proy_carp on public.ent_proyectos(carpeta_id);
create index if not exists ent_canc_proy on public.ent_canciones(proyecto_id);
create index if not exists ent_vers_canc on public.ent_versiones(cancion_id);
create index if not exists ent_com_vers  on public.ent_comentarios(version_id);
create index if not exists ent_enl_proy  on public.ent_enlaces(proyecto_id);

-- RLS en TODAS, sin políticas = acceso denegado salvo service role.
alter table public.ent_duenos      enable row level security;
alter table public.ent_carpetas    enable row level security;
alter table public.ent_proyectos   enable row level security;
alter table public.ent_canciones   enable row level security;
alter table public.ent_versiones   enable row level security;
alter table public.ent_enlaces     enable row level security;
alter table public.ent_comentarios enable row level security;
alter table public.ent_limites     enable row level security;

revoke all on public.ent_duenos, public.ent_carpetas, public.ent_proyectos,
  public.ent_canciones, public.ent_versiones, public.ent_enlaces,
  public.ent_comentarios, public.ent_limites from anon, authenticated;

-- Contador atómico: true = permitido, false = demasiadas peticiones.
create or replace function public.ent_limite(p_clave text, p_max int, p_segundos int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_n int;
begin
  insert into ent_limites as l (clave, ventana, n)
  values (p_clave, now(), 1)
  on conflict (clave) do update
    set n       = case when l.ventana < now() - make_interval(secs => p_segundos) then 1 else l.n + 1 end,
        ventana = case when l.ventana < now() - make_interval(secs => p_segundos) then now() else l.ventana end
  returning n into v_n;
  -- limpieza ocasional
  if random() < 0.01 then
    delete from ent_limites where ventana < now() - interval '1 day';
  end if;
  return v_n <= p_max;
end $$;

revoke all on function public.ent_limite(text,int,int) from public, anon, authenticated;
grant execute on function public.ent_limite(text,int,int) to service_role;

-- Bucket PRIVADO para los audios. Sin políticas de storage para anon/authenticated:
-- solo se accede con URLs firmadas que genera la Edge Function.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('entregas', 'entregas', false, null,
        array['audio/wav','audio/x-wav','audio/wave','audio/mpeg','audio/mp3',
              'audio/flac','audio/x-flac','audio/aac','audio/mp4','audio/x-m4a',
              'audio/aiff','audio/x-aiff','audio/ogg'])
on conflict (id) do update set public = false,
  allowed_mime_types = excluded.allowed_mime_types;

-- Tú como dueño (el único usuario que ya existe en "Tools").
insert into public.ent_duenos (user_id)
select id from auth.users where id = '27f7e662-1a8d-4e27-af9a-dffa9118a886'
on conflict do nothing;

-- Comprobación: debe salir 1 fila con tu email.
select u.email, d.creado from public.ent_duenos d join auth.users u on u.id = d.user_id;

-- v0.4 (si ya tenías la tabla): almacén por versión
alter table public.ent_versiones add column if not exists almacen text not null default 'sb' check (almacen in ('sb','r2'));

-- v0.6: un enlace puede apuntar a una carpeta, a un proyecto o a una canción; y cuenta visitas.
alter table public.ent_enlaces alter column proyecto_id drop not null;
alter table public.ent_enlaces add column if not exists carpeta_id uuid references public.ent_carpetas(id) on delete cascade;
alter table public.ent_enlaces add column if not exists cancion_id uuid references public.ent_canciones(id) on delete cascade;
alter table public.ent_enlaces drop constraint if exists ent_enlaces_alcance;
alter table public.ent_enlaces add constraint ent_enlaces_alcance check (
  (carpeta_id is not null and proyecto_id is null and cancion_id is null)
  or (carpeta_id is null and proyecto_id is not null)
);
create index if not exists ent_enl_carp on public.ent_enlaces(carpeta_id);
create index if not exists ent_enl_canc on public.ent_enlaces(cancion_id);
create index if not exists ent_enl_proy on public.ent_enlaces(proyecto_id);
alter table public.ent_enlaces add column if not exists visitas int not null default 0;
alter table public.ent_enlaces add column if not exists ultimo_acceso timestamptz;

-- ---------- v0.8: portadas (carpeta, proyecto, canción) ----------
alter table public.ent_carpetas  add column if not exists portada text;
alter table public.ent_proyectos add column if not exists portada text;
alter table public.ent_canciones add column if not exists portada text;
-- El bucket sigue privado; solo se añade JPEG (la web convierte cualquier imagen a JPEG cuadrado).
update storage.buckets set allowed_mime_types = array_append(allowed_mime_types, 'image/jpeg')
 where id = 'entregas' and not ('image/jpeg' = any(allowed_mime_types));

-- ---------- v0.9: estadísticas de escucha (solo enlaces de cliente) ----------
-- Se guarda país, ciudad aproximada y tipo de dispositivo. Nunca la IP.
create table if not exists public.ent_escuchas (
  id          uuid primary key,                 -- lo genera el navegador (una escucha = una fila que se va actualizando)
  enlace_id   uuid not null references public.ent_enlaces(id) on delete cascade,
  version_id  uuid not null references public.ent_versiones(id) on delete cascade,
  inicio      timestamptz not null default now(),
  actualizado timestamptz not null default now(),
  segundos    real not null default 0,          -- tiempo realmente sonando
  hasta       real not null default 0,          -- punto más lejano al que llegó
  completa    boolean not null default false,
  pais text, ciudad text, dispositivo text, navegador text
);
create index if not exists ent_esc_vers   on public.ent_escuchas(version_id);
create index if not exists ent_esc_enl    on public.ent_escuchas(enlace_id);
create index if not exists ent_esc_inicio on public.ent_escuchas(inicio desc);

create table if not exists public.ent_visitas (
  id         bigint generated always as identity primary key,
  enlace_id  uuid not null references public.ent_enlaces(id) on delete cascade,
  creado     timestamptz not null default now(),
  pais text, ciudad text, dispositivo text, navegador text
);
create index if not exists ent_vis_enl on public.ent_visitas(enlace_id, creado desc);

alter table public.ent_escuchas enable row level security;
alter table public.ent_visitas  enable row level security;
revoke all on public.ent_escuchas, public.ent_visitas from anon, authenticated;

-- Consulta el contador sin sumar (para contar solo contraseñas fallidas).
create or replace function public.ent_limite_ver(p_clave text, p_max int, p_segundos int)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select n < p_max or ventana < now() - make_interval(secs => p_segundos)
                   from ent_limites where clave = p_clave), true);
$$;
revoke all on function public.ent_limite_ver(text, int, int) from public, anon, authenticated;

-- ---------- v0.10: «Se imprime» (aprobación de una versión por el cliente) ----------
-- Guarda una foto de la versión aprobada (etiqueta, archivo, fecha) por si luego se borra.
create table if not exists public.ent_aprobaciones (
  id          uuid primary key default gen_random_uuid(),
  enlace_id   uuid references public.ent_enlaces(id) on delete set null,
  version_id  uuid references public.ent_versiones(id) on delete set null,
  cancion_id  uuid references public.ent_canciones(id) on delete cascade,
  quien       text,
  nota        text,
  etiqueta    text, archivo text, bytes bigint, version_creado timestamptz,
  cancion     text, proyecto text,
  creado      timestamptz not null default now(),
  retirada    timestamptz
);
create index if not exists ent_apr_canc on public.ent_aprobaciones(cancion_id, creado desc);
create index if not exists ent_apr_enl  on public.ent_aprobaciones(enlace_id);
alter table public.ent_aprobaciones enable row level security;
revoke all on public.ent_aprobaciones from anon, authenticated;
