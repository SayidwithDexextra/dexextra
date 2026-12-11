-- 2026-12-11: safety-net liquidation sweep. Liquidation checks are otherwise purely
-- event-driven (Alchemy webhook LiquidationDirectv2). Every 15 minutes, call
-- liquidation-direct-webhook?action=sweep, which re-checks every open position in every
-- live market at the on-chain mark price and liquidates/queues anything past its price.
-- The service-role key is stored in Vault, not here:
--   select vault.create_secret('<service_role_key>', 'liq_sweep_service_key');
select cron.schedule('liq-safety-sweep', '*/15 * * * *', $cron$
  SELECT net.http_get(
    url := 'https://khhknmobkkkvvogznxdj.supabase.co/functions/v1/liquidation-direct-webhook?action=sweep',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'liq_sweep_service_key' LIMIT 1)),
    timeout_milliseconds := 60000
  ) AS request_id;
$cron$);
