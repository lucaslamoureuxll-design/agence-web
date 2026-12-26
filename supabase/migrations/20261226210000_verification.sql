-- Vérification automatique des entreprises, chaque nuit.
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- La base s'identifie auprès de la fonction avec un jeton que personne ne connaît.
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'jeton_verification');

-- Jetons provisoires pour une intervention ponctuelle : seule l'empreinte est gardée.
create table private.jetons (empreinte text primary key, expire_le timestamptz not null);
revoke all on private.jetons from public, anon, authenticated;

create function public.jeton_valide(p_jeton text) returns boolean
language sql stable security definer set search_path = ''
as $$
  select length(p_jeton) >= 32 and (
    exists (select 1 from vault.decrypted_secrets where name = 'jeton_verification' and decrypted_secret = p_jeton)
    or exists (select 1 from private.jetons where empreinte = encode(extensions.digest(p_jeton, 'sha256'), 'hex') and expire_le > now()))
$$;
revoke all on function public.jeton_valide(text) from public, anon, authenticated;
grant execute on function public.jeton_valide(text) to service_role;

-- La fonction lit et écrit les fiches.
grant select, update on public.documents to service_role;

-- 3 h 17 UTC. L'adresse est celle du projet.
select cron.schedule('verification-entreprises', '17 3 * * *', $$
  select net.http_post(
    url := 'https://ikmwmokshvabnmsxsezj.supabase.co/functions/v1/verification',
    headers := jsonb_build_object('content-type', 'application/json', 'x-jeton', (select decrypted_secret from vault.decrypted_secrets where name = 'jeton_verification')),
    body := '{"action":"verifier"}'::jsonb,
    timeout_milliseconds := 145000)
$$);
