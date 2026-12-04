-- Oráculo de Darín: esquema completo (aplicado en el proyecto rhkekmwycniuepaeskko el 2026-12-04)

-- Grafo de elencos ---------------------------------------------------------
create table public.people (
  id integer primary key,                 -- id de persona en TMDB
  name text not null,
  profile_path text,
  popularity real default 0,
  credits_fetched_at timestamptz          -- null = todavía no bajamos su filmografía
);
create table public.titles (
  id text primary key,                    -- 'm<tmdb_id>' película, 't<tmdb_id>' serie
  tmdb_id integer not null,
  kind text not null check (kind in ('movie','tv')),
  title text not null,
  year integer,
  poster_path text,
  popularity real default 0,
  cast_fetched_at timestamptz             -- null = todavía no bajamos su elenco
);
create table public.credits (
  person_id integer not null references public.people(id) on delete cascade,
  title_id text not null references public.titles(id) on delete cascade,
  primary key (person_id, title_id)
);
create index credits_title_idx on public.credits (title_id);
create index people_name_idx on public.people using gin (to_tsvector('simple', name));
create index titles_pending_idx on public.titles (popularity desc) where cast_fetched_at is null;

-- Caminos calculados por búsqueda en vivo (respaldo)
create table public.paths (
  person_id integer primary key references public.people(id) on delete cascade,
  degree integer not null,
  steps jsonb not null,
  computed_at timestamptz not null default now()
);

-- Árbol de caminos más cortos desde Ricardo Darín (TMDB 69310)
create table public.darin_tree (
  person_id integer primary key,
  degree integer not null,
  title_id text,
  parent_id integer
);
create index darin_tree_degree_idx on public.darin_tree (degree);

-- Estado de la precarga y clave privada del cron
create table public.precarga_estado (k text primary key, v jsonb not null, updated_at timestamptz default now());
insert into public.precarga_estado values
  ('movie', '{"year":1900,"done":false}'), ('tv', '{"year":1940,"done":false}'),
  ('casts', '{"done":false}'), ('arbol', '{"built_at":null}');

-- Seguridad: lectura pública del grafo, escritura solo con service role -----
alter table public.people enable row level security;
alter table public.titles enable row level security;
alter table public.credits enable row level security;
alter table public.paths enable row level security;
alter table public.darin_tree enable row level security;
alter table public.precarga_estado enable row level security;
create policy "lectura publica" on public.people for select to anon, authenticated using (true);
create policy "lectura publica" on public.titles for select to anon, authenticated using (true);
create policy "lectura publica" on public.credits for select to anon, authenticated using (true);
create policy "lectura publica" on public.paths for select to anon, authenticated using (true);
create policy "lectura publica" on public.darin_tree for select to anon, authenticated using (true);
grant usage on schema public to anon, authenticated, service_role;
grant select on public.people, public.titles, public.credits, public.paths, public.darin_tree to anon, authenticated;
grant select, insert, update, delete on public.people, public.titles, public.credits, public.paths, public.darin_tree, public.precarga_estado to service_role;

-- Funciones ---------------------------------------------------------------
create or replace function public.claim_titles(n integer)
returns setof text language sql security definer set search_path = public as $$
  update titles set cast_fetched_at = now()
  where id in (select id from titles where cast_fetched_at is null order by popularity desc limit n for update skip locked)
  returning id;
$$;

create or replace function public.rebuild_darin_tree(darin integer)
returns integer language plpgsql security definer set search_path = public as $$
declare d integer := 0; n integer;
begin
  set local statement_timeout = '30min';
  create temp table nt (person_id integer primary key, degree integer, title_id text, parent_id integer) on commit drop;
  insert into nt values (darin, 0, null, null);
  loop
    insert into nt (person_id, degree, title_id, parent_id)
    select distinct on (c2.person_id) c2.person_id, d + 1, c1.title_id, c1.person_id
    from nt f
    join credits c1 on c1.person_id = f.person_id
    join titles t on t.id = c1.title_id
    join credits c2 on c2.title_id = c1.title_id
    where f.degree = d and not exists (select 1 from nt x where x.person_id = c2.person_id)
    order by c2.person_id, t.popularity desc nulls last
    on conflict do nothing;
    get diagnostics n = row_count;
    exit when n = 0 or d > 14;
    d := d + 1;
  end loop;
  delete from darin_tree;
  insert into darin_tree select * from nt;
  update precarga_estado set v = jsonb_build_object('built_at', now(), 'personas', (select count(*) from nt)), updated_at = now() where k = 'arbol';
  return (select count(*) from nt);
end $$;

create or replace function public.darin_path(target integer)
returns jsonb language sql stable security definer set search_path = public as $$
  with recursive w as (
    select person_id, title_id, parent_id, 0 as i from darin_tree where person_id = target
    union all
    select t.person_id, t.title_id, t.parent_id, w.i + 1 from darin_tree t join w on t.person_id = w.parent_id where w.i < 20
  )
  select jsonb_agg(x order by ord) from (
    select w.i * 2 as ord, jsonb_build_object('type','person','id',p.id,'name',p.name,'profile_path',p.profile_path) as x
    from w join people p on p.id = w.person_id
    union all
    select w.i * 2 + 1, jsonb_build_object('type','title','id',ti.id,'kind',ti.kind,'title',ti.title,'year',ti.year,'poster_path',ti.poster_path)
    from w join titles ti on ti.id = w.title_id
  ) s;
$$;

create or replace function public.oraculo_info() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'titulos', (select count(*) from titles where cast_fetched_at is not null),
    'personas', greatest((select count(*) from darin_tree) - 1, 0),
    'promedio', (select round(avg(degree)::numeric, 2) from darin_tree where degree > 0),
    'max', (select max(degree) from darin_tree),
    'precarga', (select v from precarga_estado where k = 'casts'));
$$;

create or replace function public.oraculo_constelacion(por_anillo integer default 50) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'degree', degree, 'parent', parent_id, 'profile_path', profile_path)), '[]'::jsonb)
  from (
    select p.id, p.name, p.profile_path, t.degree, t.parent_id,
           row_number() over (partition by t.degree order by p.popularity desc nulls last) as rn
    from darin_tree t join people p on p.id = t.person_id
    where t.degree > 0
  ) s where rn <= least(por_anillo, 80);
$$;

revoke all on function public.claim_titles(integer) from public, anon, authenticated;
grant execute on function public.claim_titles(integer) to service_role;
revoke all on function public.rebuild_darin_tree(integer) from public, anon, authenticated;
grant execute on function public.darin_path(integer) to anon, authenticated, service_role;
grant execute on function public.oraculo_info() to anon, authenticated;
grant execute on function public.oraculo_constelacion(integer) to anon, authenticated;

-- Precarga automática con pg_cron + pg_net --------------------------------
create schema if not exists extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;
insert into public.precarga_estado (k, v) values ('clave', jsonb_build_object('key', encode(extensions.gen_random_bytes(24), 'hex')))
on conflict (k) do nothing;

create or replace function public.precarga_tick() returns void language sql security definer set search_path = public, extensions as $$
  select net.http_post(
    url := 'https://rhkekmwycniuepaeskko.supabase.co/functions/v1/precarga',
    headers := jsonb_build_object('Content-Type','application/json','x-precarga-key',(select v->>'key' from precarga_estado where k = 'clave')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
$$;
create or replace function public.maybe_rebuild_tree() returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce((select (v->>'done')::boolean from precarga_estado where k = 'casts'), false)
     and (select v->>'built_at' from precarga_estado where k = 'arbol') is null then
    perform rebuild_darin_tree(69310);
  end if;
end $$;
revoke all on function public.precarga_tick() from public, anon, authenticated;
revoke all on function public.maybe_rebuild_tree() from public, anon, authenticated;

select cron.schedule('oraculo-precarga', '30 seconds', 'select public.precarga_tick()');
select cron.schedule('oraculo-arbol', '*/10 * * * *', 'select public.maybe_rebuild_tree()');
select cron.schedule('oraculo-arbol-diario', '17 7 * * *', $$select public.rebuild_darin_tree(69310) where coalesce((select (v->>'done')::boolean from public.precarga_estado where k = 'casts'), false)$$);
