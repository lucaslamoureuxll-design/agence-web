# Scalyweb

Application de gestion : tableau de bord, entreprises à contacter, mails, clients, devis et contrats, checklists.

- `docs/` : le site, servi tel quel par GitHub Pages (branche `main`, dossier `/docs`).
- `supabase/migrations/` : la base et ses règles d'accès. Seuls les comptes inscrits dans `private.membres` lisent ou modifient les données.
- `supabase/functions/redaction/` : la rédaction par l'IA. La clé Anthropic est dans les secrets Supabase (`ANTHROPIC_API_KEY`).
- `supabase/functions/mail/` : la connexion de la messagerie et l'envoi d'un mail validé, un par un, par SMTP (port 465, n'importe quel fournisseur). Le mot de passe est saisi dans « Mon profil », chiffré dans Vault, et n'est jamais relu par le site.
- `supabase/functions/verification/` : le contrôle automatique des entreprises (registre officiel et BODACC), lancé chaque nuit par `pg_cron`. À déployer sans vérification JWT : la fonction contrôle elle-même un jeton gardé dans Vault.
- `supabase/functions/decouverte/` : l'ajout automatique des entreprises qui se créent à moins de 15 km de Saint-Lô, un lot d'activités par nuit. À déployer sans vérification JWT, comme la précédente.
- `docs/formulaire.js` : le formulaire client en PDF à remplir, et la lecture des réponses (pdf-lib, licence MIT, dans `docs/vendor/`).

Aucune donnée de prospect ou de client, aucun modèle de contrat et aucune clé secrète ne doit entrer dans ce dépôt. `docs/config.js` ne contient que l'adresse du projet et la clé publique.

## Installer

1. Créer un projet Supabase et appliquer les migrations.
2. Authentification : créer le compte (identifiant `nom` = adresse `nom@compte.invalid`), désactiver les inscriptions, mettre l'adresse du site dans « Site URL ».
3. Autoriser le compte : `insert into private.membres (user_id) select id from auth.users where email = '…';`
4. Remplir `docs/config.js`.
5. GitHub, Settings, Pages : branche `main`, dossier `/docs`.
6. À la première connexion, choisir le fichier de données pour les transférer.

Rédaction par l'IA (facultatif) : déployer la fonction `redaction`, ajouter le secret `ANTHROPIC_API_KEY`, puis mettre `ia: true` dans `docs/config.js`.
