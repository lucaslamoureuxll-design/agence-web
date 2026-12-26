-- Ajout automatique des nouvelles entreprises. Un lot d'activités par nuit, tout le registre local en une semaine.
grant insert on public.documents to service_role;

-- 4 h 43 UTC, bien après la vérification de 3 h 17 : les deux écrivent dans la même collection.
select cron.schedule('nouvelles-entreprises', '43 4 * * *', $$
  select net.http_post(
    url := 'https://ikmwmokshvabnmsxsezj.supabase.co/functions/v1/decouverte',
    headers := jsonb_build_object('content-type', 'application/json', 'x-jeton', (select decrypted_secret from vault.decrypted_secrets where name = 'jeton_verification')),
    body := '{}'::jsonb,
    timeout_milliseconds := 145000)
$$);
