// DISABLED 2026-12-11. This legacy keeper accepted unauthenticated POSTs and sent
// pokeLiquidations() transactions from RELAYER_PRIVATE_KEY to ANY address in the body,
// letting anyone burn the relayer's gas. Nothing calls it any more: liquidations run
// through liquidation-direct-webhook (Alchemy LiquidationDirectv2) + liquidation-retry-worker.
// Original source kept in the repo at supabase/functions/_archive/liquidation-keeper.ts.
Deno.serve(() =>
  new Response(JSON.stringify({ ok: false, error: "gone", message: "liquidation-keeper is retired" }), {
    status: 410,
    headers: { "content-type": "application/json" },
  })
);
