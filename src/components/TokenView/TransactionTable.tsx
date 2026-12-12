'use client';

import React, { useState, useMemo, useEffect } from 'react';
import { OrderBookLevelRow, OrderBookPendingRow, type LevelFx } from '@/components/ui/OrderBookLevelRow';
import { usePusher } from '@/lib/pusher-client';
import { useWallet } from '@/hooks/useWallet';
import { useMarketData } from '@/contexts/MarketDataContext';
import { useOrderBook as useLightweightOrderBookDirect } from '@/stores/lightweightOrderBookStore';
import { useAllTrades, type OnChainTrade } from '@/hooks/useAllTrades';
import { Tooltip } from '@/components/ui/Tooltip';

const UI_UPDATE_PREFIX = '[UI,Update]';

const ASK_WIDTHS = [38, 55, 72, 44, 60, 85, 50, 66];
const BID_WIDTHS = [42, 70, 56, 80, 48, 63, 75, 52, 88, 45];

function OrderBookSkeletonRow({ side, depthPct, delay }: { side: 'ask' | 'bid'; depthPct: number; delay: number }) {
  const color = side === 'ask' ? 'rgba(255,71,71,' : 'rgba(0,208,132,';
  return (
    <div className="relative overflow-hidden" style={{ animationDelay: `${delay}ms` }}>
      <div
        className="absolute top-0 h-full rounded-r-sm"
        style={{
          [side === 'ask' ? 'right' : 'left']: 0,
          width: `${depthPct}%`,
          background: `${color}0.08)`,
        }}
      />
      <div className="relative grid grid-cols-[2fr_1.5fr_1.5fr] gap-2 py-[3px] px-1">
        <div className="flex items-center justify-center">
          <span className="ob-shimmer inline-block h-[10px] rounded-sm" style={{ width: 60, background: `${color}0.18)` }} />
        </div>
        <div className="flex items-center justify-center">
          <span className="ob-shimmer inline-block h-[10px] rounded-sm" style={{ width: 46, background: 'rgba(255,255,255,0.06)' }} />
        </div>
        <div className="flex items-center justify-center">
          <span className="ob-shimmer inline-block h-[10px] rounded-sm" style={{ width: 54, background: 'rgba(255,255,255,0.06)' }} />
        </div>
      </div>
    </div>
  );
}

function OrderBookSkeleton() {
  return (
    <div className="flex-1 flex flex-col">
      <div className="overflow-hidden flex flex-col justify-end" style={{ minHeight: '200px' }}>
        <div className="flex flex-col justify-end" style={{ maxHeight: '200px' }}>
          {ASK_WIDTHS.map((w, i) => (
            <OrderBookSkeletonRow key={`a${i}`} side="ask" depthPct={w} delay={i * 60} />
          ))}
        </div>
      </div>

      <div className="text-[9px] text-t-fg-muted px-1 py-0.5 flex items-center justify-between">
        <span>ASKS (SELL)</span>
        <span className="text-[#FF4747]/50">—</span>
      </div>

      <div className="py-2 px-2 bg-t-card border-y border-t-stroke">
        <div className="flex items-center justify-center gap-3">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-60" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500" />
          </span>
          <span className="text-[11px] text-t-fg-muted font-medium tracking-wide">Loading order book</span>
        </div>
      </div>

      <div className="text-[9px] text-t-fg-muted px-1 py-0.5 flex items-center justify-between">
        <span>BIDS (BUY)</span>
        <span className="text-[#00D084]/50">—</span>
      </div>

      <div className="flex-1 overflow-hidden">
        {BID_WIDTHS.map((w, i) => (
          <OrderBookSkeletonRow key={`b${i}`} side="bid" depthPct={w} delay={i * 60} />
        ))}
      </div>
    </div>
  );
}

interface TransactionTableProps {
  marketId?: string; // UUID from markets table
  marketIdentifier?: string; // Market identifier (e.g., 'ALU-USD')
  currentPrice?: number;
  height?: string | number;
  orderBookAddress?: string; // Optional explicit OB address to bypass symbol resolution
  defaultView?: 'orderbook' | 'transactions';
  hideViewToggle?: boolean;
  /** Use lightweight order book store for instant UI updates (optimistic state) */
  useLightweightState?: boolean;
}

interface OrderFromAPI {
  order_id: string;
  side: string;
  order_status: string;
  price: number | null;
  quantity: number;
  filled_quantity: number;
  created_at: string;
  trader_wallet_address: string;
}

// Port of interactive-trader formatting behavior for display consistency in the UI
function formatPriceDisplay(value: number, displayDecimals = 4): string {
  if (!value || value === 0) return '0.00';
  if (value < 0.000001 && value > 0) {
    // Very small prices get more precision to avoid scientific notation
    return value.toFixed(8);
  }
  if (value >= 1) {
    // Human-friendly formatting for larger prices (commas + 2 decimals)
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(value);
  }
  // Sub-dollar values keep finer precision (default 4dp)
  return value.toFixed(Math.max(2, displayDecimals));
}

function formatAmountDisplay(value: number, displayDecimals = 4, showLessThan = false): string {
  if (!value || value === 0) return '0.0000';
  if (showLessThan && value > 0 && value < 0.01) {
    return '< 0.01';
  }
  if (value < 0.00000001 && value > 0) {
    return value.toFixed(12);
  }
  // Use Intl.NumberFormat for thousand separators on larger numbers
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: displayDecimals,
    maximumFractionDigits: displayDecimals
  }).format(value);
}

function formatCurrencyDisplay(value: number, showLessThan = false): string {
  if (!value || value === 0) return '$0.00';
  if (showLessThan && value > 0 && value < 0.01) {
    return '< $0.01';
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value);
}

function shortAddress(addr: string): string {
  if (!addr || addr.length < 10) return addr || '-';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function TradeTooltipContent({ trade, side }: { trade: OnChainTrade; side: string }) {
  const ts = new Date(trade.timestamp * 1000);
  const dateStr = ts.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const timeStr = ts.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  return (
    <div className="space-y-1.5 min-w-[200px]">
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Trade ID</span>
        <span className="text-t-fg font-mono">#{trade.tradeId}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Side</span>
        <span className={side === 'BUY' ? 'text-[#00D084] font-medium' : 'text-[#FF4747] font-medium'}>{side}</span>
      </div>
      <div className="border-t border-t-stroke-sub my-1" />
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Buyer</span>
        <span className="text-t-fg font-mono">{shortAddress(trade.buyer)}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Seller</span>
        <span className="text-t-fg font-mono">{shortAddress(trade.seller)}</span>
      </div>
      <div className="border-t border-t-stroke-sub my-1" />
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Price</span>
        <span className="text-t-fg font-mono">${formatPriceDisplay(trade.price)}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Amount</span>
        <span className="text-t-fg font-mono">{formatAmountDisplay(trade.amount)}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Value</span>
        <span className="text-t-fg font-mono">${formatPriceDisplay(trade.tradeValue)}</span>
      </div>
      <div className="border-t border-t-stroke-sub my-1" />
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Buyer Fee</span>
        <span className="text-t-fg font-mono">${formatPriceDisplay(trade.buyerFee)}</span>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Seller Fee</span>
        <span className="text-t-fg font-mono">${formatPriceDisplay(trade.sellerFee)}</span>
      </div>
      <div className="border-t border-t-stroke-sub my-1" />
      <div className="flex items-center justify-between gap-3">
        <span className="text-t-fg-muted">Time</span>
        <span className="text-t-fg font-mono text-[8px]">{dateStr} {timeStr}</span>
      </div>
    </div>
  );
}

export default function TransactionTable({ marketId, marketIdentifier, currentPrice, height = '100%', orderBookAddress, defaultView = 'orderbook', hideViewToggle = false, useLightweightState = false }: TransactionTableProps) {
  const [view, setView] = useState<'transactions' | 'orderbook'>(defaultView);
  
  // Log when market ID or identifier changes
  const prevMarketId = React.useRef(marketId);
  const prevMarketIdentifier = React.useRef(marketIdentifier);
  useEffect(() => {
    if (prevMarketId.current !== marketId) {
      console.log('🔍 [TRANSACTION_TABLE] Market ID changed:', { from: prevMarketId.current, to: marketId });
      prevMarketId.current = marketId;
    }
    if (prevMarketIdentifier.current !== marketIdentifier) {
      console.log('🔍 [TRANSACTION_TABLE] Market identifier changed:', { from: prevMarketIdentifier.current, to: marketIdentifier });
      prevMarketIdentifier.current = marketIdentifier;
    }
  }, [marketId, marketIdentifier]);

  const md = useMarketData();
  const validMarketIdentifier = useMemo(() => {
    const id = (marketIdentifier || md.symbol || '').trim();
    if (!id) {
      console.warn('[TransactionTable] Empty market identifier provided');
      return '';
    }
    return id;
  }, [marketIdentifier, md.symbol]);

  // --- Realtime optimistic overlay for OrderBook depth (no polling) ---
  // Applies small, short-lived deltas from `ordersUpdated` events so the BOOK tab updates instantly.
  // For cancellations, we track price levels that should be completely removed to avoid "microscopic" residuals.
  const depthOverlayRef = React.useRef<{
    bidsDelta: Map<string, { delta: number; expiresAt: number }>;
    asksDelta: Map<string, { delta: number; expiresAt: number }>;
    // Track price levels to fully remove (for cancellations where the order might be the only one at that level)
    bidsRemoved: Map<string, { amount: number; expiresAt: number }>;
    asksRemoved: Map<string, { amount: number; expiresAt: number }>;
    seenTrace: Map<string, number>;
  }>({ bidsDelta: new Map(), asksDelta: new Map(), bidsRemoved: new Map(), asksRemoved: new Map(), seenTrace: new Map() });
  const [depthOverlayTick, setDepthOverlayTick] = useState(0);

  // Ref to access current best bid/ask in event handlers without re-subscribing
  const bestPricesRef = React.useRef<{ bestBid: number; bestAsk: number }>({ bestBid: 0, bestAsk: 0 });
  useEffect(() => {
    bestPricesRef.current = { bestBid: md.bestBid ?? 0, bestAsk: md.bestAsk ?? 0 };
  }, [md.bestBid, md.bestAsk]);

  const bigintToFloat = (x: bigint, decimals: number, maxFraction = 8): number => {
    const TEN = 10n;
    const base = TEN ** BigInt(decimals);
    const intPart = x / base;
    const fracPart = x % base;
    const fracStrFull = fracPart.toString().padStart(decimals, '0');
    const fracStr = maxFraction > 0 ? fracStrFull.slice(0, Math.min(maxFraction, decimals)) : '';
    const str = fracStr ? `${intPart.toString()}.${fracStr}` : intPart.toString();
    return parseFloat(str);
  };

  // When fresh depth arrives, clear overlay so we don't "double count" (base has caught up).
  // LEGACY MODE ONLY - skip when using lightweight state
  useEffect(() => {
    if (useLightweightState) return;
    try {
      const overlay = depthOverlayRef.current;
      if (overlay.bidsDelta.size === 0 && overlay.asksDelta.size === 0 && 
          overlay.bidsRemoved.size === 0 && overlay.asksRemoved.size === 0) return;
      overlay.bidsDelta.clear();
      overlay.asksDelta.clear();
      overlay.bidsRemoved.clear();
      overlay.asksRemoved.clear();
      // eslint-disable-next-line no-console
      console.log('[RealTimeToken] ui:orderbook:overlay:cleared', { market: validMarketIdentifier });
      setDepthOverlayTick((x) => x + 1);
    } catch {}
  }, [md.lastUpdated, validMarketIdentifier, useLightweightState]);

  // Legacy depth overlay event handler - DISABLED when useLightweightState is true
  // The lightweight order book store handles optimistic updates directly
  useEffect(() => {
    // Skip legacy overlay system when using lightweight state
    if (useLightweightState) return;
    if (typeof window === 'undefined') return;
    
    const onOrdersUpdated = (e: any) => {
      const detail = (e as CustomEvent)?.detail as any;
      const sym = String(detail?.symbol || '').trim().toUpperCase();
      const mySym = String(validMarketIdentifier || '').trim().toUpperCase();
      if (!sym || !mySym) return;
      if (sym !== mySym) return;

      const now = Date.now();
      const eventType = String(detail?.eventType || detail?.reason || '').trim();
      try {
        // eslint-disable-next-line no-console
        console.log(`${UI_UPDATE_PREFIX} TransactionTable:ordersUpdated:received`, {
          symbol: sym,
          eventType,
          orderId: detail?.orderId !== undefined ? String(detail.orderId) : undefined,
          txHash: String(detail?.txHash || detail?.transactionHash || ''),
          traceId: String(detail?.traceId || ''),
        });
      } catch {}
      const isCancelOrFill =
        eventType === 'OrderCancelled' ||
        eventType === 'cancel' ||
        eventType === 'OrderFilled';
      const isPlacement =
        eventType === 'OrderPlaced' ||
        eventType === 'order-placed';
      // Only apply depth deltas for known lifecycle events
      if (!isCancelOrFill && !isPlacement) return;

      // We can only optimistically adjust depth when we have price+amount+side.
      if (!detail?.price || !detail?.amount || detail?.isBuy === undefined) return;

      // Strong dedupe: txHash if present; else fall back to orderId+fields.
      // This prevents double-counting when we receive the same placement via onchain + pusher + UI dispatch.
      // IMPORTANT: When txHash is present, we use ONLY txHash + symbol as the key because:
      // - UI dispatch uses placeholder orderId like "tx:<hash>" and eventType "order-placed"
      // - On-chain event has real numeric orderId like "123" and eventType "OrderPlaced"
      // - Both represent the same transaction, so txHash + symbol alone must be sufficient
      const txHash = String(detail?.txHash || detail?.transactionHash || '');
      const orderId = detail?.orderId !== undefined ? String(detail.orderId) : '';
      const priceRaw = String(detail?.price || '');
      const amountRaw = String(detail?.amount || '');
      const isBuyRaw = detail?.isBuy === undefined ? '' : (Boolean(detail.isBuy) ? 'B' : 'S');
      // Normalize eventType for dedupe: treat all placement types as "place" and all cancel/fill as "remove"
      const eventCategory = isCancelOrFill ? 'remove' : 'place';
      const eventKey = txHash
        ? `tx:${txHash}:${sym}:${eventCategory}`
        : `oid:${orderId || 'noOrderId'}:${sym}:${eventCategory}:${priceRaw}:${amountRaw}:${isBuyRaw}`;
      {
        const prev = depthOverlayRef.current.seenTrace.get(eventKey) || 0;
        if (now - prev < 10_000) return;
        depthOverlayRef.current.seenTrace.set(eventKey, now);
      }

      let price = 0;
      let amount = 0;
      try {
        price = bigintToFloat(BigInt(String(detail.price)), 6, 8); // 6dp
      } catch {}
      try {
        amount = bigintToFloat(BigInt(String(detail.amount)), 18, 8); // 18dp
      } catch {}
      if (!Number.isFinite(price) || !Number.isFinite(amount) || price <= 0 || amount <= 0) return;

      const isBuy = Boolean(detail.isBuy);
      const ttlMs = 8_000;
      const priceKey = price.toFixed(8);

      if (isCancelOrFill) {
        // For cancellations/fills: track the price level for removal instead of using negative deltas.
        // This ensures the entire price level is removed if the cancelled order amount matches (or nearly matches)
        // the level's quantity, avoiding "microscopic residual" bugs.
        const removedMap = isBuy ? depthOverlayRef.current.bidsRemoved : depthOverlayRef.current.asksRemoved;
        const existingRemoved = removedMap.get(priceKey);
        const totalRemoved = (existingRemoved?.amount || 0) + amount;
        removedMap.set(priceKey, { amount: totalRemoved, expiresAt: now + ttlMs });

        // eslint-disable-next-line no-console
        console.log('[RealTimeToken] ui:orderbook:removed', { eventKey, symbol: sym, eventType, price, amount, isBuy, totalRemoved });
        try {
          // eslint-disable-next-line no-console
          console.log(`${UI_UPDATE_PREFIX} TransactionTable:orderbook:overlay:removed`, {
            symbol: sym,
            eventType,
            price,
            amount,
            isBuy,
            totalRemoved,
            ttlMs,
          });
        } catch {}
      } else {
        // For placements: add positive delta to the price level
        // BUT skip if the order crosses the spread (it will match immediately, not rest on the book)
        const { bestBid, bestAsk } = bestPricesRef.current;
        const isCrossingOrder = isBuy
          ? (bestAsk > 0 && price >= bestAsk)  // Buy at or above best ask → will match
          : (bestBid > 0 && price <= bestBid); // Sell at or below best bid → will match

        if (isCrossingOrder) {
          // eslint-disable-next-line no-console
          console.log('[RealTimeToken] ui:orderbook:skip:crossing', {
            eventKey,
            symbol: sym,
            eventType,
            price,
            amount,
            isBuy,
            bestBid,
            bestAsk,
            reason: 'Order crosses spread and will match immediately - not adding to book',
          });
          // Don't add to the overlay; the order will match on-chain and we'll see the fill event
          setDepthOverlayTick((x) => x + 1);
          return;
        }

        const map = isBuy ? depthOverlayRef.current.bidsDelta : depthOverlayRef.current.asksDelta;
        const existing = map.get(priceKey);
        const nextDelta = (existing?.delta || 0) + amount;
        map.set(priceKey, { delta: nextDelta, expiresAt: now + ttlMs });

        // eslint-disable-next-line no-console
        console.log('[RealTimeToken] ui:orderbook:patched', { eventKey, symbol: sym, eventType, price, amount, isBuy, delta: nextDelta });
        try {
          // eslint-disable-next-line no-console
          console.log(`${UI_UPDATE_PREFIX} TransactionTable:orderbook:overlay:patched`, {
            symbol: sym,
            eventType,
            price,
            amount,
            isBuy,
            delta: nextDelta,
            ttlMs,
          });
        } catch {}
      }
      setDepthOverlayTick((x) => x + 1);
    };

    window.addEventListener('ordersUpdated', onOrdersUpdated as EventListener);
    return () => window.removeEventListener('ordersUpdated', onOrdersUpdated as EventListener);
  }, [validMarketIdentifier, useLightweightState]);

// When useLightweightState is enabled, subscribe directly to Zustand store for instant updates
  // This bypasses the context layer which may have re-render delays
  const lightweightOBDirect = useLightweightOrderBookDirect(validMarketIdentifier);
  const lightweightOB = useLightweightState ? lightweightOBDirect : md.lightweightOrderBook;
  
  // Track last update to avoid excessive re-renders
  const lastOBUpdateRef = React.useRef<number>(0);
  
  // Cache the last good lightweight data to prevent flickering when store updates
  const lastLightweightDataRef = React.useRef<typeof lightweightOB | null>(null);
  
  // Update the cache when we have good lightweight data
  React.useEffect(() => {
    if (useLightweightState && lightweightOB) {
      lastLightweightDataRef.current = lightweightOB;
    }
  }, [useLightweightState, lightweightOB]);
  
  const obData = useMemo(() => {
    // If lightweight state is enabled, prefer zustand data
    if (useLightweightState) {
      // Use current data if available, otherwise use cached data to prevent flicker
      const effectiveOB = lightweightOB || lastLightweightDataRef.current;
      
      if (effectiveOB) {
        return {
          depth: {
            bidPrices: effectiveOB.bids.map(l => l.price),
            bidAmounts: effectiveOB.bids.map(l => l.amount),
            askPrices: effectiveOB.asks.map(l => l.price),
            askAmounts: effectiveOB.asks.map(l => l.amount),
          },
          bestBid: effectiveOB.bestBid,
          bestAsk: effectiveOB.bestAsk,
          orderBookAddress: md.orderBookAddress,
          lastUpdated: new Date(effectiveOB.lastUpdated).toISOString(),
          isLightweight: true,
          snapshotSource: effectiveOB.snapshotSource,
        };
      }
    }
    
    // Fallback to standard MarketData depth (only when lightweight mode is disabled or no data yet)
    return {
      depth: md.depth,
      bestBid: md.bestBid ?? 0,
      bestAsk: md.bestAsk ?? 0,
      orderBookAddress: md.orderBookAddress,
      lastUpdated: md.lastUpdated ?? new Date().toISOString(),
      isLightweight: false,
      snapshotSource: 'api' as const,
    };
  }, [useLightweightState, lightweightOB, md.depth, md.bestBid, md.bestAsk, md.orderBookAddress, md.lastUpdated]);

  const obLoading = md.isLoading;
  const obError = md.error;

  // All-trades paginated state (on-chain getAllTrades)
  // Pass marketIdentifier so the hook can listen for real-time trade events
  const allTradesHook = useAllTrades(md.orderBookAddress, validMarketIdentifier);

  useEffect(() => {
    if (view === 'transactions' && !allTradesHook.active && md.orderBookAddress) {
      allTradesHook.loadInitial();
    }
  }, [view, allTradesHook, md.orderBookAddress]);

  const isLoading = view === 'orderbook' ? obLoading : allTradesHook.isLoading;
  const error = view === 'orderbook' 
    ? (obError ? ((obError as any).message || String(obError)) : null)
    : allTradesHook.error;
  const isConnected = !!obData?.orderBookAddress;
  // Show a loader on initial render to avoid flashing "No orders" while the first
  // orderbook snapshot is still propagating to the UI. This is intentionally one-shot
  // per market and does NOT re-trigger on background refreshes.
  const [showInitialOrderBookLoader, setShowInitialOrderBookLoader] = useState<boolean>(true);
  useEffect(() => {
    setShowInitialOrderBookLoader(true);
    if (typeof window === 'undefined') return;
    const t = window.setTimeout(() => setShowInitialOrderBookLoader(false), 12_000);
    return () => window.clearTimeout(t);
  }, [validMarketIdentifier]);

  // Only log connection status changes, not every render
  const prevIsConnected = React.useRef(isConnected);
  
  useEffect(() => {
    if (prevIsConnected.current !== isConnected) {
      console.log('📡 [TRANSACTION_TABLE] Connection status changed:', isConnected);
      prevIsConnected.current = isConnected;
    }
  }, [isConnected]);

  // Get pending orders for BOOK tab (unfilled limit orders)
  const pendingOrders = useMemo<OrderFromAPI[]>(() => [], []);

  // Keep asks scrolled to bottom (best ask closest to spread) unless user scrolls up.
  const asksScrollRef = React.useRef<HTMLDivElement | null>(null);
  const asksAutoScrollRef = React.useRef<boolean>(true);
  const onAsksScroll = (e: React.UIEvent<HTMLDivElement>) => {
    try {
      const el = e.currentTarget;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      asksAutoScrollRef.current = distanceFromBottom < 8;
    } catch {
      // ignore
    }
  };

  // Separate bids and asks for traditional orderbook display (prefer on-chain depth when available)
  const { bids, asks } = useMemo(() => {
    if (obData?.depth) {
      const nowIso = new Date().toISOString();
      const bidOrders = (obData.depth.bidPrices || []).map((price, i) => ({
        order_id: `BID-${price}-${i}`,
        side: 'BUY',
        order_status: 'PENDING',
        price,
        quantity: (obData.depth?.bidAmounts?.[i] ?? 0),
        filled_quantity: 0,
        created_at: nowIso,
        trader_wallet_address: '0x0000000000000000000000000000000000000000'
      }))
        .filter((o) => Number(o.price || 0) > 0 && Number(o.quantity || 0) > 0)
        .sort((a, b) => (b.price || 0) - (a.price || 0)); // Highest bid first (best bid first)

      // Ask prices should be treated as best→worse internally (lowest→highest),
      // then reversed for display (highest→lowest) so best ask sits at the bottom near the spread.
      const askBestFirst = (obData.depth.askPrices || []).map((price, i) => ({
        order_id: `ASK-${price}-${i}`,
        side: 'SELL',
        order_status: 'PENDING',
        price,
        quantity: (obData.depth?.askAmounts?.[i] ?? 0),
        filled_quantity: 0,
        created_at: nowIso,
        trader_wallet_address: '0x0000000000000000000000000000000000000000'
      }))
        .filter((o) => Number(o.price || 0) > 0 && Number(o.quantity || 0) > 0)
        .sort((a, b) => (a.price || 0) - (b.price || 0)); // Lowest ask first (best ask first)

      const askOrders = [...askBestFirst].reverse(); // Display order: highest→lowest (best ask at bottom)

      
      // When using lightweight state, the data already has optimistic updates applied
      // Skip the legacy overlay system entirely
      if (useLightweightState) {
        return { bids: bidOrders, asks: askOrders };
      }
      
      // Apply optimistic overlay deltas (best-effort) so the book updates instantly on events
      // LEGACY MODE ONLY - the lightweight order book store handles this natively
      try {
        const now = Date.now();
        const overlay = depthOverlayRef.current;
        const applySide = (side: 'bid' | 'ask', arr: any[]) => {
          const deltaMap = side === 'bid' ? overlay.bidsDelta : overlay.asksDelta;
          const removedMap = side === 'bid' ? overlay.bidsRemoved : overlay.asksRemoved;
          
          // Prune expired entries from both maps
          for (const [p, rec] of deltaMap.entries()) {
            if (!rec || rec.expiresAt <= now) deltaMap.delete(p);
          }
          for (const [p, rec] of removedMap.entries()) {
            if (!rec || rec.expiresAt <= now) removedMap.delete(p);
          }
          
          if (deltaMap.size === 0 && removedMap.size === 0) return arr;
          
          const out = [...arr];
          // Use fixed string keys to avoid float rounding mismatches.
          const idxMap = new Map<string, number>();
          out.forEach((o, i) => {
            const k = Number(o.price || 0).toFixed(8);
            idxMap.set(k, i);
          });
          
          // Apply removals first: subtract the removed amount from existing levels
          for (const [pKey, rec] of removedMap.entries()) {
            const i = idxMap.get(pKey);
            if (i !== undefined) {
              const baseQty = Number(out[i].quantity || 0);
              const removedAmt = Number(rec.amount || 0);
              // If the removed amount is >= 99.9% of the base quantity, treat as full removal
              // This handles floating-point precision issues
              const remainingQty = baseQty - removedAmt;
              const isFullRemoval = removedAmt >= baseQty * 0.999 || remainingQty < 0.00000001;
              out[i] = { ...out[i], quantity: isFullRemoval ? 0 : Math.max(0, remainingQty) };
            }
          }
          
          // Apply positive deltas (new orders)
          for (const [pKey, rec] of deltaMap.entries()) {
            const p = parseFloat(pKey);
            const i = idxMap.get(pKey);
            if (i !== undefined) {
              const q = Number(out[i].quantity || 0) + Number(rec.delta || 0);
              out[i] = { ...out[i], quantity: q > 0 ? q : 0 };
            } else if (rec.delta > 0) {
              out.push({
                order_id: `${side.toUpperCase()}-RT-${p}-${now}`,
                side: side === 'bid' ? 'BUY' : 'SELL',
                order_status: 'PENDING',
                price: p,
                quantity: rec.delta,
                filled_quantity: 0,
                created_at: nowIso,
                trader_wallet_address: '0x0000000000000000000000000000000000000000'
              });
            }
          }
          
          // Filter out zero/microscopic quantities and sort
          const cleaned = out.filter((o) => Number(o.quantity || 0) > 0.00000001);
          // Sort per standard orderbook conventions:
          // - bids: highest→lowest
          // - asks (display): highest→lowest (best ask will remain at bottom of the asks section)
          cleaned.sort((a, b) => (Number(b.price || 0) - Number(a.price || 0)));
          return cleaned;
        };
        return { bids: applySide('bid', bidOrders), asks: applySide('ask', askOrders) };
      } catch {
        return { bids: bidOrders, asks: askOrders };
      }
    }

    // Fallback to pending orders from DB (if any)
    const buyOrders = pendingOrders
      .filter(order => order.side.toLowerCase() === 'buy')
      .sort((a, b) => (b.price || 0) - (a.price || 0)); // Highest bid first
    const sellOrders = pendingOrders
      .filter(order => order.side.toLowerCase() === 'sell')
      .sort((a, b) => (b.price || 0) - (a.price || 0)); // Highest ask first for descending display
    return { bids: buyOrders, asks: sellOrders };
  }, [obData?.depth, pendingOrders, depthOverlayTick, useLightweightState]);

  // --- Pending orders: sent to the chain but not confirmed yet ---
  // The server pushes "order-pending" to every open page the moment a limit order is sent,
  // and "order-pending-resolved" when its receipt is seen. Pending rows show faded; when the
  // real level appears they are swapped for the real row with a small confirm effect.
  type PendingOrder = { id: string; side: 'BUY' | 'SELL'; price: number; size: number; at: number };
  const pendingRef = React.useRef<Map<string, PendingOrder>>(new Map());
  const [pendingTick, setPendingTick] = useState(0);
  const pusherClient = usePusher();
  const walletCtx = useWallet() as any;
  const myAddressRef = React.useRef<string>('');
  myAddressRef.current = String(walletCtx?.walletData?.address || '').toLowerCase();
  const bestRef = React.useRef<{ bid: number; ask: number }>({ bid: 0, ask: 0 });
  useEffect(() => {
    pendingRef.current = new Map();
    setPendingTick((t) => t + 1);
  }, [validMarketIdentifier]);
  useEffect(() => {
    if (!pusherClient || !validMarketIdentifier) return;
    const id = validMarketIdentifier;
    const chans = Array.from(new Set([`market-${id}`, `market-${id.toUpperCase()}`]));
    const drop = (key: string) => {
      if (pendingRef.current.delete(key)) setPendingTick((t) => t + 1);
    };
    const onPending = (d: any) => {
      const key = String(d?.id || '');
      if (!key || pendingRef.current.has(key)) return;
      const trader = String(d?.trader || '').toLowerCase();
      if (trader && trader === myAddressRef.current) return; // the sender already sees their own order instantly
      const side: 'BUY' | 'SELL' = d?.side === 'SELL' ? 'SELL' : 'BUY';
      const price = Number(d?.price);
      const size = Number(d?.size);
      if (!(price > 0) || !(size > 0)) return;
      const { bid, ask } = bestRef.current;
      const crosses = side === 'BUY' ? ask > 0 && price >= ask : bid > 0 && price <= bid;
      if (crosses) return; // it will trade right away, not rest on the book
      pendingRef.current.set(key, { id: key, side, price, size, at: Date.now() });
      setPendingTick((t) => t + 1);
      setTimeout(() => drop(key), 30_000);
    };
    const onResolved = (d: any) => {
      const key = String(d?.id || '');
      if (!pendingRef.current.has(key)) return;
      if (!d?.ok) { drop(key); return; }
      // Confirmed on-chain: pull a fresh book now so the real row replaces the pending one.
      window.dispatchEvent(new CustomEvent('ordersUpdated', {
        detail: { symbol: id, source: 'pusher', eventType: 'pending-confirmed', txHash: key },
      }));
      setTimeout(() => drop(key), 8_000);
    };
    const offs = chans.map((c) => (pusherClient as any).bindChannelEvents?.(c, {
      'order-pending': onPending,
      'order-pending-resolved': onResolved,
    }));
    return () => { offs.forEach((off) => { try { off?.(); } catch {} }); };
  }, [pusherClient, validMarketIdentifier]);
  const hasPending = (side: 'BUY' | 'SELL') => {
    for (const p of pendingRef.current.values()) if (p.side === side) return true;
    return false;
  };
  // Merge pending rows into a side's display list (both sides display high -> low).
  const mergePending = (levels: any[], side: 'BUY' | 'SELL') => {
    const items: Array<{ order?: any; pending?: PendingOrder; price: number }> =
      levels.map((o) => ({ order: o, price: Number(o.price || 0) }));
    const ps = Array.from(pendingRef.current.values()).filter((p) => p.side === side);
    if (!ps.length) return items;
    for (const p of ps) items.push({ pending: p, price: p.price });
    return items.sort((a, b) => (b.price - a.price) || ((a.pending ? 1 : 0) - (b.pending ? 1 : 0)));
  };

  // --- "Make room and tag" effect: detect new price levels and size increases ---
  // Compares each refresh with the previous one (keyed by side + price) and records
  // an effect for levels that appeared or grew. Skips the first snapshot per market
  // and bulk reloads so a page load doesn't light up the whole book.
  const prevLevelsRef = React.useRef<Map<string, number> | null>(null);
  const levelFxRef = React.useRef<Map<string, LevelFx>>(new Map());
  const [, setLevelFxTick] = useState(0);
  const levelKey = (side: 'BUY' | 'SELL', price: number) => `${side}:${Number(price || 0).toFixed(8)}`;
  useEffect(() => {
    prevLevelsRef.current = null;
    levelFxRef.current = new Map();
  }, [validMarketIdentifier, obData?.orderBookAddress]);
  useEffect(() => {
    if (view !== 'orderbook') return;
    const cur = new Map<string, number>();
    for (const o of asks) cur.set(levelKey('SELL', o.price || 0), Number(o.quantity || 0) - Number(o.filled_quantity || 0));
    for (const o of bids) cur.set(levelKey('BUY', o.price || 0), Number(o.quantity || 0) - Number(o.filled_quantity || 0));
    const prev = prevLevelsRef.current;
    prevLevelsRef.current = cur;
    if (!prev || prev.size === 0) return; // first snapshot: no effects
    const now = Date.now();
    const events: Array<[string, LevelFx]> = [];
    cur.forEach((q, k) => {
      const p = prev.get(k);
      if (p === undefined) {
        if (q > 0) events.push([k, { kind: 'new', delta: q, from: 0, at: now }]);
      } else if (q > p * (1 + 1e-9) + 1e-12) {
        events.push([k, { kind: 'inc', delta: q - p, from: p, at: now }]);
      }
    });
    // A pending order just landed: use the minimal confirm effect instead of the full one.
    let pendingHit = false;
    for (const ev of events) {
      for (const [pk, p] of pendingRef.current) {
        if (levelKey(p.side, p.price) === ev[0]) {
          pendingRef.current.delete(pk);
          pendingHit = true;
          ev[1] = { ...ev[1], kind: 'confirm' };
          break;
        }
      }
    }
    if (pendingHit) setPendingTick((t) => t + 1);
    if (events.length === 0 || events.length > 6) return; // >6 at once = reload, not live orders
    const fxMap = levelFxRef.current;
    for (const [k, v] of fxMap) if (now - v.at > 5000) fxMap.delete(k);
    for (const [k, v] of events) fxMap.set(k, v);
    setLevelFxTick((t) => t + 1);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asks, bids, view]);

  // Auto-scroll asks to bottom when pinned.
  useEffect(() => {
    if (view !== 'orderbook') return;
    const el = asksScrollRef.current;
    if (!el) return;
    if (!asksAutoScrollRef.current) return;
    // Ensure best ask (lowest) is visible nearest to the spread.
    el.scrollTop = el.scrollHeight;
  }, [view, obData?.lastUpdated, asks.length, pendingTick]);

  const orderBookHasOrders = (bids?.length || 0) + (asks?.length || 0) > 0;
  const dataFetchComplete = isConnected && !obLoading && !!obData?.lastUpdated;
  useEffect(() => {
    if (!showInitialOrderBookLoader) return;
    if (error) {
      setShowInitialOrderBookLoader(false);
      return;
    }
    if (!isConnected) return;
    if (orderBookHasOrders || dataFetchComplete) setShowInitialOrderBookLoader(false);
  }, [showInitialOrderBookLoader, error, isConnected, orderBookHasOrders, dataFetchComplete]);

  const showOrderBookLoading =
    view === 'orderbook' &&
    showInitialOrderBookLoader &&
    !error &&
    isConnected &&
    !orderBookHasOrders;

  // Best Bid/Ask derived from depth with on-chain fallback values
  const bestBidPrice = useMemo(() => {
    const p = (bids && bids.length > 0) ? bids[0].price : null;
    return (p ?? obData?.bestBid ?? 0) || 0;
  }, [bids, obData?.bestBid]);

  const bestAskPrice = useMemo(() => {
    // `asks` are in display order highest→lowest, so best ask is the last item.
    const p = (asks && asks.length > 0) ? asks[asks.length - 1].price : null;
    const fallback = obData?.bestAsk ?? 0;
    return (p ?? fallback) || 0;
  }, [asks, obData?.bestAsk]);

  bestRef.current = { bid: bestBidPrice, ask: bestAskPrice };

  const formatTime = (timestamp: string) => {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(amount);
  };



  return (
    <div className="bg-t-page border border-t-stroke-hover rounded-md p-3 flex flex-col overflow-hidden transaction-table-container" style={{ height }}>
      {/* Header with View Toggle - Ultra Compact */}
      {!hideViewToggle && (
      <div className="mb-2">
        <div className="flex bg-t-inset rounded p-0.5 w-full">
          <button
            onClick={() => setView('orderbook')}
            className={`flex-1 py-1 px-1.5 rounded text-[10px] font-medium transition-colors ${
              view === 'orderbook'
                ? 'bg-[#333333] text-t-fg'
                : 'text-t-fg hover:text-t-fg'
            }`}
          >
            BOOK
          </button>
          <button
            onClick={() => setView('transactions')}
            className={`flex-1 py-1 px-1.5 rounded text-[10px] font-medium transition-colors ${
              view === 'transactions'
                ? 'bg-[#333333] text-t-fg'
                : 'text-t-fg hover:text-t-fg'
            }`}
          >
            TRADES
          </button>
        </div>

      </div>
      )}

      {/* Filters - Ultra Compact */}
      <div className="mb-2">
        {/* Loading/Error States */}
        {error ? (
          <div className="text-[10px] text-red-500 text-center py-2">
            {error}
          </div>
        ) : view === 'transactions' ? (
          <div className="text-[10px] text-t-fg text-center py-1">
            {allTradesHook.isLoading && allTradesHook.trades.length === 0
              ? 'Loading trades...'
              : allTradesHook.trades.length > 0
                ? `${allTradesHook.trades.length} trades${allTradesHook.stats ? ` · Vol $${allTradesHook.stats.totalVolume.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}${allTradesHook.hasMore ? ' (more available)' : ''}`
                : 'No trades'}
          </div>
        ) : showOrderBookLoading ? (
          <div />
        ) : (
          <div className="text-[10px] text-t-fg text-center py-1">
            Order Book
            {!marketIdentifier && (
              <span className="block text-[9px] text-t-fg-label">
                Market data unavailable
              </span>
            )}
          </div>
        )}
      </div>

      {/* Table Headers */}
      <div className="mb-1">
        {view === 'orderbook' ? (
          showOrderBookLoading ? null : (
          <div className="grid grid-cols-[2fr_1.5fr_1.5fr] gap-2 text-[10px] font-medium text-t-fg px-1">
            <div className="flex items-center justify-center">PRICE</div>
            <div className="flex items-center justify-center">SIZE (UNITS)</div>
            <div className="flex items-center justify-center">TOTAL (USD)</div>
          </div>
          )
        ) : (
          <div className="grid grid-cols-[1fr_1fr_1fr_0.6fr] gap-2 text-[10px] font-medium text-t-fg px-3">
            <div className="text-right">SIZE</div>
            <div className="text-right">PRICE</div>
            <div className="text-right">VALUE</div>
            <div className="text-right">TIME</div>
          </div>
        )}
      </div>

      {/* Orders/Trades Table */}
      <div className="flex-1 overflow-hidden flex flex-col">
        {view === 'orderbook' ? (
          showOrderBookLoading ? (
            <OrderBookSkeleton />
          ) : (
          /* Traditional OrderBook Display */
          <div className="flex-1 flex flex-col min-h-0">
            {/* Ask Orders (Sell Orders) - Just above spread */}
            <div className="overflow-hidden flex flex-col justify-end" style={{ minHeight: '200px' }}>
              <div
                ref={asksScrollRef}
                onScroll={onAsksScroll}
                className="overflow-y-auto orders-table-scroll flex-grow-0"
                style={{ maxHeight: '200px' }}
              >
                {asks.length === 0 && !hasPending('SELL') ? (
                  <div className="text-[10px] text-t-fg text-center py-2">
                    No sell orders
                  </div>
                ) : (
                  <div className="space-y-0 flex flex-col justify-end">
                    {(() => {
                      const maxRemainingQuantity = Math.max(0, ...asks.map((o) => (o.quantity - o.filled_quantity)));
                      return mergePending([...asks], 'SELL').map((item) => {
                      if (item.pending) {
                        return (
                          <OrderBookPendingRow
                            key={`pending-${item.pending.id}`}
                            side="SELL"
                            price={item.pending.price}
                            size={item.pending.size}
                            formatPrice={(p) => `$${p !== undefined && p !== null ? formatPriceDisplay(p, 4) : '0.0000'}`}
                            formatAmount={(q) => formatAmountDisplay(q, 4, true)}
                            formatTotal={(v) => formatCurrencyDisplay(v, true)}
                          />
                        );
                      }
                      const order = item.order;
                      const remainingQuantity = order.quantity - order.filled_quantity;
                      const fillPercentage = maxRemainingQuantity > 0 ? (remainingQuantity / maxRemainingQuantity) * 100 : 0;
                      
                      return (
                        <OrderBookLevelRow
                          key={levelKey('SELL', order.price || 0)}
                          side="SELL"
                          price={order.price || 0}
                          remaining={remainingQuantity}
                          fillPercentage={fillPercentage}
                          fx={levelFxRef.current.get(levelKey('SELL', order.price || 0))}
                          formatPrice={(p) => `$${p !== undefined && p !== null ? formatPriceDisplay(p, 4) : '0.0000'}`}
                          formatAmount={(q) => formatAmountDisplay(q, 4, true)}
                          formatTotal={(v) => formatCurrencyDisplay(v, true)}
                          formatDelta={(q) => formatAmountDisplay(q, 4, true)}
                        />
                      );
                    }) })()}
                  </div>
                )}
              </div>
            </div>

            {/* Ask Orders Label */}
            <div className="text-[9px] text-t-fg px-1 py-0.5 flex items-center justify-between">
              <span>ASKS (SELL)</span>
              <span className="text-[#FF4747]">{asks.length} orders</span>
            </div>

            {/* Spread Display */}
            <div className="py-1.5 px-2 bg-t-inset border-y border-t-stroke">
              <div className="flex items-center justify-center gap-2 font-mono tabular-nums">
                {bestAskPrice > 0 && bestBidPrice > 0 ? (
                  <>
                    <span className="text-[11px] text-t-fg-muted font-medium">Spread</span>
                    <span className="text-[12px] text-t-fg font-semibold">
                      ${((bestAskPrice - bestBidPrice)).toFixed(4)}
                    </span>
                    <span className="text-[11px] text-t-fg-muted">
                      ({((((bestAskPrice - bestBidPrice) / ((bestBidPrice + bestAskPrice) / 2)) * 100).toFixed(2))}%)
                    </span>
                  </>
                ) : (
                  <span className="text-[11px] text-t-fg-muted">No spread data</span>
                )}
              </div>
            </div>

            {/* Bid Orders (Buy Orders) - Bottom half */}
            <div className="flex-1 overflow-hidden flex flex-col min-h-0">
              <div className="text-[9px] text-t-fg mb-1 px-1 flex items-center justify-between">
                <span>BIDS (BUY)</span>
                <span className="text-[#00D084]">{bids.length} orders</span>
              </div>
              <div className="flex-1 overflow-y-auto orders-table-scroll">
                {bids.length === 0 && !hasPending('BUY') ? (
                  <div className="text-[10px] text-t-fg text-center py-2">
                    No buy orders
                  </div>
                ) : (
                  <div className="space-y-0">
                    {(() => {
                      const maxRemainingQuantity = Math.max(0, ...bids.map((o) => (o.quantity - o.filled_quantity)));
                      return mergePending(bids, 'BUY').map((item) => {
                      if (item.pending) {
                        return (
                          <OrderBookPendingRow
                            key={`pending-${item.pending.id}`}
                            side="BUY"
                            price={item.pending.price}
                            size={item.pending.size}
                            formatPrice={(p) => `$${p !== undefined && p !== null ? formatPriceDisplay(p, 4) : '0.0000'}`}
                            formatAmount={(q) => formatAmountDisplay(q, 4, true)}
                            formatTotal={(v) => formatCurrencyDisplay(v, true)}
                          />
                        );
                      }
                      const order = item.order;
                      const remainingQuantity = order.quantity - order.filled_quantity;
                      const fillPercentage = maxRemainingQuantity > 0 ? (remainingQuantity / maxRemainingQuantity) * 100 : 0;
                      
                      return (
                        <OrderBookLevelRow
                          key={levelKey('BUY', order.price || 0)}
                          side="BUY"
                          price={order.price || 0}
                          remaining={remainingQuantity}
                          fillPercentage={fillPercentage}
                          fx={levelFxRef.current.get(levelKey('BUY', order.price || 0))}
                          formatPrice={(p) => `$${p !== undefined && p !== null ? formatPriceDisplay(p, 4) : '0.0000'}`}
                          formatAmount={(q) => formatAmountDisplay(q, 4, true)}
                          formatTotal={(v) => formatCurrencyDisplay(v, true)}
                          formatDelta={(q) => formatAmountDisplay(q, 4, true)}
                        />
                      );
                    }) })()}
                  </div>
                )}
              </div>
            </div>
          </div>
          )
        ) : (
          /* Trades Display */
          <div className="flex-1 overflow-y-auto orders-table-scroll">
            {allTradesHook.error ? (
              <div className="text-[10px] text-red-500 text-center py-4">
                {allTradesHook.error}
                <button onClick={allTradesHook.refresh} className="block mx-auto mt-1 text-[9px] text-blue-400 hover:text-blue-300">
                  Retry
                </button>
              </div>
            ) : allTradesHook.trades.length === 0 && !allTradesHook.isLoading ? (
              <div className="text-[10px] text-t-fg text-center py-4">
                No trades recorded on chain
              </div>
            ) : (
              <div className="space-y-0">
                {(() => {
                  const allTrades = allTradesHook.trades;
                  const maxAmount = allTrades.reduce((max, t) => Math.max(max, t.amount), 0) || 1;
                  return allTrades.map((trade, index) => {
                    const fillPercentage = (trade.amount / maxAmount) * 100;
                    const prevPrice = index > 0 ? allTrades[index - 1].price : trade.price;
                    const side = trade.price >= prevPrice ? 'BUY' : 'SELL';

                    return (
                      <Tooltip
                        key={`${trade.tradeId}-${index}`}
                        title={`Trade #${trade.tradeId}`}
                        maxWidth={280}
                        delay={200}
                        content={<TradeTooltipContent trade={trade} side={side} />}
                      >
                        <div className="relative hover:bg-t-card-hover transition-colors cursor-pointer">
                          <div
                            className={`absolute left-0 top-0 h-full opacity-12 rounded-xl ${
                              side === 'BUY' ? 'bg-[#00D084]' : 'bg-[#FF4747]'
                            }`}
                            style={{ width: `${fillPercentage}%` }}
                          />
                          <div className="relative grid grid-cols-[1fr_1fr_1fr_0.6fr] gap-2 py-[3px] px-3 text-[11px]">
                            <div className="text-right text-t-fg-label font-mono tabular-nums truncate min-w-0">
                              {formatAmountDisplay(trade.amount, 4)}
                            </div>
                            <div className={`text-right font-mono font-medium tabular-nums truncate min-w-0 ${side === 'BUY' ? 'text-[#00D084]' : 'text-[#FF4747]'}`}>
                              ${formatPriceDisplay(trade.price, 4)}
                            </div>
                            <div className="text-right text-t-fg font-mono text-[10px] tabular-nums truncate min-w-0">
                              {formatCurrency(trade.tradeValue)}
                            </div>
                            <div className="text-right text-t-fg font-mono text-[10px] tabular-nums min-w-0">
                              {formatTime(new Date(trade.timestamp * 1000).toISOString())}
                            </div>
                          </div>
                        </div>
                      </Tooltip>
                    );
                  });
                })()}

                {allTradesHook.isLoading ? (
                  <div className="flex items-center justify-center py-3 gap-2">
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-60" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500" />
                    </span>
                    <span className="text-[10px] text-t-fg-muted">Loading trades...</span>
                  </div>
                ) : allTradesHook.hasMore ? (
                  <button
                    onClick={allTradesHook.loadMore}
                    className="w-full py-2 text-[10px] text-blue-400 hover:text-blue-300 hover:bg-t-card-hover transition-colors font-medium"
                  >
                    Load more trades...
                  </button>
                ) : allTradesHook.trades.length > 0 ? (
                  <div className="text-[9px] text-t-fg-muted text-center py-2">
                    All {allTradesHook.trades.length} trades loaded
                  </div>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}