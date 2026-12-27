// Connexion par identifiant et mot de passe, puis accès aux données dans Supabase.
// app.js ne connaît que window.claude.use('db' | 'sample' | 'downloads') et window.Compte.
{
const {url, cle, ia} = window.CONFIG, vue = document.querySelector('#vue');
const COLS = ['base','suivi','ajouts','clients','contrats','coches','reglages','mails','modele'];
let sb, lance = false, recuperation = false;

const MSG = {invalid_credentials:'Identifiant ou mot de passe incorrect.', email_not_confirmed:'Cette adresse n’est pas encore confirmée.', over_request_rate_limit:'Trop d’essais. Attends quelques minutes.', over_email_send_rate_limit:'Trop d’e-mails demandés. Réessaie dans une heure.', weak_password:'Ce mot de passe est trop simple. Choisis-en un plus long.', same_password:'Choisis un mot de passe différent de l’actuel.'};
const dire = e => MSG[e?.code] || 'Connexion impossible. Vérifie ta connexion internet et réessaie.';

function porte(html, envoyer) {
  document.body.className = 'hors';
  vue.innerHTML = `<div class="porte"><form novalidate>${html}<div role="alert"></div></form></div>`;
  const f = vue.querySelector('form'), al = f.querySelector('[role=alert]'), bt = f.querySelector('button.fort');
  const dit = t => { al.textContent = t; };
  f.addEventListener('submit', async e => {
    e.preventDefault(); e.stopPropagation(); if (bt.disabled) return;
    bt.disabled = true; dit('');
    try { await envoyer(f, dit); } catch (err) { dit(dire(err)); } finally { bt.disabled = false; }
  });
  f.querySelector('input')?.focus();
  return {f, dit};
}
const texte = (titre, corps, bouton) => porte(`<h1>${titre}</h1><p>${corps}</p><button class="fort">${bouton}</button>`, () => location.reload());

// Un identifiant simple correspond à une adresse interne, qui ne reçoit pas de courrier.
const INTERNE = '@compte.invalid', adresse = v => v.includes('@') ? v : v.toLowerCase() + INTERNE;
function entrer() {
  const {f, dit} = porte(`<h1>Scalyweb</h1>
    <label>Identifiant<input name="ident" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
    <label>Mot de passe<input name="mdp" type="password" autocomplete="current-password" required></label>
    <button class="fort">Se connecter</button>
    <button type="button" class="lien">Mot de passe oublié</button>`, async f => {
    const ident = f.ident.value.trim(), password = f.mdp.value, email = adresse(ident);
    if (!ident || !password) return dit('Remplis ton identifiant et ton mot de passe.');
    const {error} = await sb.auth.signInWithPassword({email, password});
    if (error) throw error;
    const {data:{user}} = await sb.auth.getUser();
    if (user?.user_metadata?.mdp_provisoire) return nouveauMdp(() => ouvrir().catch(() => location.reload()));
    await ouvrir();
  });
  f.querySelector('.lien').addEventListener('click', async () => {
    const email = f.ident.value.trim();
    if (!email) { dit('Écris d’abord ton identifiant, puis clique à nouveau.'); return f.ident.focus(); }
    if (!email.includes('@')) return dit('Ce compte n’a pas d’adresse e-mail. Change le mot de passe depuis supabase.com, ou demande à Claude.');
    const {error} = await sb.auth.resetPasswordForEmail(email, {redirectTo:location.origin + location.pathname});
    dit(error ? dire(error) : 'Si un compte existe avec cette adresse, un lien vient d’être envoyé. Ouvre-le dans ce navigateur.');
  });
}
function nouveauMdp(passer) {
  const {f} = porte(`<h1>Nouveau mot de passe</h1>${passer ? '<p>Ton mot de passe actuel est provisoire et facile à deviner. Choisis-en un que toi seul connais.</p>' : ''}
    <label>Nouveau mot de passe, 8 caractères au moins<input name="mdp" type="password" autocomplete="new-password" required></label>
    <button class="fort">Enregistrer</button>${passer ? '<button type="button" class="lien">Plus tard</button>' : ''}`, async (f, dit) => {
    if (f.mdp.value.length < 8) return dit('Il faut au moins 8 caractères.');
    const {error} = await sb.auth.updateUser({password:f.mdp.value, data:{mdp_provisoire:false}});
    if (error) throw error;
    location.replace(location.pathname);
  });
  if (passer) f.querySelector('.lien').addEventListener('click', passer);
}

/* ---------- données ---------- */
const lireCol = async c => {
  const l = [];
  for (let de = 0; ; de += 1000) {
    const {data, error} = await sb.from('documents').select('id,data').eq('collection', c).order('id').range(de, de + 999);
    if (error) throw error;
    l.push(...data); if (data.length < 1000) return l;
  }
};
const suivis = new Map();
let ecritures = 0, enVol = 0;
async function relire(c) {
  for (let i = 0; i < 5; i++) {
    const n = ecritures, l = await lireCol(c);
    if (n !== ecritures || enVol) { await new Promise(r => setTimeout(r, 400)); continue; } // une saisie est partie entre-temps
    suivis.get(c).ok({docs:l.map(d => ({id:d.id, data:() => d.data})), metadata:{fromCache:false}});
    return;
  }
}
const ecrit = async f => { ecritures++; enVol++; try { const {error} = await f(); if (error) throw error; } finally { enVol--; ecritures++; } };
const db = {
  collection: c => ({onSnapshot:(ok, ko) => { suivis.set(c, {ok}); relire(c).catch(ko); }}),
  doc: p => {
    const [collection, id] = p.split('/');
    const fusionner = data => ecrit(() => sb.rpc('fusionner', {p_collection:collection, p_id:id, p_data:data}));
    return {set:fusionner, update:fusionner, delete:() => ecrit(() => sb.from('documents').delete().match({collection, id}))};
  }
};
let vu = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !lance || Date.now() - vu < 20000) return;
  vu = Date.now(); for (const c of suivis.keys()) relire(c).catch(() => {});
});

/* ---------- IA et fichiers ---------- */
async function fonction(nom, corps, signal) {
  const {data:{session}} = await sb.auth.getSession();
  if (!session) throw {code:'session_expired'};
  let r, j;
  try {
    r = await fetch(`${url}/functions/v1/${nom}`, {method:'POST', signal, headers:{'content-type':'application/json', apikey:cle, authorization:'Bearer ' + session.access_token}, body:JSON.stringify(corps)});
    j = await r.json();
  } catch { throw {code:signal?.aborted ? 'cancelled' : 'reseau'}; }
  if (!r.ok) throw {code:j?.code || (r.status === 401 ? 'session_expired' : 'erreur')};
  return j;
}
const sample = {json:async (prompt, {signal} = {}) => (await fonction('redaction', {prompt}, signal)).resultat};
const rpc = async n => { const {data, error} = await sb.rpc(n); if (error) throw error; return data; };
const messagerie = {
  etat:() => rpc('ma_messagerie'), oublier:() => rpc('oublier_messagerie'),
  connecter:x => fonction('mail', {action:'connecter', ...x}),
  examiner:async site => (await fonction('examen', {sites:[site]})).resultats[0],
  envoyer:async x => { try { return await fonction('mail', {action:'envoyer', ...x}); } finally { await relire('mails').catch(() => {}); } }
};
const downloads = {save:async ({filename, data}) => {
  const a = document.createElement('a'), u = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
  a.href = u; a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 30000);
}};
window.claude = {use:async n => ({db, sample:ia ? sample : null, downloads})[n] ?? null};

/* ---------- ouverture ---------- */
function importer() {
  porte(`<h1>Transférer tes données</h1><p>Ta base est vide. Choisis le fichier « donnees-agence.json » ou une sauvegarde.</p>
    <label>Fichier<input name="fichier" type="file" accept=".json,application/json" required></label>
    <button class="fort">Transférer</button>`, async (f, dit) => {
    let docs;
    try { docs = JSON.parse(await f.fichier.files[0].text()).documents; } catch {}
    if (!Array.isArray(docs) || !docs.some(d => d.collection === 'modele') || !docs.every(d => COLS.includes(d.collection) && d.id && d.data)) return dit('Ce fichier n’est pas une sauvegarde de l’application.');
    // Le modèle part en dernier : s’il est là, tout le reste y est aussi.
    docs = [...docs.filter(d => d.collection !== 'modele'), ...docs.filter(d => d.collection === 'modele')];
    for (let i = 0; i < docs.length; i += 100) {
      dit(`Transfert : ${i} sur ${docs.length}`);
      const {error} = await sb.from('documents').upsert(docs.slice(i, i + 100).map(({collection, id, data}) => ({collection, id, data})));
      if (error) throw error;
    }
    await ouvrir();
  });
}
async function ouvrir() {
  if (lance || recuperation) return;
  const {data:acces, error} = await sb.rpc('mon_acces');
  if (error) throw error;
  if (!acces) { await sb.auth.signOut({scope:'local'}); return texte('Accès refusé', 'Ce compte n’est pas autorisé à ouvrir l’application.', 'Revenir'); }
  const modele = (await lireCol('modele'))[0];
  if (!modele) return importer();
  const {data:{session}} = await sb.auth.getSession();
  if (lance) return; lance = true;
  window.MODELE = modele.data;
  window.Compte = {
    messagerie,
    email:session.user.email.replace(INTERNE, ''), changer:() => { location.hash = ''; nouveauMdp(); },
    sortir:async () => { await sb.auth.signOut({scope:'local'}); },
    sauvegarde:async () => { const documents = []; for (const c of COLS) for (const d of await lireCol(c)) documents.push({collection:c, id:d.id, data:d.data}); return JSON.stringify({date:new Date().toISOString(), documents}); }
  };
  document.body.className = ''; vue.innerHTML = '<p class="charge">Chargement de tes données…</p>';
  const s = document.createElement('script'); s.src = 'app.js'; document.body.append(s);
}

if (!url || !cle) texte('Bientôt prêt', 'L’application n’est pas encore reliée à sa base de données.', 'Recharger');
else {
  sb = supabase.createClient(url, cle, {auth:{flowType:'pkce'}});
  sb.auth.onAuthStateChange(ev => {
    if (ev === 'PASSWORD_RECOVERY') { recuperation = true; nouveauMdp(); }
    if (ev === 'SIGNED_OUT' && lance) location.replace(location.pathname);
  });
  (async () => {
    const {data:{session}} = await sb.auth.getSession();
    await new Promise(r => setTimeout(r)); // laisse passer PASSWORD_RECOVERY
    if (recuperation) return;
    if (session) await ouvrir(); else entrer();
  })().catch(() => texte('Connexion impossible', 'La base de données ne répond pas. Si l’application n’a pas servi depuis une semaine, elle est peut-être en pause : relance-la depuis supabase.com.', 'Réessayer'));
}
}
