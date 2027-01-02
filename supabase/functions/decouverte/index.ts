// Ajout automatique des entreprises qui viennent de se créer autour de Saint-Lô, lancé par la base (pg_cron).
// Chaque jour couvre une partie des activités : le registre entier est relu en une semaine.
// Une entreprise qui a refusé la prospection au registre n'est jamais ajoutée. Les nouvelles fiches vont dans
// le document « base/nouvelles » ; rien d'autre n'est modifié.
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

type Fiche = Record<string, unknown> & { id: string; nom?: string; commune?: string; siren?: string; prio?: string };
type Etablissement = {
  activite_principale: string; adresse: string; code_postal: string; libelle_commune: string; latitude: string | null; longitude: string | null;
  etat_administratif: string; nom_commercial: string | null; liste_enseignes: string[] | null; statut_diffusion_etablissement: string;
};
type Entreprise = {
  siren: string; nom_complet: string; nom_raison_sociale: string | null; activite_principale: string; nature_juridique: string; date_creation: string | null;
  etat_administratif: string; statut_diffusion: string; opposition_diffusion_commerciale: boolean | null; matching_etablissements: Etablissement[];
};

const REGISTRE = "https://recherche-entreprises.api.gouv.fr/near_point";
const CENTRE = { lat: 49.1157, long: -1.0906 }, RAYON = 15, ANCIENNETE = 90; // km, jours
// Un lot par jour, du dimanche au samedi : sections du registre, ou codes précis quand la section est surtout hors sujet.
const LOTS: Record<string, string>[] = [
  { section_activite_principale: "A" }, { section_activite_principale: "F" }, { section_activite_principale: "G" },
  { section_activite_principale: "H,I,J" }, { section_activite_principale: "C" }, { section_activite_principale: "M" },
  { section_activite_principale: "N,S" },
];
const EN_PLUS: Record<number, string> = { 4: "68.31Z", 6: "93.29Z" };
// Du code d'activité au métier de la liste, le premier préfixe qui convient. Sans métier, l'entreprise n'est pas retenue
// (santé, associations, administrations, location de logements, holdings, livreurs…).
const METIERS: [string, RegExp][] = [
  ["Animaux", /^(01\.4[39]|47\.76)/],
  ["Paysage, élagage", /^(81\.30|02\.)/],
  ["Agriculture, vente à la ferme", /^0[13]\./],
  ["Boulangerie, pâtisserie", /^(10\.7|47\.24)/],
  ["Boucherie, traiteur, épicerie fine", /^(1[01]\.|47\.(11|2)|56\.21)/],
  ["Restaurant, bar, café", /^56\.(10|30)/],
  ["Hébergement touristique", /^55\./],
  ["Garage, carrosserie, auto", /^(45\.|33\.12)/],
  ["Maçonnerie, gros œuvre, terrassement", /^(43\.(1|99)|41\.2|42\.)/],
  ["Électricité", /^43\.21/],
  ["Plomberie, chauffage", /^43\.22/],
  ["Menuiserie, charpente", /^(43\.32|43\.91A|16\.)/],
  ["Couverture, zinguerie", /^43\.91/],
  ["Peinture, plâtrerie, sols", /^43\.3/],
  ["Rénovation, cuisine, dépannage", /^(43\.|95\.2[12])/],
  ["Beauté, bien-être", /^96\.(02B|04|09)/],
  ["Nettoyage, pressing, services", /^(81\.2|96\.01)/],
  ["Photo, événementiel", /^(74\.20|59\.11|82\.30|93\.29)/],
  ["Informatique, imprimerie", /^(18\.1|62\.0|63\.|58\.|95\.1)/],
  ["Architecture, bureau d’études, déco", /^(71\.1|74\.10|31\.)/],
  ["Conseil, droit, immobilier", /^(68\.31|69\.|70\.2|73\.|74\.[39]|78\.)/],
  ["Transport, taxi, déménagement", /^49\.(32|39|4)/],
  ["Couture, tapisserie, artisanat", /^(1[345]\.|2[35]\.|32\.|95\.2)/],
  ["Commerce de détail", /^(47\.(?!73|74)|46\.)/],
];
// Jamais ajoutés, au choix de Lucas : coiffeurs et barbiers, boulangeries, épiceries et alimentation générale, tabacs.
const EXCLUS = /^(96\.(02A|03)|10\.71[A-C]|47\.(11|24|26))/;
const metier = (naf: string) => EXCLUS.test(naf) ? undefined : METIERS.find(([, r]) => r.test(naf))?.[0];

const rep = (status: number, corps: unknown) => Response.json(corps, { status });
const attendre = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jour = (decalage = 0) => new Date(Date.now() + decalage * 86_400_000).toISOString().slice(0, 10);
const fr = (d: string) => d.split("-").reverse().join("/");
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const cle = (nom: unknown) => norm(nom).split(" ").sort().join(" "); // « Feurte Hugo » = « Hugo Feurte »
const casse = (s: string) => s.toLowerCase().replace(/(^|[\s\-'’(])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()).replace(/(?<=[\s-])(De|Du|Des|La|Le|Les|Sur|Et|En|Au|Aux|D|L)(?=[\s\-'’])/g, (x) => x.toLowerCase());

function distance(lat: number, long: number) {
  const r = Math.PI / 180, x = Math.sin((lat - CENTRE.lat) * r / 2) ** 2 + Math.cos(lat * r) * Math.cos(CENTRE.lat * r) * Math.sin((long - CENTRE.long) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

async function lire(params: Record<string, string>, page: number): Promise<{ results: Entreprise[]; total_pages: number }> {
  const url = `${REGISTRE}?${new URLSearchParams({ lat: String(CENTRE.lat), long: String(CENTRE.long), radius: String(RAYON), per_page: "25", minimal: "true", include: "matching_etablissements", ...params, page: String(page) })}`;
  for (let essai = 0; ; essai++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return await r.json();
    await r?.body?.cancel();
    if (essai === 2) throw new Error(`registre ${r?.status ?? "injoignable"}`);
    await attendre(1500 * (essai + 1));
  }
}

async function parcourir(params: Record<string, string>) {
  const premiere = await lire(params, 1), trouvees = [...premiere.results];
  let page = 2;
  await Promise.all([0, 1, 2].map(async (i) => {
    await attendre(i * 180);
    while (page <= premiere.total_pages) {
      const debut = Date.now();
      trouvees.push(...(await lire(params, page++)).results);
      await attendre(Math.max(0, 540 - (Date.now() - debut))); // trois lectures en parallèle, moins de 6 par seconde
    }
  }));
  return trouvees;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return rep(405, { code: "methode" });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: permis, error } = await sb.rpc("jeton_valide", { p_jeton: req.headers.get("x-jeton") ?? "" });
  if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
  if (permis !== true) return rep(401, { code: "jeton" });

  const d = await req.json().catch(() => ({}));
  const lot = Number.isInteger(d.lot) && LOTS[d.lot] ? d.lot : new Date().getUTCDay();
  let lues: Entreprise[];
  try {
    lues = await parcourir(LOTS[lot]);
    if (EN_PLUS[lot]) lues.push(...await parcourir({ activite_principale: EN_PLUS[lot] }));
  } catch (e) { console.error(String(e)); return rep(502, { code: "source" }); } // la semaine suivante reprendra ce lot

  // La base est lue après le registre, pour écrire sur un état frais.
  const { data: docs, error: e1 } = await sb.from("documents").select("collection,id,data").in("collection", ["base", "ajouts", "clients", "reglages"]);
  if (e1) { console.error(e1.message); return rep(500, { code: "erreur" }); }
  const fiches: Fiche[] = docs.flatMap((x) => x.collection === "reglages"
    ? x.id === "listenoire" ? Object.entries(x.data.e ?? {}).filter(([, n]) => (n as Fiche).le).map(([id, n]) => ({ ...(n as Fiche), id })) : [] // « stop » : jamais ajoutées
    : x.collection === "base" ? x.data.rows : x.collection === "ajouts" ? [{ ...x.data, id: x.id }] : [{ id: x.id, nom: x.data.f?.nom }]);
  const sirens = new Set(fiches.map((f) => f.siren).filter(Boolean));
  const noms = new Map<string, Set<string>>(); // une fiche sans SIREN se reconnaît au nom et à la commune
  for (const f of fiches) if (f.nom && f.prio !== "E") noms.set(cle(f.nom), (noms.get(cle(f.nom)) ?? new Set()).add(norm(f.commune)));
  const communes = new Map(fiches.filter((f) => f.commune).map((f) => [norm(f.commune), f.commune!]));
  const depuis = jour(-ANCIENNETE), aujourdhui = jour(), nouvelles: Fiche[] = [];
  let refus = 0;

  for (const e of lues) {
    const m = metier(e.activite_principale ?? "");
    if (!m || e.etat_administratif !== "A" || !e.date_creation || e.date_creation < depuis || /^[79]/.test(e.nature_juridique ?? "") || sirens.has(e.siren)) continue;
    const etab = (e.matching_etablissements ?? []).filter((x) => x.etat_administratif === "A" && x.latitude && x.longitude)
      .map((x) => ({ ...x, km: distance(Number(x.latitude), Number(x.longitude)) })).filter((x) => x.km <= RAYON).sort((a, b) => a.km - b.km)[0];
    if (!etab) continue;
    sirens.add(e.siren);
    if (e.opposition_diffusion_commerciale !== false || e.statut_diffusion !== "O" || etab.statut_diffusion_etablissement !== "O") { refus++; continue; }
    const officiel = casse(e.nom_raison_sociale || e.nom_complet.replace(/\s*\(.*$/, "")), enseigne = casse(etab.liste_enseignes?.[0] || etab.nom_commercial || "");
    if (/\b(tabac|boulangerie|epicerie)\b/.test(norm(`${officiel} ${enseigne}`))) continue; // un bar-tabac est déclaré comme bar
    const commune = communes.get(norm(etab.libelle_commune)) ?? casse(etab.libelle_commune);
    if ([officiel, enseigne].some((n) => { const c = n && noms.get(cle(n)); return c && (c.has(norm(commune)) || c.has("")); })) continue;
    nouvelles.push({
      id: `n${e.siren}`, nom: enseigne || officiel, metier: m, adresse: casse(etab.adresse.split(` ${etab.code_postal} `)[0]), commune, km: Math.round(etab.km * 10) / 10,
      siren: e.siren, prio: "B", web: "Présence web à vérifier", fiab: "Bonne", registre: "Active", etat: "Confirmée", verifie: aujourdhui, ajoutee: aujourdhui,
      motif: `${e.date_creation > aujourdhui ? "Création prévue" : "Entreprise créée"} le ${fr(e.date_creation)}`, source: "Annuaire des Entreprises (registre officiel)", sourceUrl: `https://annuaire-entreprises.data.gouv.fr/entreprise/${e.siren}`,
      ...(enseigne && cle(enseigne) !== cle(officiel) ? { constat: `Nom officiel : ${officiel}` } : {}),
    });
  }

  const bilan = { lot, lues: lues.length, ajoutees: nouvelles.map((f) => ({ id: f.id, nom: f.nom, metier: f.metier, commune: f.commune })), refus };
  if (nouvelles.length && !d.essai) {
    const rows = [...nouvelles, ...(docs.find((x) => x.collection === "base" && x.id === "nouvelles")?.data.rows ?? [])];
    const { error } = await sb.from("documents").upsert({ collection: "base", id: "nouvelles", data: { rows }, modifie_le: new Date().toISOString() });
    if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
  }
  console.log(JSON.stringify(bilan));
  return rep(200, d.essai ? { ...bilan, essai: true, fiches: nouvelles } : bilan);
});
