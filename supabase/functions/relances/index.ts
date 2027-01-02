// Envoi automatique des relances, lancé par la base (pg_cron). Un appel envoie au plus un mail.
// La base choisit la relance et la réserve (voir la migration « relances »). Juste avant l'envoi, la boîte Gmail est
// ouverte en lecture seule : si l'entreprise a écrit, la relance est retenue et Lucas la voit « à vérifier ».
import nodemailer from "npm:nodemailer@11.1.0";
import { ImapFlow } from "npm:imapflow@2.16.0";
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

type Boite = { adresse: string; nom: string; serveur: string; identifiant: string; mdp: string };
const rep = (status: number, corps: unknown) => Response.json(corps, { status });
const ADRESSE = /^[^\s@,;:<>()"\\]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
// Boîtes grand public : là, seule l'adresse exacte compte, pas le domaine.
const PUBLICS = /^(gmail|googlemail|orange|wanadoo|free|sfr|neuf|laposte|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|aol|bbox|numericable|club-internet|cegetel|aliceadsl|gmx|protonmail|proton|notaires|akeonet|nordnet)\./i;
const ABSENCE = /absen|automati|out of office|cong[eé]s|vacances|accus[eé] de r[eé]ception|bien re[cç]u/i;
const REBOND = /mailer-daemon|postmaster/i;

// Cherche un message reçu de l'entreprise depuis le premier mail : par adresse, par domaine, puis dans la discussion.
// Une réponse automatique d'absence n'est pas une réponse. Une adresse refusée retient aussi la relance.
async function reponse(boite: Boite, a: string, depuis: string): Promise<string> {
  if (boite.serveur !== "smtp.gmail.com") throw new Error("messagerie non lisible");
  const c = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: boite.identifiant, pass: boite.mdp }, logger: false, socketTimeout: 40_000, greetingTimeout: 15_000 });
  c.on("error", (e: Error) => console.error("imap", e.message));
  await c.connect();
  try {
    const dossiers = await c.list(), domaine = a.split("@")[1].toLowerCase(), jour = depuis.slice(0, 10).replaceAll("-", "/");
    const qui = PUBLICS.test(domaine) ? a : domaine;
    const tous = dossiers.find((d) => d.specialUse === "\\All"), indesirables = dossiers.find((d) => d.specialUse === "\\Junk"), corbeille = dossiers.find((d) => d.specialUse === "\\Trash");
    if (!tous || !indesirables) throw new Error("dossiers Gmail introuvables");
    for (const d of [tous, indesirables, corbeille]) {
      if (!d) continue;
      await c.mailboxOpen(d.path, { readOnly: true });
      const uids = new Set<number>(await c.search({ gmraw: `after:${jour} {from:${qui} (from:mailer-daemon "${a}")}` }, { uid: true }) || []);
      if (d === tous) {
        const envoyes = await c.search({ gmraw: `after:${jour} to:${a}` }, { uid: true }) || [];
        const fils = new Set<string>();
        if (envoyes.length) for await (const m of c.fetch(envoyes, { threadId: true }, { uid: true })) if (m.threadId) fils.add(m.threadId);
        for (const threadId of fils) for (const u of await c.search({ threadId }, { uid: true }) || []) uids.add(u);
      }
      if (!uids.size) continue;
      for await (const m of c.fetch([...uids], { envelope: true, headers: ["auto-submitted", "x-autoreply", "x-autorespond"] }, { uid: true })) {
        const de = (m.envelope?.from?.[0]?.address ?? "").toLowerCase(), objet = m.envelope?.subject ?? "", entetes = m.headers?.toString() ?? "";
        if (!de || de === boite.adresse.toLowerCase()) continue;
        if (!REBOND.test(de) && (/auto-submitted:\s*auto|x-autore/i.test(entetes) || (!/^re\s*:/i.test(objet) && ABSENCE.test(objet)))) continue;
        const quand = m.envelope?.date ? new Date(m.envelope.date).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" }) : "";
        return REBOND.test(de) ? `Adresse refusée par le serveur${quand ? ` le ${quand}` : ""}. Relance retenue.` : `Cette entreprise t’a écrit${quand ? ` le ${quand}` : ""}. Lis sa réponse dans Gmail avant de la relancer.`;
      }
    }
    return "";
  } finally {
    await c.logout().catch(() => c.close());
  }
}

const pied = (moi: Record<string, string>, nom: string) => // le même que dans l'application
  `Message professionnel de ${[moi.nom?.trim() || nom, moi.marque || "Scalyweb"].filter(Boolean).join(", ")}${moi.siret ? `, SIRET ${moi.siret}` : ""}. J’ai trouvé les coordonnées de votre entreprise dans des sources publiques en ligne. Pour ne plus recevoir de message de ma part, répondez simplement « stop ».`;

Deno.serve(async (req) => {
  if (req.method !== "POST") return rep(405, { code: "methode" });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: permis, error } = await sb.rpc("jeton_valide", { p_jeton: req.headers.get("x-jeton") ?? "" });
  if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
  if (permis !== true) return rep(401, { code: "jeton" });

  const d = await req.json().catch(() => ({}));
  // Essai : cherche les réponses de quelques adresses, sans rien envoyer ni noter.
  if (Array.isArray(d.controle)) {
    const { data: boite, error } = await sb.rpc("relances_boite");
    if (error || !boite) return rep(409, { code: "messagerie_absente" });
    const r: Record<string, string> = {};
    try { for (const a of d.controle.slice(0, 6)) if (ADRESSE.test(a)) r[a] = await reponse(boite, a, "2026-12-30"); }
    catch (e) { return rep(502, { code: "lecture", detail: String((e as Error).message).slice(0, 200) }); }
    return rep(200, r);
  }

  const { data: r, error: e1 } = await sb.rpc("relance_suivante");
  if (e1) { console.error(e1.message); return rep(500, { code: "erreur" }); }
  if (!r) return rep(200, { rien: true });
  const boite = r.boite as Boite | null;
  if (!boite || !r.depuis || !ADRESSE.test(r.a)) return rep(409, { code: "messagerie_absente" });
  const finir = async (p_maj: unknown, p_reglage: unknown = null) => {
    const { error } = await sb.rpc("relance_finir", { p_id: r.id, p_maj, p_reglage });
    if (error) console.error("suite de la relance", error.message);
  };

  // Sans lecture possible de la boîte, rien ne part.
  let vu: string;
  try { vu = await reponse(boite, r.a, r.depuis); }
  catch (e) { console.error("lecture", (e as Error).message); await finir({}, { note: "Gmail n’a pas pu être lu : les relances attendent." }); return rep(502, { code: "lecture" }); }
  if (vu) { await finir({ averif: vu }, { note: "" }); return rep(200, { retenue: r.id }); }

  const bas = pied(r.moi ?? {}, boite.nom);
  const { data: pris, error: e2 } = await sb.rpc("relance_reserver", { p_id: r.id, p_modifie_le: r.modifie_le, p_pied: bas, p_de: boite.adresse });
  if (e2) { console.error(e2.message); return rep(500, { code: "erreur" }); }
  if (pris !== true) return rep(409, { code: "deja" });

  const t = nodemailer.createTransport({ host: boite.serveur, port: 465, secure: true, auth: { user: boite.identifiant, pass: boite.mdp }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 });
  let ouvert = false;
  try {
    await t.verify();
    ouvert = true;
    await t.sendMail({
      from: { name: boite.nom, address: boite.adresse }, to: r.a, subject: r.objet, text: `${r.texte}\n\n-- \n${bas}`,
      list: { unsubscribe: { url: `mailto:${boite.adresse}?subject=stop` } }, disableFileAccess: true, disableUrlAccess: true,
    });
  } catch (e) {
    const { code, command, responseCode, response } = e as { code?: string; command?: string; responseCode?: number; response?: string };
    console.error("envoi", code, command, responseCode);
    const limite = /5\.4\.5|4\.7\.|4\.2\.1|limit/i.test(response ?? ""), jour = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
    if (code === "EAUTH") await finir({ statut: "brouillon", le: "" }, { actif: false, note: "Gmail a refusé la connexion : relances arrêtées." });
    else if (limite) await finir({ statut: "brouillon", le: "" }, { repos: jour, note: "Gmail a demandé une pause : reprise demain." });
    else if (!ouvert) await finir({ statut: "brouillon", le: "" }, { note: "Gmail ne répondait pas : nouvel essai automatique." });
    else if (code === "EENVELOPE") await finir({ statut: "brouillon", le: "", erreur: "adresse" });
    else await finir({ statut: "incertain" }); // on ne sait pas si le mail est parti : jamais de deuxième essai
    return rep(502, { code: "envoi" });
  } finally {
    t.close();
  }
  await finir({ statut: "envoyé" }, { note: "" });
  return rep(200, { envoyee: r.id });
});
