// Connexion de la messagerie et envoi d'un mail validé dans l'application.
// Un appel envoie un seul mail, à une seule adresse. Rien ne part sans cet appel.
import nodemailer from "npm:nodemailer@11.1.0";
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

const cors = {
  "access-control-allow-origin": "*", // l'accès est contrôlé par la session, pas par l'origine
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const rep = (status: number, corps: unknown) => Response.json(corps, { status, headers: cors });
const ADRESSE = /^[^\s@,;:<>()"\\]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
const SERVEUR = /^([a-z0-9-]+\.)+[a-z]{2,}$/i;
const txt = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v.trim() : "";
// Supabase bloque les ports 25 et 587 : seul le port 465, chiffré, est utilisé.
const transport = (host: string, user: string, pass: string) =>
  nodemailer.createTransport({
    host, port: 465, secure: true, auth: { user, pass },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  });
// Un mot de passe copié depuis une page web contient souvent des espaces ou des caractères invisibles.
const INVISIBLES = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
const nettoyer = (mdp: string, serveur: string) => {
  const m = mdp.replace(INVISIBLES, "").trim();
  return serveur === "smtp.gmail.com" ? m.replace(/\s/g, "") : m;
};
// Traduit le refus du serveur. Seuls les codes sont journalisés, jamais l'adresse ni le mot de passe.
const motif = (e: unknown) => {
  const { code, responseCode, response } = e as { code?: string; responseCode?: number; response?: string };
  const detail = /\b[45]\.\d{1,3}\.\d{1,3}\b/.exec(response ?? "")?.[0] ?? "";
  console.error("refus", code, responseCode ?? "", detail);
  if (code !== "EAUTH") return "serveur";
  if (detail === "5.7.9") return "mdp_application";
  if (detail === "5.7.14") return "navigateur";
  if (responseCode && responseCode < 500) return "attendre";
  return "identifiants";
};
const cleServeur = () =>
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return rep(405, { code: "methode" });

  const url = Deno.env.get("SUPABASE_URL")!, autorisation = req.headers.get("authorization") ?? "";
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const sb = createClient(url, req.headers.get("apikey") ?? "-", { ...options, global: { headers: { Authorization: autorisation } } });
  const { data: membre, error } = await sb.rpc("mon_acces");
  if (error) return rep(401, { code: "session_expired" });
  if (membre !== true) return rep(403, { code: "not_granted" });
  const { data: { user } } = await sb.auth.getUser(autorisation.replace(/^Bearer /i, ""));
  if (!user) return rep(401, { code: "session_expired" });
  const admin = createClient(url, cleServeur(), options);

  const d = await req.json().catch(() => ({}));

  if (d.action === "connecter") {
    const adresse = txt(d.adresse, 200), nom = txt(d.nom, 100).replace(/[\r\n]/g, " "), serveur = txt(d.serveur, 200).toLowerCase(), mdp = nettoyer(txt(d.mdp, 500), serveur), identifiant = txt(d.identifiant, 200) || adresse;
    if (!ADRESSE.test(adresse) || !SERVEUR.test(serveur) || !mdp) return rep(400, { code: "demande" });
    const t = transport(serveur, identifiant, mdp);
    try {
      await t.verify();
    } catch (e) {
      return rep(422, { code: motif(e) });
    } finally {
      t.close();
    }
    const { error } = await admin.rpc("enregistrer_messagerie", { p_user: user.id, p_adresse: adresse, p_nom: nom, p_serveur: serveur, p_identifiant: identifiant, p_mdp: mdp });
    if (error) { console.error(error.message); return rep(500, { code: "erreur" }); }
    return rep(200, { adresse });
  }

  if (d.action === "envoyer") {
    const id = txt(d.id, 200), a = txt(d.a, 200), objet = txt(d.objet, 250).replace(/[\r\n]/g, " "), texte = txt(d.texte, 20_000), pied = txt(d.pied, 1_000);
    if (!id || !ADRESSE.test(a) || !objet || !texte || !pied) return rep(400, { code: "demande" });
    const { data: boite, error: e1 } = await admin.rpc("lire_messagerie", { p_user: user.id });
    if (e1) { console.error(e1.message); return rep(500, { code: "erreur" }); }
    if (!boite) return rep(409, { code: "messagerie_absente" });

    const mails = () => sb.from("documents");
    const { data: ligne } = await mails().select("data").match({ collection: "mails", id }).maybeSingle();
    if (!ligne) return rep(404, { code: "introuvable" });
    const { data: suivi } = await mails().select("data").match({ collection: "suivi", id: ligne.data.p ?? "" }).maybeSingle();
    if (["Refus", "Ne plus contacter"].includes(suivi?.data?.r)) return rep(409, { code: "opposition" });

    // Réserve le mail : deux clics ou deux onglets ne peuvent pas l'envoyer deux fois.
    const maj = { ...ligne.data, a, objet, texte, pied, de: boite.adresse, statut: "envoi", le: new Date().toISOString(), erreur: "" };
    const { data: pris, error: e2 } = await mails().update({ data: maj, modifie_le: maj.le })
      .match({ collection: "mails", id }).eq("data->>statut", "brouillon").select("id");
    if (e2) { console.error(e2.message); return rep(500, { code: "erreur" }); }
    if (!pris.length) return rep(409, { code: "deja" });
    const noter = async (x: Record<string, unknown>) => {
      const { error } = await mails().update({ data: { ...maj, ...x } }).match({ collection: "mails", id });
      if (error) console.error("statut du mail", error.message);
    };

    const t = transport(boite.serveur, boite.identifiant, boite.mdp);
    let ouvert = false;
    try {
      await t.verify();
      ouvert = true;
      await t.sendMail({
        from: { name: boite.nom, address: boite.adresse }, to: a, subject: objet, text: `${texte}\n\n-- \n${pied}`,
        list: { unsubscribe: { url: `mailto:${boite.adresse}?subject=stop` } },
        disableFileAccess: true, disableUrlAccess: true,
      });
    } catch (e) {
      const { code, command } = e as { code?: string; command?: string };
      console.error("envoi", code, command);
      // Une coupure pendant l'envoi ne dit pas si le mail est parti : l'utilisateur doit vérifier.
      const sur = !ouvert || code === "EAUTH" || code === "EENVELOPE";
      await noter(sur ? { statut: "brouillon", erreur: code === "EAUTH" ? "identifiants" : code === "EENVELOPE" ? "adresse" : "serveur" } : { statut: "incertain" });
      return rep(502, { code: !sur ? "incertain" : code === "EAUTH" ? "identifiants" : code === "EENVELOPE" ? "adresse" : "serveur" });
    } finally {
      t.close();
    }
    await noter({ statut: "envoyé" });
    return rep(200, { statut: "envoyé" });
  }
  return rep(400, { code: "demande" });
});
