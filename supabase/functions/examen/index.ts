// Ouvre la page d'accueil du site d'une entreprise et relève seulement des défauts vérifiables.
// Un site qui refuse la visite ou répond de façon ambiguë est « inconnu » : on n'affirme rien.
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

const cors = {
  "access-control-allow-origin": "*", // l'accès est contrôlé par la session, pas par l'origine
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const rep = (status: number, corps: unknown) => Response.json(corps, { status, headers: cors });
const DOMAINE = /^([a-z0-9_-]+\.)+[a-z][a-z0-9-]*[a-z]$/i;
const permise = (u: URL) => /^https?:$/.test(u.protocol) && !u.port && !u.username && DOMAINE.test(u.hostname) && !/\.(local|internal|localhost|arpa)$/i.test(u.hostname);

async function lire(depart: string) {
  let u = new URL(depart);
  for (let i = 0; i < 6; i++) {
    if (!permise(u)) return { url: u, status: 0, html: "" };
    const r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(15_000), headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36", accept: "text/html,*/*;q=0.8", "accept-language": "fr-FR,fr;q=0.9" } });
    const suite = r.status >= 300 && r.status < 400 && r.headers.get("location");
    if (suite) { await r.body?.cancel(); u = new URL(suite, u); continue; }
    const morceaux: Uint8Array[] = []; let n = 0;
    if (/html/i.test(r.headers.get("content-type") ?? "html") && r.body) {
      for await (const m of r.body) { morceaux.push(m); if ((n += m.length) > 800_000) break; }
    } else await r.body?.cancel();
    return { url: u, status: r.status, html: new TextDecoder().decode(await new Blob(morceaux as BlobPart[]).arrayBuffer()) };
  }
  return { url: u, status: 0, html: "" };
}

export function relever(html: string, annee = new Date().getFullYear()) {
  const pb: string[] = [];
  const texte = html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&copy;|&#169;|&#xa9;/gi, "©").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
  if (/ce domaine est (à vendre|en vente)|domain (name )?is for sale|^\W*index of \//i.test(texte)) return { etat: "ok", pb: ["autre"], an: 0 };
  // Le bloc « Lorem ipsum / Servi le / Repas » des sites Solocal est dans le code mais caché aux visiteurs.
  if (/lorem ipsum/i.test(texte) && !/servi le\b/i.test(texte)) pb.push("lorem");
  if (texte.length < 1500 && /(site|page) (est )?(actuellement )?en (cours de )?(construction|maintenance|création)|under construction|coming soon/i.test(texte)) pb.push("construction");
  if (/<html|<body|<head/i.test(html) && html.length > 1000 && !/<meta[^>]+viewport/i.test(html)) pb.push("mobile");
  const ans = [...texte.matchAll(/(?:©|copyright|tous droits réservés)[^©]{0,30}?\b(20[012]\d)(?:\s*[-–/]\s*(20[012]\d))?/gi)].map((m) => Number(m[2] ?? m[1]));
  const an = ans.length ? Math.max(...ans) : 0;
  if (an && an <= annee - 3) pb.push("annee");
  return { etat: "ok", pb, an };
}

async function examiner(site: string) {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`); } catch { return { etat: "inconnu", pb: [], an: 0 }; }
  if (!permise(u)) return { etat: "inconnu", pb: [], an: 0 };
  let r: Awaited<ReturnType<typeof lire>> | undefined, panne = true;
  // Trois essais, en http et en https. Seuls un nom introuvable ou un serveur qui refuse prouvent la panne :
  // un délai dépassé ou une coupure peuvent venir d'un pare-feu qui bloque les visites automatiques.
  for (const [i, essai] of [u.href, u.href.replace(/^https?:/, u.protocol === "http:" ? "https:" : "http:"), u.href].entries()) {
    if (i === 2) await new Promise((f) => setTimeout(f, 3_000));
    try { r = await lire(essai); if (r.status) break; } catch (e) { if (!/dns|lookup|name or service|no address|connection refused/i.test(String(e) + String((e as Error).cause ?? ""))) panne = false; }
  }
  if (!r) return { etat: panne ? "hors" : "inconnu", pb: panne ? ["hors"] : [], an: 0 };
  if ([404, 410, 500, 502, 504, 521, 523, 530].includes(r.status)) return { etat: "hors", pb: ["hors"], an: 0 };
  if (r.status !== 200 || !r.html) return { etat: "inconnu", pb: [], an: 0 };
  const x = relever(r.html);
  if (r.url.protocol === "http:" && !x.pb.includes("autre")) {
    const sur = await lire(r.url.href.replace("http:", "https:")).then((s) => s.status === 200 && s.url.protocol === "https:", () => false);
    if (!sur) x.pb.push("https");
  }
  return x;
}

if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return rep(405, { code: "methode" });
  const url = Deno.env.get("SUPABASE_URL")!, autorisation = req.headers.get("authorization") ?? "", jeton = req.headers.get("x-jeton");
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const { data: permis, error } = jeton
    ? await createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default, options).rpc("jeton_valide", { p_jeton: jeton })
    : await createClient(url, req.headers.get("apikey") ?? "-", { ...options, global: { headers: { Authorization: autorisation } } }).rpc("mon_acces");
  if (error) return rep(401, { code: "session_expired" });
  if (permis !== true) return rep(403, { code: "not_granted" });
  const d = await req.json().catch(() => ({}));
  if (!Array.isArray(d.sites) || !d.sites.length || d.sites.length > 20 || !d.sites.every((s: unknown) => typeof s === "string" && s.length < 500)) return rep(400, { code: "demande" });
  return rep(200, { resultats: await Promise.all(d.sites.map((s: string) => examiner(s).catch((e) => { console.error(String(e)); return { etat: "inconnu", pb: [], an: 0 }; }))) });
});
