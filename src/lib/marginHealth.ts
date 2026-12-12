/**
 * Correct account-health check for CoreVault.getUnifiedMarginSummary results.
 *
 * The on-chain `isMarginHealthy` flag mixes units: it adds totalCollateral (USDC, 6 decimals)
 * to realizedPnL and unrealizedPnL (18 decimals). Any loss at all (even a fraction of a cent)
 * makes the flag false, which blocked trading for those accounts in the UI. This recomputes
 * it in one unit (18 decimals). Realized losses are already taken out of collateral by the
 * vault, so only positive realized PnL is added (same rule the vault uses for available cash).
 */
export function computeMarginHealthy(args: {
  totalCollateral6: bigint | number | string;
  realizedPnL18: bigint | number | string;
  unrealizedPnL18: bigint | number | string;
  totalCommitted6: bigint | number | string;
}): boolean {
  const b = (v: bigint | number | string) => {
    try { return BigInt(v as any); } catch { return 0n; }
  };
  const committed6 = b(args.totalCommitted6);
  if (committed6 === 0n) return true;
  const realized18 = b(args.realizedPnL18);
  const equity18 = b(args.totalCollateral6) * 10n ** 12n + (realized18 > 0n ? realized18 : 0n) + b(args.unrealizedPnL18);
  return equity18 > committed6 * 10n ** 12n;
}
