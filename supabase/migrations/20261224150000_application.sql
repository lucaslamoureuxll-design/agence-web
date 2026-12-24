-- Données de l'application, une ligne par document. Seuls les membres y ont accès.
create schema if not exists private;

create table private.membres (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ajoute_le timestamptz not null default now()
);
revoke all on private.membres from public, anon, authenticated;

create function private.est_membre() returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from private.membres where user_id = (select auth.uid())) $$;
revoke all on function private.est_membre() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.est_membre() to authenticated;

create table public.documents (
  collection text not null check (collection in ('base','suivi','ajouts','clients','contrats','coches','reglages','modele')),
  id text not null check (length(id) between 1 and 200),
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  modifie_le timestamptz not null default now(),
  primary key (collection, id)
);
alter table public.documents enable row level security;
revoke all on public.documents from public, anon, authenticated;
grant select, insert, update, delete on public.documents to authenticated;
create policy "membres seulement" on public.documents for all to authenticated
  using ((select private.est_membre())) with check ((select private.est_membre()));

-- Fusion en profondeur : seules les clés envoyées changent, un tableau est remplacé en entier.
create function private.fusion(a jsonb, b jsonb) returns jsonb
language plpgsql immutable set search_path = ''
as $$
declare k text; v jsonb;
begin
  if jsonb_typeof(a) is distinct from 'object' then a := '{}'::jsonb; end if;
  for k, v in select * from jsonb_each(b) loop
    a := jsonb_set(a, array[k], case when jsonb_typeof(v) = 'object' then private.fusion(a -> k, v) else v end, true);
  end loop;
  return a;
end $$;
revoke all on function private.fusion(jsonb, jsonb) from public, anon;
grant execute on function private.fusion(jsonb, jsonb) to authenticated;

create function public.fusionner(p_collection text, p_id text, p_data jsonb) returns void
language sql security invoker set search_path = ''
as $$
  insert into public.documents as d (collection, id, data) values (p_collection, p_id, p_data)
  on conflict (collection, id) do update set data = private.fusion(d.data, excluded.data), modifie_le = now()
$$;
revoke all on function public.fusionner(text, text, jsonb) from public, anon;
grant execute on function public.fusionner(text, text, jsonb) to authenticated;

create function public.mon_acces() returns boolean
language sql stable security invoker set search_path = ''
as $$ select private.est_membre() $$;
revoke all on function public.mon_acces() from public, anon;
grant execute on function public.mon_acces() to authenticated;
