-- 2026-12-11 liquidation pipeline fixes
-- 1) allocate_relayer_nonce only ever moved forward. If an allocated nonce was never
--    broadcast (send failed before reaching the node), every later tx from that relayer
--    used a nonce above the chain's pending nonce and sat in the mempool forever.
--    Now: if the chain's pending nonce is behind our ledger and nothing at/above it was
--    broadcast in the last 10 minutes (or allocated in the last 30 seconds, i.e. still
--    in flight), fall back to the chain's pending nonce and reuse that slot.
-- 2) dequeue_liq_jobs never picked rows left in 'processing' when a worker run was cut
--    off (timeout/crash). Reclaim rows stuck in 'processing' for more than 5 minutes.

CREATE OR REPLACE FUNCTION public.allocate_relayer_nonce(p_relayer_address text, p_chain_id bigint, p_observed_pending_nonce bigint, p_label text DEFAULT NULL::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_addr text;
  v_next bigint;
  v_use bigint;
  v_lock_key bigint;
  v_inflight boolean;
begin
  v_addr := lower(trim(p_relayer_address));
  if v_addr is null or v_addr = '' then
    raise exception 'allocate_relayer_nonce: relayer_address required';
  end if;
  if p_chain_id is null then
    raise exception 'allocate_relayer_nonce: chain_id required';
  end if;

  -- tx-scoped lock; automatically released at transaction end
  v_lock_key := hashtextextended(v_addr, 0) # p_chain_id;
  perform pg_advisory_xact_lock(v_lock_key);

  insert into public.relayer_keys (relayer_address, chain_id, next_nonce)
  values (v_addr, p_chain_id, 0)
  on conflict (relayer_address, chain_id) do nothing;

  select next_nonce into v_next
  from public.relayer_keys
  where relayer_address = v_addr and chain_id = p_chain_id;

  if v_next is null then
    v_next := 0;
  end if;

  if p_observed_pending_nonce is not null then
    if p_observed_pending_nonce > v_next then
      v_next := p_observed_pending_nonce;
    elsif p_observed_pending_nonce < v_next then
      -- Ledger is ahead of the chain. Reclaim the gap unless something is in flight.
      select exists (
        select 1 from public.relayer_txs t
        where t.relayer_address = v_addr
          and t.chain_id = p_chain_id
          and t.nonce >= p_observed_pending_nonce
          and (
            (t.status = 'broadcasted' and t.updated_at > now() - interval '10 minutes')
            or (t.status = 'allocated' and t.created_at > now() - interval '30 seconds')
          )
      ) into v_inflight;
      if not v_inflight then
        update public.relayer_txs t
          set status = 'failed', updated_at = now()
          where t.relayer_address = v_addr
            and t.chain_id = p_chain_id
            and t.nonce >= p_observed_pending_nonce
            and t.status in ('allocated', 'broadcasted');
        v_next := p_observed_pending_nonce;
      end if;
    end if;
  end if;

  v_use := v_next;

  update public.relayer_keys
    set next_nonce = v_use + 1,
        updated_at = now()
    where relayer_address = v_addr and chain_id = p_chain_id;

  insert into public.relayer_txs (relayer_address, chain_id, nonce, status, label)
  values (v_addr, p_chain_id, v_use, 'allocated', p_label)
  on conflict (relayer_address, chain_id, nonce) do update
    set status = 'allocated', label = excluded.label, tx_hash = null,
        created_at = now(), updated_at = now();

  return v_use;
end;
$function$;

CREATE OR REPLACE FUNCTION public.dequeue_liq_jobs(p_limit integer)
 RETURNS SETOF liq_queue
 LANGUAGE sql
AS $function$
  WITH cte AS (
    SELECT id
    FROM public.liq_queue
    WHERE (status = 'queued' AND earliest_run_at <= now())
       OR (status = 'processing' AND updated_at < now() - interval '5 minutes')
    ORDER BY priority DESC, earliest_run_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.liq_queue q
  SET status='processing', attempts = q.attempts + 1, updated_at=now()
  WHERE q.id IN (SELECT id FROM cte)
  RETURNING q.*;
$function$;
