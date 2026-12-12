'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * One price level in the order book, with the "make room and tag" effect:
 * - new level: the row grows open (pushing neighbours), tints briefly, size counts up from 0,
 *   and a "+size" tag appears over the total for ~1.8s
 * - more size added to an existing level: size counts up and the "+delta" tag appears
 * - 'confirm': a level that was shown as a faded pending row just landed on-chain.
 *   Minimal: the row fades to full strength and a thin edge line flashes once. No tag, no count-up.
 * Respects prefers-reduced-motion (no motion, tag only).
 */
export type LevelFx = { kind: 'new' | 'inc' | 'confirm'; delta: number; from: number; at: number };

interface OrderBookLevelRowProps {
  side: 'BUY' | 'SELL';
  price: number;
  remaining: number;
  fillPercentage: number;
  fx?: LevelFx;
  formatPrice: (p: number) => string;
  formatAmount: (q: number) => string;
  formatTotal: (usd: number) => string;
  formatDelta: (q: number) => string;
}

const FX_MAX_AGE_MS = 2500;

function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

export function OrderBookLevelRow({
  side, price, remaining, fillPercentage, fx,
  formatPrice, formatAmount, formatTotal, formatDelta,
}: OrderBookLevelRowProps) {
  const isSell = side === 'SELL';
  const color = isSell ? '#FF4747' : '#00D084';
  const rowRef = useRef<HTMLDivElement | null>(null);
  const tintRef = useRef<HTMLDivElement | null>(null);
  const edgeRef = useRef<HTMLDivElement | null>(null);
  const playedAtRef = useRef<number>(0);
  const reduced = usePrefersReducedMotion();

  const [shownQty, setShownQty] = useState<number>(remaining);
  const [tag, setTag] = useState<{ text: string; key: number } | null>(null);
  const countingRef = useRef(false);

  // Keep displayed size in sync when not counting up.
  useEffect(() => {
    if (!countingRef.current) setShownQty(remaining);
  }, [remaining]);

  // Play the effect once per fx event (keyed by fx.at), and only while fresh.
  useLayoutEffect(() => {
    if (!fx || fx.at === playedAtRef.current) return;
    if (Date.now() - fx.at > FX_MAX_AGE_MS) return;
    playedAtRef.current = fx.at;

    if (fx.kind === 'confirm') {
      setShownQty(remaining);
      if (reduced) return;
      if (fx.from === 0 && rowRef.current && typeof rowRef.current.animate === 'function') {
        rowRef.current.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration: 300, easing: 'ease-out' });
      }
      edgeRef.current?.animate?.(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: 900, delay: 150, easing: 'ease-out', fill: 'both' }
      );
      return;
    }

    setTag({ text: `+${formatDelta(fx.delta)}`, key: fx.at });
    const tagTimer = window.setTimeout(() => setTag(null), 1800);

    if (reduced) {
      setShownQty(remaining);
      return () => window.clearTimeout(tagTimer);
    }

    const el = rowRef.current;
    if (fx.kind === 'new' && el && typeof el.animate === 'function') {
      const h = el.offsetHeight || 20;
      el.animate(
        [{ height: '0px', opacity: 0 }, { height: `${h}px`, opacity: 1 }],
        { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' }
      );
      tintRef.current?.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: 1400, delay: 200, easing: 'ease-out', fill: 'both' }
      );
    }

    // Count the size up from its previous value.
    const from = fx.kind === 'new' ? 0 : Math.max(0, fx.from);
    const to = remaining;
    const t0 = performance.now();
    const dur = 600;
    let raf = 0;
    countingRef.current = true;
    const step = (now: number) => {
      let p = Math.min(1, (now - t0) / dur);
      p = 1 - Math.pow(1 - p, 3);
      setShownQty(from + (to - from) * p);
      if (p < 1) raf = requestAnimationFrame(step);
      else countingRef.current = false;
    };
    raf = requestAnimationFrame(step);

    return () => {
      window.clearTimeout(tagTimer);
      cancelAnimationFrame(raf);
      countingRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fx?.at]);

  return (
    <div ref={rowRef} className="relative overflow-hidden hover:bg-t-card-hover transition-colors group">
      {/* Background depth bar */}
      <div
        className={`absolute top-0 h-full opacity-10 ${isSell ? 'right-0 bg-[#FF4747]' : 'left-0 bg-[#00D084]'}`}
        style={{ width: `${fillPercentage}%` }}
      />
      {/* Arrival tint (only visible during the new-level effect) */}
      <div
        ref={tintRef}
        className="absolute inset-0 pointer-events-none"
        style={{ background: isSell ? 'rgba(255,71,71,0.18)' : 'rgba(0,208,132,0.18)', opacity: 0 }}
      />
      {/* Confirm edge line (only visible during the confirm effect) */}
      <div
        ref={edgeRef}
        className="absolute left-0 top-0 bottom-0 w-[2px] pointer-events-none"
        style={{ background: color, opacity: 0 }}
      />
      {/* Content */}
      <div className="relative grid grid-cols-[2fr_1.5fr_1.5fr] gap-2 py-0.5 px-1 text-[11px]">
        <div className="flex items-center justify-center font-mono font-medium tabular-nums" style={{ color }}>
          {formatPrice(price)}
        </div>
        <div className="flex items-center justify-center text-t-fg-label font-mono tabular-nums">
          {formatAmount(shownQty)}
        </div>
        <div className="flex items-center justify-center text-t-fg font-mono text-[10px] tabular-nums">
          {formatTotal(shownQty * (price || 0))}
        </div>
      </div>
      {/* "+size" tag */}
      {tag && (
        <span
          key={tag.key}
          className="ob-level-tag absolute right-1 top-1/2 font-mono text-[9.5px] font-semibold leading-none px-1.5 py-[3px] rounded-[3px] pointer-events-none whitespace-nowrap"
          style={{
            background: isSell ? '#361516' : '#0b2e22',
            color: isSell ? '#ff8a8a' : '#4fe7ad',
            border: `1px solid ${isSell ? 'rgba(255,71,71,0.45)' : 'rgba(0,208,132,0.45)'}`,
          }}
        >
          {tag.text}
        </span>
      )}
      <style jsx>{`
        .ob-level-tag {
          transform: translateY(-50%);
          animation: obLevelTag 1800ms ease-out forwards;
        }
        @keyframes obLevelTag {
          0% { opacity: 0; transform: translate(6px, -50%); }
          12% { opacity: 1; transform: translate(0, -50%); }
          75% { opacity: 1; transform: translate(0, -50%); }
          100% { opacity: 0; transform: translate(0, -80%); }
        }
        @media (prefers-reduced-motion: reduce) {
          .ob-level-tag { animation: none; }
        }
      `}</style>
    </div>
  );
}

/**
 * An order that has been sent but is not on-chain yet. Shown faded, with no depth bar.
 * Removed when it confirms (the real level then plays the 'confirm' effect) or fails.
 */
export function OrderBookPendingRow({
  side, price, size, formatPrice, formatAmount, formatTotal,
}: {
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  formatPrice: (p: number) => string;
  formatAmount: (q: number) => string;
  formatTotal: (usd: number) => string;
}) {
  const color = side === 'SELL' ? '#FF4747' : '#00D084';
  return (
    <div className="ob-pending-row relative overflow-hidden" title="Pending: waiting for the blockchain to confirm">
      <div className="relative grid grid-cols-[2fr_1.5fr_1.5fr] gap-2 py-0.5 px-1 text-[11px]">
        <div className="flex items-center justify-center font-mono font-medium tabular-nums" style={{ color }}>
          {formatPrice(price)}
        </div>
        <div className="flex items-center justify-center text-t-fg-label font-mono tabular-nums">
          {formatAmount(size)}
        </div>
        <div className="flex items-center justify-center text-t-fg font-mono text-[10px] tabular-nums">
          {formatTotal(size * (price || 0))}
        </div>
      </div>
      <style jsx>{`
        .ob-pending-row {
          opacity: 0.45;
          animation: obPendingIn 200ms ease-out;
        }
        @keyframes obPendingIn {
          from { opacity: 0; }
          to { opacity: 0.45; }
        }
        @media (prefers-reduced-motion: reduce) {
          .ob-pending-row { animation: none; }
        }
      `}</style>
    </div>
  );
}

export default OrderBookLevelRow;
