// Vérification régulière des entreprises, lancée chaque nuit par la base (pg_cron).
// Sources : registre des entreprises et BODACC. Seules les fiches « base » sont modifiées,
// jamais le suivi, les clients ni les notes. Une entreprise écartée ne revient pas seule dans la liste.
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

type Fiche = Record<string, unknown> & { id: string; siren?: string; prio?: string; verifie?: string };
type Avis = { id: string; registre: string[]; familleavis: string; typeavis: string; dateparution: string; jugement: string | null; url_complete: string };
type Constat = { etat: string; motif: string; source: string; sourceUrl: string; registre?: string };

const REGISTRE = "https://recherche-entreprises.api.gouv.fr/search";
const BODACC = "https://bodacc-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/annonces-commerciales/records";
const CHAMPS = ["etat", "motif", "source", "sourceUrl", "verifie", "registre", "siren", "prio", "prioAvant"];
const rep = (status: number, corps: unknown) => Response.json(corps, { status });
const attendre = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jour = (decalage = 0) => new Date(Date.now() + decalage * 86_400_000).toISOString().slice(0, 10);
const fr = (d: string) => d.split("-").reverse().join("/");

async function lire(url: string) {
  for (let essai = 0; ; essai++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return await r.json();
    await r?.body?.cancel();
    if (essai === 2) throw new Error(`${new URL(url).hostname} ${r?.status ?? "injoignable"}`);
    await attendre(1500 * (essai + 1));
  }
}

async function annonces(sirens: string[], depuis: string) {
  const parSiren = new Map<string, Avis[]>();
  for (let i = 0; i < sirens.length; i += 50) {
    const where = `registre in (${sirens.slice(i, i + 50).map((s) => `"${s}"`).join(",")}) and familleavis in ("collective","radiation") and dateparution >= date'${depuis}'`;
    const j = await lire(`${BODACC}?${new URLSearchParams({ where, limit: "100", order_by: "dateparution desc", select: "id,registre,familleavis,typeavis,dateparution,jugement,url_complete" })}`);
    if (j.total_count > 100) throw new Error("BODACC : trop d'annonces pour un seul lot");
    for (const a of j.results as Avis[]) for (const s of new Set(a.registre.map((x) => x.replace(/\s/g, "")))) parSiren.set(s, [...(parSiren.get(s) ?? []), a]);
  }
  return parSiren;
}

// Ce qui a changé, ou null si rien de nouveau.
function constater(siren: string, e: Record<string, unknown>, avis: Avis[]): Constat | null {
  const officiel = { source: "Annuaire des Entreprises (registre officiel)", sourceUrl: `https://annuaire-entreprises.data.gouv.fr/entreprise/${siren}` };
  const publies = avis.filter((a) => a.typeavis === "annonce").map((a) => {
    let j: Record<string, string> = {};
    try { j = JSON.parse(a.jugement ?? "{}") ?? {}; } catch { /* annonce sans jugement lisible */ }
    return { a, nature: j.nature ?? "", le: /^\d{4}-\d\d-\d\d$/.test(j.date ?? "") ? j.date : a.dateparution };
  });
  const legal = (x: { a: Avis }) => ({ source: "BODACC (annonces officielles)", sourceUrl: x.a.url_complete });
  const trouver = (r: RegExp) => publies.find((x) => x.a.familleavis === "collective" && r.test(x.nature) && !/mettant fin|infirm|rétract/i.test(x.nature));

  const liq = trouver(/liquidation judiciaire|insuffisance d'actif/i);
  if (liq) return { etat: "À écarter", registre: "Liquidation judiciaire", motif: `Liquidation judiciaire, annonce du ${fr(liq.a.dateparution)}`, ...legal(liq) };
  if (e.etat_administratif === "C" || e.nombre_etablissements_ouverts === 0) return { etat: "À écarter", registre: "Fermée", motif: `Entreprise fermée au registre officiel${typeof e.date_fermeture === "string" ? ` depuis le ${fr(e.date_fermeture)}` : ""}`, ...officiel };
  if (e.opposition_diffusion_commerciale === true) return { etat: "À écarter", registre: "Opposée à la prospection", motif: "A refusé la prospection au registre officiel", ...officiel };
  const red = trouver(/ouverture.*(redressement|sauvegarde)/i), plan = trouver(/plan de (redressement|sauvegarde)/i);
  if (plan && (!red || plan.le >= red.le)) return { etat: "Confirmée", motif: `Plan de redressement ou de sauvegarde du ${fr(plan.le)} : l’entreprise continue, mais elle est fragile`, ...legal(plan) };
  if (red) return { etat: "Incertaine", motif: `Redressement ou sauvegarde ouvert le ${fr(red.le)}`, ...legal(red) };
  const rad = publies.find((x) => x.a.familleavis === "radiation");
  if (rad && !avis.some((a) => a.familleavis === "radiation" && a.typeavis === "annulation" && a.dateparution >= rad.a.dateparution))
    return { etat: "Incertaine", motif: `Radiation publiée le ${fr(rad.a.dateparution)}, mais encore ouverte au registre des entreprises`, ...legal(rad) };
  return null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return rep(405, { code: "methode" });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: permis, error } = await sb.rpc("jeton_valide", { p_jeton: req.headers.get("x-jeton") ?? "" });
  if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
  if (permis !== true) return rep(401, { code: "jeton" });

  const d = await req.json().catch(() => ({}));
  const { data: docs, error: e1 } = await sb.from("documents").select("id,data").eq("collection", "base").order("id");
  if (e1) { console.error(e1.message); return rep(500, { code: "erreur" }); }
  const maj = new Map<string, Record<string, unknown>>(), aujourdhui = jour();
  const fiches = docs.flatMap((x) => x.data.rows as Fiche[]);
  let bilan: Record<string, unknown>;

  if (d.action === "importer") {
    const ids = new Set(fiches.map((f) => f.id));
    if (!Array.isArray(d.entreprises) || !d.entreprises.every((x: Fiche) => ids.has(x?.id) && ["Confirmée", "Incertaine", "À écarter"].includes(x.etat as string) && (x.prio === "E") === (x.etat === "À écarter"))) return rep(400, { code: "demande" });
    for (const x of d.entreprises) maj.set(x.id, Object.fromEntries(CHAMPS.filter((k) => typeof x[k] === "string").map((k) => [k, x[k]])));
    bilan = { importees: maj.size };
  } else {
    // Chaque nuit, les fiches les plus anciennes d'abord : toute la liste repasse environ une fois par semaine.
    const max = Math.min(Number(d.max) || 150, 200), limite = jour(-(Number.isFinite(d.age) ? d.age : 6));
    const lot = fiches.filter((f) => f.prio !== "E" && /^\d{9}$/.test(f.siren ?? "") && (f.verifie ?? "") <= limite)
      .sort((a, b) => (a.verifie ?? "").localeCompare(b.verifie ?? "") || a.id.localeCompare(b.id)).slice(Number(d.saut) || 0).slice(0, max);
    if (!lot.length) return rep(200, { verifiees: 0 });
    let avis: Map<string, Avis[]>;
    const anciennes = lot.map((f) => f.verifie || "2026-12-24").sort();
    const depuis = new Date(Date.parse(anciennes[0]) - 14 * 86_400_000).toISOString().slice(0, 10);
    try { avis = await annonces([...new Set(lot.map((f) => f.siren!))], depuis); } catch (e) { console.error(String(e)); return rep(502, { code: "source" }); }
    const erreurs: string[] = [], changements: unknown[] = [];
    for (const f of lot) {
      try {
        const { results } = await lire(`${REGISTRE}?per_page=1&q=${f.siren}`);
        const e = results.find((x: { siren: string }) => x.siren === f.siren);
        const c = e ? constater(f.siren!, e, avis.get(f.siren!) ?? []) : { etat: "Incertaine", motif: "Ne figure plus dans le registre public", source: "", sourceUrl: "" };
        const change = c && c.motif !== f.motif && !(c.etat === f.etat && c.sourceUrl === f.sourceUrl);
        maj.set(f.id, { verifie: aujourdhui, ...(change ? { ...c, change: aujourdhui, ...(c.etat === "À écarter" ? { prio: "E", prioAvant: f.prio } : {}) } : {}) });
        if (change) changements.push({ id: f.id, nom: f.nom, avant: f.etat, etat: c.etat, motif: c.motif });
      } catch (e) {
        erreurs.push(`${f.id} ${e instanceof Error ? e.message : e}`);
        if (erreurs.length >= 10) break; // la source ne répond plus : on reprendra la nuit suivante
      }
      await attendre(160);
    }
    if (erreurs.length) console.error("non vérifiées", erreurs.join(" ; "));
    bilan = { verifiees: maj.size, changements, erreurs: erreurs.length };
    if (d.essai) return rep(200, { ...bilan, essai: true });
  }

  for (const x of docs) {
    if (!x.data.rows.some((f: Fiche) => maj.has(f.id))) continue;
    const data = { ...x.data, rows: x.data.rows.map((f: Fiche) => ({ ...f, ...maj.get(f.id) })) };
    const { error } = await sb.from("documents").update({ data, modifie_le: new Date().toISOString() }).match({ collection: "base", id: x.id });
    if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
  }
  console.log(JSON.stringify(bilan));
  return rep(200, bilan);
});
