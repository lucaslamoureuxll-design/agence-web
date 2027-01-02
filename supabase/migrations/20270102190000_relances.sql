-- Envoi automatique des relances, à la date notée dans le suivi (demande de Lucas, 2 janvier 2027).
-- Tout le tri est fait ici : au moindre doute, la relance ne part pas. La fonction « relances » cherche en plus une réponse dans Gmail. Les premiers mails ne sont jamais concernés.
-- Réglage « reglages/relances » : actif (arrêt général), repos (jour où Gmail a dit stop).

create function private.pareil(t text) returns text
language sql immutable set search_path = ''
as $$ select trim(regexp_replace(regexp_replace(lower(normalize(coalesce(t, ''), NFD)), '[\u0300-\u036f]', '', 'g'), '[^a-z0-9]+', ' ', 'g')) $$;

-- Ce qui identifie une entreprise, pour la comparer à la liste noire.
create function private.cles(x jsonb) returns text[]
language sql immutable set search_path = ''
as $$
  select array_remove(array_agg(c), null) from (
    select 's' || nullif(regexp_replace(x->>'siren', '\D', '', 'g'), '') c
    union all select 'm' || m from regexp_split_to_table(lower(x->>'email'), '[\s/;,]+') m where m like '%@%'
    union all select 't' || right(t, 9) from (values (regexp_replace(x->>'tel', '\D', '', 'g')), (regexp_replace(x->>'tel2', '\D', '', 'g'))) v(t) where length(t) >= 9
    union all select 'n' || n || '|' || v from (select private.pareil(x->>'nom') n, private.pareil(x->>'commune') v) q where n <> '' and v <> '') k
$$;
-- Chaque relance non envoyée et la raison qui la retient (null : elle peut partir).
create function private.relances(p_quand timestamptz default now()) returns table (id text, p text, rl text, data jsonb, modifie_le timestamptz, motif text)
language sql stable set search_path = ''
as $$
  with fiches as materialized (
    select x->>'id' id, x f from public.documents d, jsonb_array_elements(d.data->'rows') x where d.collection = 'base'
    union all select d.id, d.data || jsonb_build_object('id', d.id, 'etat', coalesce(d.data->>'etat', 'Confirmée')) from public.documents d where d.collection = 'ajouts'),
  noire as materialized (
    select coalesce(array_agg(distinct c), '{}') l from public.documents d, jsonb_each(d.data->'e') e, unnest(private.cles(e.value) || ('i' || e.key)) c
    where d.collection = 'reglages' and d.id = 'listenoire' and coalesce(e.value->>'le', '') <> ''),
  corbeille as (select coalesce((select d.data->'ids' from public.documents d where d.collection = 'reglages' and d.id = 'corbeille'), '{}') ids),
  partis as materialized (
    select d.data->>'p' p, lower(d.data->>'a') a, d.data ? 'relance' rel, d.data->>'statut' statut, nullif(d.data->>'le', '')::timestamptz le
    from public.documents d where d.collection = 'mails' and d.data->>'statut' <> 'brouillon')
  select m.id, m.data->>'p', s.data->>'rl', m.data, m.modifie_le, case
    when f.f is null then 'fiche absente'
    when coalesce(c.ids->>(m.data->>'p'), '') <> '' then 'supprimée'
    when (private.cles(f.f) || private.cles(jsonb_build_object('email', m.data->>'a', 'tel', s.data->>'tel')) || ('i' || f.id)) && n.l then 'liste noire'
    when coalesce(s.data->>'r', '') <> '' then 'a répondu'
    when f.f->>'prio' = 'E' then 'écartée'
    when f.f->>'etat' is distinct from 'Confirmée' then 'statut incertain'
    when coalesce(m.data->>'averif', '') <> '' then 'à vérifier'
    when coalesce(m.data->>'arret', '') <> '' then 'arrêtée'
    when coalesce(m.data->>'erreur', '') <> '' then 'erreur'
    when coalesce(m.data->>'a', '') !~* '^[^\s@,;:<>()"\\]+@([a-z0-9-]+\.)+[a-z]{2,}$' then 'adresse'
    when coalesce(m.data->>'objet', '') = '' or length(coalesce(m.data->>'texte', '')) < 200 then 'texte'
    when jsonb_array_length(coalesce(s.data->'c', '[]')) <> 1 then 'contactée autrement'
    when not exists (select 1 from partis x where x.p = m.data->>'p' and not x.rel and x.statut = 'envoyé' and x.le < p_quand - interval '20 days') then 'premier mail trop récent'
    when exists (select 1 from partis x where (x.p = m.data->>'p' or x.a = lower(m.data->>'a')) and (x.rel or x.le > p_quand - interval '20 days')) then 'déjà relancée'
    when coalesce(s.data->>'rl', '') !~ '^\d{4}-\d\d-\d\d$' then 'sans date'
    when s.data->>'rl' > ((p_quand at time zone 'Europe/Paris')::date)::text then 'pas encore'
  end
  from public.documents m cross join noire n cross join corbeille c
  left join fiches f on f.id = m.data->>'p'
  left join public.documents s on s.collection = 'suivi' and s.id = m.data->>'p'
  where m.collection = 'mails' and m.data ? 'relance' and m.data->>'statut' = 'brouillon'
$$;

-- Peut-on envoyer maintenant ? De 9 h à 18 h, si c'est activé, sous les limites de Gmail.
create function private.relances_ouvertes(p_quand timestamptz default now()) returns text
language sql stable set search_path = ''
as $$
  select case
    when r.data is null or r.data->'actif' is distinct from 'true'::jsonb then 'arrêté'
    when extract(hour from p_quand at time zone 'Europe/Paris') not between 9 and 17 then 'heure'
    when r.data->>'repos' = j.j then 'repos'
    when (select count(*) from public.documents d where d.collection = 'mails' and d.data->>'statut' <> 'brouillon' and nullif(d.data->>'le', '')::timestamptz > p_quand - interval '24 hours') >= 400 then 'limite du jour'
    else '' end
  from (select ((p_quand at time zone 'Europe/Paris')::date)::text j) j left join public.documents r on r.collection = 'reglages' and r.id = 'relances'
$$;

-- La messagerie connectée, s'il n'y en a qu'une. Pour la fonction « relances » uniquement.
create function public.relances_boite() returns jsonb
language sql stable security definer set search_path = ''
as $$ select public.lire_messagerie(b.user_id) from private.messageries b where (select count(*) from private.messageries) = 1 $$;
create function public.relance_suivante() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('id', r.id, 'a', r.data->>'a', 'objet', r.data->>'objet', 'texte', r.data->>'texte', 'modifie_le', r.modifie_le, 'depuis', (select min(nullif(d.data->>'le', '')) from public.documents d where d.collection = 'mails' and d.data->>'p' = r.p and d.data->>'statut' = 'envoyé'),
    'moi', (select d.data from public.documents d where d.collection = 'reglages' and d.id = 'moi'),
    'boite', public.relances_boite())
  from private.relances() r where r.motif is null and private.relances_ouvertes() = '' order by r.rl, r.id limit 1
$$;

-- Réserve la relance : vrai une seule fois, et seulement si rien n'a changé depuis la lecture.
create function public.relance_reserver(p_id text, p_modifie_le timestamptz, p_pied text, p_de text) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  if private.relances_ouvertes() <> '' or not exists (select 1 from private.relances() r where r.id = p_id and r.motif is null) then return false; end if;
  update public.documents d set data = d.data || jsonb_build_object('statut', 'envoi', 'le', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'pied', p_pied, 'de', p_de, 'auto_envoi', true), modifie_le = now()
  where d.collection = 'mails' and d.id = p_id and d.data->>'statut' = 'brouillon' and d.modifie_le = p_modifie_le;
  return found;
end $$;

-- Note le résultat. « repos » et « arret » suspendent les envois suivants.
create function public.relance_finir(p_id text, p_maj jsonb, p_reglage jsonb default null) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_p text; v_j text := ((now() at time zone 'Europe/Paris')::date)::text;
begin
  update public.documents d set data = d.data || p_maj, modifie_le = now() where d.collection = 'mails' and d.id = p_id returning d.data->>'p' into v_p;
  if p_maj->>'statut' = 'envoyé' then
    update public.documents d set data = d.data || jsonb_build_object('rl', '', 'c', coalesce(d.data->'c', '[]') || jsonb_build_object('d', v_j, 'k', 'E-mail')), modifie_le = now() where d.collection = 'suivi' and d.id = v_p;
  end if;
  if p_reglage is not null then
    update public.documents d set data = d.data || p_reglage, modifie_le = now() where d.collection = 'reglages' and d.id = 'relances';
  end if;
end $$;
revoke all on function public.relances_boite(), public.relance_suivante(), public.relance_reserver(text, timestamptz, text, text), public.relance_finir(text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.relances_boite(), public.relance_suivante(), public.relance_reserver(text, timestamptz, text, text), public.relance_finir(text, jsonb, jsonb) to service_role;
revoke all on function private.cles(jsonb), private.pareil(text), private.relances(timestamptz), private.relances_ouvertes(timestamptz) from public, anon, authenticated;

-- Arrêté tant que l'envoi n'a pas été testé et activé.
insert into public.documents (collection, id, data) values ('reglages', 'relances', '{"actif": false}') on conflict do nothing;

-- Toutes les 2 minutes en journée, seulement s'il y a une relance à envoyer : 250 relances prennent environ 8 heures.
select cron.schedule('relances', '*/2 7-17 * * *', $$
  select net.http_post(
    url := 'https://ikmwmokshvabnmsxsezj.supabase.co/functions/v1/relances',
    headers := jsonb_build_object('content-type', 'application/json', 'x-jeton', (select decrypted_secret from vault.decrypted_secrets where name = 'jeton_verification')),
    body := '{}'::jsonb,
    timeout_milliseconds := 110000)
  where private.relances_ouvertes() = '' and exists (select 1 from private.relances() r where r.motif is null)
$$);
