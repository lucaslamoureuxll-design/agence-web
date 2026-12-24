-- Mails aux entreprises. Le mot de passe de la messagerie reste chiffré dans Vault :
-- le navigateur ne peut jamais le relire, seule la fonction « mail » y a accès.
alter table public.documents drop constraint documents_collection_check;
alter table public.documents add constraint documents_collection_check
  check (collection in ('base','suivi','ajouts','clients','contrats','coches','reglages','mails','modele'));

create table private.messageries (
  user_id uuid primary key references auth.users (id) on delete cascade,
  adresse text not null,
  nom text not null default '',
  serveur text not null,
  identifiant text not null, -- souvent l'adresse, parfois autre chose chez un service d'envoi
  secret_id uuid not null,
  connectee_le timestamptz not null default now()
);
revoke all on private.messageries from public, anon, authenticated;

create function private.effacer_secret() returns trigger
language plpgsql security definer set search_path = ''
as $$ begin delete from vault.secrets where id = old.secret_id; return old; end $$;
revoke all on function private.effacer_secret() from public, anon, authenticated;
create trigger effacer_secret after delete on private.messageries
  for each row execute function private.effacer_secret();

-- Pour le site : l'état de la messagerie, sans le mot de passe.
create function public.ma_messagerie() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('adresse', adresse, 'nom', nom, 'serveur', serveur, 'connectee_le', connectee_le)
  from private.messageries where user_id = (select auth.uid()) and private.est_membre()
$$;
create function public.oublier_messagerie() returns void
language sql security definer set search_path = ''
as $$ delete from private.messageries where user_id = (select auth.uid()) $$;
revoke all on function public.ma_messagerie(), public.oublier_messagerie() from public, anon;
grant execute on function public.ma_messagerie(), public.oublier_messagerie() to authenticated;

-- Pour la fonction « mail » uniquement.
create function public.enregistrer_messagerie(p_user uuid, p_adresse text, p_nom text, p_serveur text, p_identifiant text, p_mdp text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  delete from private.messageries where user_id = p_user;
  insert into private.messageries (user_id, adresse, nom, serveur, identifiant, secret_id)
  values (p_user, p_adresse, p_nom, p_serveur, p_identifiant, vault.create_secret(p_mdp));
end $$;
create function public.lire_messagerie(p_user uuid) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('adresse', m.adresse, 'nom', m.nom, 'serveur', m.serveur, 'identifiant', m.identifiant, 'mdp', s.decrypted_secret)
  from private.messageries m join vault.decrypted_secrets s on s.id = m.secret_id where m.user_id = p_user
$$;
revoke all on function public.enregistrer_messagerie(uuid, text, text, text, text, text), public.lire_messagerie(uuid) from public, anon, authenticated;
grant execute on function public.enregistrer_messagerie(uuid, text, text, text, text, text), public.lire_messagerie(uuid) to service_role;
