// Oráculo de Darín: búsqueda de personas y camino más corto hasta Ricardo Darín.
// GET ?q=texto  -> candidatos de TMDB para el buscador
// GET ?id=123   -> camino más corto (persona -> película -> persona ... -> Ricardo Darín)
import { createClient } from "npm:@supabase/supabase-js@2";

const TMDB = "https://api.themoviedb.org/3";
const TOKEN = Deno.env.get("TMDB_TOKEN") ?? "";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const SKIP_GENRES = new Set([99, 10763, 10764, 10767]); // documental, noticias, reality, talk show
const SELF = /\b(self|himself|herself|themselves|él mismo|ella misma|sí mismo|si mismo|host|presentador|archive footage)\b/i;
const MAX_TITLES_PER_PERSON = 80, MAX_CAST_PER_TITLE = 30, BUDGET = 900, CONC = 16;
let DARIN = Number(Deno.env.get("DARIN_ID") ?? 0);

class Budget extends Error {}
let calls = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function tmdb(path: string) {
  if (++calls > BUDGET) throw new Budget("budget");
  for (let i = 0; i < 4; i++) {
    const r = await fetch(TMDB + path, { headers: { Authorization: `Bearer ${TOKEN}`, accept: "application/json" } });
    if (r.status === 429) { await sleep(800 * (i + 1)); continue; }
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`TMDB ${r.status} en ${path}`);
    return await r.json();
  }
  throw new Error("TMDB sin respuesta");
}
async function pool<T>(items: T[], fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONC, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const chunks = <T>(a: T[], n = 150) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
async function upsert(table: string, rows: Record<string, unknown>[], onConflict: string) {
  for (const c of chunks(rows, 500)) { const { error } = await sb.from(table).upsert(c, { onConflict, ignoreDuplicates: true }); if (error) throw error; }
}
// PostgREST devuelve como máximo 1000 filas por pedido: paginamos.
async function allCredits(col: "person_id" | "title_id", vals: (string | number)[]) {
  const rows: { person_id: number; title_id: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("credits").select("person_id,title_id").in(col, vals).order("person_id").order("title_id").range(from, from + 999);
    if (error) throw error;
    rows.push(...data!);
    if (data!.length < 1000) return rows;
  }
}
const year = (d?: string) => (d && /^\d{4}/.test(d) ? Number(d.slice(0, 4)) : null);

async function resolveDarin() {
  if (DARIN) return DARIN;
  const r = await tmdb(`/search/person?query=${encodeURIComponent("Ricardo Darín")}&language=es-AR`);
  const best = (r?.results ?? []).filter((p: any) => p.known_for_department === "Acting" && /^ricardo dar[ií]n$/i.test(p.name)).sort((a: any, b: any) => b.popularity - a.popularity)[0];
  if (!best) throw new Error("No encontré a Ricardo Darín en TMDB");
  DARIN = best.id;
  await upsert("people", [{ id: best.id, name: best.name, profile_path: best.profile_path, popularity: best.popularity }], "id");
  return DARIN;
}
async function ensurePerson(id: number) {
  const { data } = await sb.from("people").select("id").eq("id", id).maybeSingle();
  if (data) return true;
  const p = await tmdb(`/person/${id}?language=es-AR`);
  if (!p) return false;
  await upsert("people", [{ id: p.id, name: p.name, profile_path: p.profile_path, popularity: p.popularity ?? 0 }], "id");
  return true;
}

// Persona -> títulos
async function expandPeople(ids: number[]) {
  const fetched = new Set<number>();
  for (const c of chunks(ids)) { const { data, error } = await sb.from("people").select("id").in("id", c).not("credits_fetched_at", "is", null); if (error) throw error; data!.forEach((r) => fetched.add(r.id)); }
  const missing = ids.filter((id) => !fetched.has(id));
  const titles: Record<string, unknown>[] = [], credits: Record<string, unknown>[] = [], done: number[] = [];
  let stop: unknown = null;
  try { await pool(missing, async (pid) => {
    const r = await tmdb(`/person/${pid}/combined_credits?language=es-AR`);
    done.push(pid);
    if (!r) return;
    const cast = (r.cast ?? []).filter((c: any) =>
      (c.media_type === "movie" || c.media_type === "tv") &&
      !(c.genre_ids ?? []).some((g: number) => SKIP_GENRES.has(g)) &&
      !SELF.test(c.character ?? "") &&
      !(c.media_type === "tv" && (c.episode_count ?? 0) < 2));
    const seen = new Set<string>();
    for (const c of cast.sort((a: any, b: any) => (b.popularity ?? 0) - (a.popularity ?? 0))) {
      const id = (c.media_type === "movie" ? "m" : "t") + c.id;
      if (seen.has(id)) continue; seen.add(id);
      if (seen.size > MAX_TITLES_PER_PERSON) break;
      titles.push({ id, tmdb_id: c.id, kind: c.media_type, title: c.title ?? c.name ?? "Sin título", year: year(c.release_date ?? c.first_air_date), poster_path: c.poster_path, popularity: c.popularity ?? 0 });
      credits.push({ person_id: pid, title_id: id });
    }
  }); } catch (e) { if (e instanceof Budget) stop = e; else throw e; }
  await upsert("titles", titles, "id");
  await upsert("credits", credits, "person_id,title_id");
  for (const c of chunks(done)) await sb.from("people").update({ credits_fetched_at: new Date().toISOString() }).in("id", c);
  if (stop) throw stop;
  const out = new Map<number, string[]>();
  for (const c of chunks(ids)) {
    for (const r of await allCredits("person_id", c)) (out.get(r.person_id) ?? out.set(r.person_id, []).get(r.person_id)!).push(r.title_id);
  }
  return out;
}

// Título -> personas
async function expandTitles(ids: string[]) {
  const fetched = new Set<string>();
  for (const c of chunks(ids)) { const { data, error } = await sb.from("titles").select("id").in("id", c).not("cast_fetched_at", "is", null); if (error) throw error; data!.forEach((r) => fetched.add(r.id)); }
  const missing = ids.filter((id) => !fetched.has(id));
  const people: Record<string, unknown>[] = [], credits: Record<string, unknown>[] = [], done: string[] = [];
  let stop: unknown = null;
  try { await pool(missing, async (tid) => {
    const movie = tid[0] === "m", n = tid.slice(1);
    const r = await tmdb(movie ? `/movie/${n}/credits?language=es-AR` : `/tv/${n}/aggregate_credits?language=es-AR`);
    done.push(tid);
    if (!r) return;
    const cast = (r.cast ?? [])
      .filter((c: any) => !SELF.test(c.character ?? c.roles?.[0]?.character ?? ""))
      .sort((a: any, b: any) => movie ? (a.order ?? 999) - (b.order ?? 999) : (b.total_episode_count ?? 0) - (a.total_episode_count ?? 0))
      .slice(0, MAX_CAST_PER_TITLE);
    for (const c of cast) {
      people.push({ id: c.id, name: c.name, profile_path: c.profile_path, popularity: c.popularity ?? 0 });
      credits.push({ person_id: c.id, title_id: tid });
    }
  }); } catch (e) { if (e instanceof Budget) stop = e; else throw e; }
  await upsert("people", people, "id");
  await upsert("credits", credits, "person_id,title_id");
  for (const c of chunks(done)) await sb.from("titles").update({ cast_fetched_at: new Date().toISOString() }).in("id", c);
  if (stop) throw stop;
  const out = new Map<string, number[]>();
  for (const c of chunks(ids)) {
    for (const r of await allCredits("title_id", c)) (out.get(r.title_id) ?? out.set(r.title_id, []).get(r.title_id)!).push(r.person_id);
  }
  return out;
}

// Nodos: "p123" persona, "m456"/"t789" título. Búsqueda en anchura desde los dos extremos.
async function shortestPath(target: number, darin: number): Promise<string[] | null> {
  const A = "p" + target, B = "p" + darin;
  if (A === B) return [A];
  const side = [
    { par: new Map<string, string | null>([[A, null]]), dist: new Map([[A, 0]]), front: [A] },
    { par: new Map<string, string | null>([[B, null]]), dist: new Map([[B, 0]]), front: [B] },
  ];
  for (let layer = 0; layer < 14; layer++) {
    const s = side[0].front.length <= side[1].front.length ? 0 : 1, me = side[s], other = side[1 - s];
    if (!me.front.length) return null;
    const isPerson = me.front[0][0] === "p";
    const nb = isPerson
      ? await expandPeople(me.front.map((x) => Number(x.slice(1)))).then((m) => new Map([...m].map(([k, v]) => ["p" + k, v])))
      : await expandTitles(me.front).then((m) => new Map([...m].map(([k, v]) => [k, v.map((p) => "p" + p)])));
    const next: string[] = [], meets: string[] = [];
    for (const u of me.front) for (const v of nb.get(u) ?? []) {
      if (me.par.has(v)) continue;
      me.par.set(v, u); me.dist.set(v, me.dist.get(u)! + 1); next.push(v);
      if (other.par.has(v)) meets.push(v);
    }
    me.front = next;
    if (meets.length) {
      const m = meets.sort((a, b) => me.dist.get(a)! + other.dist.get(a)! - (me.dist.get(b)! + other.dist.get(b)!))[0];
      const walk = (par: Map<string, string | null>, n: string) => { const r: string[] = []; for (let c: string | null = n; c; c = par.get(c) ?? null) r.push(c); return r; };
      const fromA = walk(side[0].par, m).reverse(), toB = walk(side[1].par, m).slice(1);
      return [...fromA, ...toB];
    }
  }
  return null;
}

async function describe(nodes: string[]) {
  const pids = nodes.filter((n) => n[0] === "p").map((n) => Number(n.slice(1)));
  const tids = nodes.filter((n) => n[0] !== "p");
  const [{ data: ps }, { data: ts }] = await Promise.all([
    sb.from("people").select("id,name,profile_path").in("id", pids),
    tids.length ? sb.from("titles").select("id,kind,title,year,poster_path").in("id", tids) : Promise.resolve({ data: [] as any[] }),
  ]);
  const P = new Map(ps!.map((p) => [p.id, p])), T = new Map(ts!.map((t: any) => [t.id, t]));
  return nodes.map((n) => n[0] === "p" ? { type: "person", ...P.get(Number(n.slice(1))) } : { type: "title", ...T.get(n) });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  calls = 0;
  try {
    if (!TOKEN) return json({ error: "Falta el secreto TMDB_TOKEN en el proyecto" }, 500);
    const u = new URL(req.url), q = u.searchParams.get("q"), idp = u.searchParams.get("id");
    const darin = await resolveDarin();
    if (q) {
      const r = await tmdb(`/search/person?query=${encodeURIComponent(q)}&language=es-AR&include_adult=false`);
      const res = (r?.results ?? [])
        .filter((p: any) => p.known_for_department === "Acting")
        .slice(0, 8)
        .map((p: any) => ({ id: p.id, name: p.name, profile_path: p.profile_path, known_for: (p.known_for ?? []).slice(0, 2).map((k: any) => k.title ?? k.name) }));
      return json({ results: res, darin_id: darin });
    }
    const id = Number(idp);
    if (!id) return json({ error: "Pasá ?q=nombre o ?id=persona" }, 400);
    // 1) Árbol precalculado: respuesta instantánea
    const { data: tree } = await sb.rpc("darin_path", { target: id });
    if (Array.isArray(tree) && tree.length) return json({ degree: (tree.length - 1) / 2, steps: tree, cached: true });
    const { data: hit } = await sb.from("paths").select("degree,steps").eq("person_id", id).maybeSingle();
    if (hit) return json({ degree: hit.degree, steps: hit.steps, cached: true });
    if (!(await ensurePerson(id))) return json({ error: "No encontré a esa persona en TMDB" }, 404);
    // 2) Persona fuera del árbol: bajamos su filmografía y la colgamos del compañero de elenco más cercano a Ricardo
    const { count } = await sb.from("darin_tree").select("person_id", { count: "exact", head: true });
    if (count) {
      const mine = (await expandPeople([id])).get(id) ?? [];
      if (mine.length) {
        const casts = await expandTitles(mine);
        const by = new Map<number, string>();
        for (const [t, ps] of casts) for (const p of ps) if (p !== id && !by.has(p)) by.set(p, t);
        let best: { person_id: number; degree: number } | null = null;
        for (const c of chunks([...by.keys()], 150)) {
          const { data } = await sb.from("darin_tree").select("person_id,degree").in("person_id", c).order("degree").limit(1);
          if (data?.[0] && (!best || data[0].degree < best.degree)) best = data[0];
        }
        if (best) {
          await sb.from("darin_tree").upsert({ person_id: id, degree: best.degree + 1, title_id: by.get(best.person_id), parent_id: best.person_id }, { onConflict: "person_id" });
          const { data: p2 } = await sb.rpc("darin_path", { target: id });
          if (Array.isArray(p2) && p2.length) return json({ degree: (p2.length - 1) / 2, steps: p2, cached: false, tmdb_calls: calls });
        }
      }
    }
    // 3) Último recurso: búsqueda en anchura desde las dos puntas
    const nodes = await shortestPath(id, darin);
    if (!nodes) return json({ error: "El oráculo no encontró un camino" }, 404);
    const steps = await describe(nodes);
    // Cada tramo final de un camino más corto también es el más corto: los guardamos todos.
    const rows = [];
    for (let i = 0; i < steps.length - 1; i += 2) rows.push({ person_id: (steps[i] as any).id, degree: (steps.length - 1 - i) / 2, steps: steps.slice(i) });
    if (rows.length) await sb.from("paths").upsert(rows, { onConflict: "person_id" });
    return json({ degree: (steps.length - 1) / 2, steps, cached: false, tmdb_calls: calls });
  } catch (e) {
    if (e instanceof Budget) return json({ error: "Este camino es muy largo para calcularlo de una vez. Probá de nuevo en un rato: el oráculo ya aprendió parte del recorrido." }, 503);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
