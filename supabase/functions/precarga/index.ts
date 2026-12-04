// Precarga del Oráculo de Darín: recorre TMDB año por año y baja los elencos en tandas.
// La llama pg_cron cada 30 segundos con la cabecera x-precarga-key.
import { createClient } from "npm:@supabase/supabase-js@2";

const TMDB = "https://api.themoviedb.org/3";
const TOKEN = Deno.env.get("TMDB_TOKEN") ?? "";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const LAST_YEAR = new Date().getFullYear() + 1;
const MOVIE_MIN_VOTES = 25, TV_MIN_VOTES = 15, CAST_BATCH = 250, MAX_CAST = 25, CONC = 20;
const SELF = /\b(self|himself|herself|themselves|él mismo|ella misma|sí mismo|si mismo|host|presentador|archive footage)\b/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function tmdb(path: string) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(TMDB + path, { headers: { Authorization: `Bearer ${TOKEN}`, accept: "application/json" } });
      if (r.status === 429 || r.status >= 500) { await sleep(1000 * (i + 1)); continue; }
      if (!r.ok) return null;
      return await r.json();
    } catch { await sleep(500 * (i + 1)); }
  }
  return null;
}
async function pool<T>(items: T[], fn: (x: T) => Promise<void>, conc = CONC) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
async function upsert(table: string, rows: Record<string, unknown>[], onConflict: string) {
  for (const c of chunks(rows, 1000)) { const { error } = await sb.from(table).upsert(c, { onConflict, ignoreDuplicates: true }); if (error) throw error; }
}
const year = (d?: string) => (d && /^\d{4}/.test(d) ? Number(d.slice(0, 4)) : null);
async function getState(k: string) { const { data } = await sb.from("precarga_estado").select("v").eq("k", k).maybeSingle(); return data?.v as any; }
async function setState(k: string, v: unknown) { await sb.from("precarga_estado").update({ v, updated_at: new Date().toISOString() }).eq("k", k); }

// Etapa 1 y 2: catálogo de películas y series, de a varios años por tanda
async function discover(kind: "movie" | "tv", started: number) {
  const st = await getState(kind);
  let y = st.year as number;
  while (y <= LAST_YEAR && Date.now() - started < 20_000) {
    const years = Array.from({ length: 2 }, (_, i) => y + i).filter((x) => x <= LAST_YEAR);
    const rows: Record<string, unknown>[] = [];
    await pool(years, async (yr) => {
      const q = kind === "movie"
        ? `/discover/movie?sort_by=vote_count.desc&vote_count.gte=${MOVIE_MIN_VOTES}&primary_release_year=${yr}&without_genres=99&include_adult=false&language=es-AR`
        : `/discover/tv?sort_by=vote_count.desc&vote_count.gte=${TV_MIN_VOTES}&first_air_date_year=${yr}&without_genres=99,10763,10764,10767&language=es-AR`;
      const first = await tmdb(q + "&page=1");
      if (!first) return;
      const pages = Math.min(first.total_pages ?? 1, 500);
      const all = [first];
      await pool(Array.from({ length: pages - 1 }, (_, i) => i + 2), async (p) => { const r = await tmdb(`${q}&page=${p}`); if (r) all.push(r); }, 10);
      for (const r of all) for (const t of r.results ?? []) rows.push({
        id: (kind === "movie" ? "m" : "t") + t.id, tmdb_id: t.id, kind, title: t.title ?? t.name ?? "Sin título",
        year: year(t.release_date ?? t.first_air_date), poster_path: t.poster_path, popularity: t.popularity ?? 0,
      });
    });
    await upsert("titles", rows, "id");
    y += years.length;
    await setState(kind, { year: y, done: y > LAST_YEAR });
  }
  return { etapa: `catálogo ${kind}`, hasta: y };
}

// Etapa 3: elencos (y fotos de perfil) de los títulos pendientes, los más populares primero
async function casts() {
  const { data: ids, error } = await sb.rpc("claim_titles", { n: CAST_BATCH });
  if (error) throw error;
  if (!ids?.length) { await setState("casts", { done: true }); return { etapa: "elencos", listo: true }; }
  const people = new Map<number, Record<string, unknown>>(), credits: Record<string, unknown>[] = [];
  await pool(ids as string[], async (tid) => {
    const movie = tid[0] === "m", n = tid.slice(1);
    const r = await tmdb(movie ? `/movie/${n}/credits?language=es-AR` : `/tv/${n}/aggregate_credits?language=es-AR`);
    if (!r) return;
    const cast = (r.cast ?? [])
      .filter((c: any) => !SELF.test(c.character ?? c.roles?.[0]?.character ?? ""))
      .sort((a: any, b: any) => movie ? (a.order ?? 999) - (b.order ?? 999) : (b.total_episode_count ?? 0) - (a.total_episode_count ?? 0))
      .slice(0, MAX_CAST);
    for (const c of cast) {
      people.set(c.id, { id: c.id, name: c.name, profile_path: c.profile_path, popularity: c.popularity ?? 0 });
      credits.push({ person_id: c.id, title_id: tid });
    }
  });
  await upsert("people", [...people.values()], "id");
  await upsert("credits", credits, "person_id,title_id");
  return { etapa: "elencos", titulos: ids.length, personas: people.size };
}

Deno.serve(async (req) => {
  // La clave vive en una fila privada de precarga_estado (solo la ven el cron y esta función)
  const key = (await getState("clave"))?.key;
  if (!key || req.headers.get("x-precarga-key") !== key) return new Response("no", { status: 401 });
  const started = Date.now();
  try {
    const movie = await getState("movie");
    if (!movie.done) return Response.json(await discover("movie", started));
    const tv = await getState("tv");
    if (!tv.done) return Response.json(await discover("tv", started));
    const c = await getState("casts");
    if (!c.done) return Response.json(await casts());
    return Response.json({ etapa: "terminado" });
  } catch (e) {
    return Response.json({ error: String((e as Error).message ?? e) }, { status: 500 });
  }
});
