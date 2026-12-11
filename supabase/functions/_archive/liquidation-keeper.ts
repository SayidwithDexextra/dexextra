import "jsr:@supabase/functions-js/edge-runtime.d.ts";
export const verifyJwt = false;

import { createWalletClient, createPublicClient, http, encodeFunctionData } from "npm:viem";
import { privateKeyToAccount } from "npm:viem/accounts";

// Minimal ABI for pokeLiquidations
const OB_ABI = [
  {
    inputs: [],
    name: "pokeLiquidations",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
];

const HYPERLIQUID_CHAIN_ID = 999; // default to Hyperliquid mainnet
const HYPERLIQUID_DEFAULT_RPC =
  "<removed: set HYPERLIQUID_RPC_URL>";

function getRpcUrl(chainId: number) {
  const specific = Deno.env.get(`RPC_URL_${chainId}`);
  if (specific) return specific;
  if (chainId === HYPERLIQUID_CHAIN_ID) {
    return Deno.env.get("HYPERLIQUID_RPC_URL") || HYPERLIQUID_DEFAULT_RPC;
  }
  return Deno.env.get("RPC_URL") || HYPERLIQUID_DEFAULT_RPC;
}

function getAccount() {
  let pk = Deno.env.get("RELAYER_PRIVATE_KEY") || "";
  pk = pk.trim();
  if ((pk.startsWith('"') && pk.endsWith('"')) || (pk.startsWith("'") && pk.endsWith("'"))) {
    pk = pk.slice(1, -1);
  }
  if (/^[0-9a-fA-F]{64}$/.test(pk)) pk = `0x${pk}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) {
    throw new Error("RELAYER_PRIVATE_KEY must be a 0x-prefixed 64-hex string");
  }
  return privateKeyToAccount(pk as `0x${string}`);
}

function buildChain(chainId: number, rpcUrl: string) {
  return {
    id: chainId,
    name: chainId === HYPERLIQUID_CHAIN_ID ? "hyperliquid" : `chain-${chainId}`,
    nativeCurrency: { name: "HL", symbol: "HL", decimals: 18 },
    rpcUrls: {
      default: { http: [rpcUrl] },
      public: { http: [rpcUrl] },
    },
  } as const;
}

function json(headers?: Record<string, string>) {
  return {
    headers: {
      "content-type": "application/json",
      ...(headers || {}),
    },
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getRecommendedFees(publicClient: any) {
  try {
    const fees = await publicClient.estimateFeesPerGas();
    return {
      maxFeePerGas: (fees.maxFeePerGas ?? fees.maxBaseFeePerGas ?? fees.gasPrice) * 12n / 10n,
      maxPriorityFeePerGas: (fees.maxPriorityFeePerGas ?? 1_500_000_000n) * 12n / 10n,
    } as { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
  } catch {
    try {
      const gasPrice = await publicClient.getGasPrice();
      return { maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice };
    } catch {
      return { maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n };
    }
  }
}

function bumpFees(
  fees: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint },
  attempt: number,
) {
  const factor = 10n + BigInt(Math.min(5 + attempt * 5, 50));
  const scale = (x?: bigint) => (x ? (x * (100n + factor)) / 100n : x);
  return {
    maxFeePerGas: scale(fees.maxFeePerGas),
    maxPriorityFeePerGas: scale(fees.maxPriorityFeePerGas),
  };
}

async function sendWithManagedNonce(
  wallet: any,
  publicClient: any,
  to: `0x${string}`,
  data: `0x${string}`,
) {
  let localNonce = await publicClient.getTransactionCount({
    address: wallet.account.address,
    blockTag: "pending",
  });

  let baseFees = await getRecommendedFees(publicClient);

  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptFees = bumpFees(baseFees, attempt);
    try {
      const hash = await wallet.sendTransaction({
        to,
        data,
        nonce: localNonce,
        maxFeePerGas: attemptFees.maxFeePerGas,
        maxPriorityFeePerGas: attemptFees.maxPriorityFeePerGas,
      });
      console.log("tx sent", { to, nonce: String(localNonce), hash });
      return { ok: true as const, tx: hash };
    } catch (e: any) {
      const msg = String(e?.message || e || "");
      console.log("send error", { attempt, msg });

      const nonceTooLow = /nonce\s+too\s+low|already\s+known|nonce\s+provided.*lower|replacement\s+transaction\s+underpriced/i.test(msg);
      const underpriced = /underpriced|fee\s+too\s+low/i.test(msg);

      if (nonceTooLow) {
        const pending = await publicClient.getTransactionCount({
          address: wallet.account.address,
          blockTag: "pending",
        });
        localNonce = pending > localNonce ? pending : (localNonce + 1n);
        await sleep(250 * (attempt + 1));
        continue;
      }

      if (underpriced) {
        await sleep(200 * (attempt + 1));
        continue;
      }

      return { ok: false as const, error: msg };
    }
  }
  return { ok: false as const, error: "Failed to send after retries" };
}

async function callPokeDirect(address: string, chainId?: number) {
  try {
    const target = address as `0x${string}`;
    const rpcUrl = getRpcUrl(chainId || HYPERLIQUID_CHAIN_ID);
    const account = getAccount();
    const chain = buildChain(chainId || HYPERLIQUID_CHAIN_ID, rpcUrl);

    const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

    const data = encodeFunctionData({ abi: OB_ABI, functionName: "pokeLiquidations" });

    const result = await sendWithManagedNonce(wallet, publicClient, target, data as `0x${string}`);
    return result;
  } catch (e: any) {
    return { ok: false as const, error: String(e?.message || e) };
  }
}

function norm(a?: string | null) {
  if (!a) return "";
  return a.trim().toLowerCase();
}

function isAddr(a: string) {
  return /^0x[0-9a-f]{40}$/i.test(a);
}

function extractAddresses(body: any) {
  const out = new Set<string>();

  // Explicit
  if (Array.isArray(body?.addresses)) body.addresses.forEach((x: string) => isAddr(norm(x)) && out.add(norm(x)));
  if (isAddr(norm(body?.address))) out.add(norm(body.address));

  // Alchemy variants
  const pushLogs = (logs?: any[]) => logs?.forEach((l: any) => isAddr(norm(l?.address)) && out.add(norm(l.address)));
  pushLogs(body?.event?.data?.block?.logs);
  pushLogs(body?.block?.logs);
  pushLogs(body?.event?.logs);
  pushLogs(body?.logs);
  pushLogs(body?.payload?.logs);

  const pushActivity = (acts?: any[]) => acts?.forEach((a: any) => {
    const c = norm(a?.contractAddress || a?.rawContract?.address || a?.toAddress);
    if (isAddr(c)) out.add(c);
  });
  pushActivity(body?.event?.activity);
  pushActivity(body?.activity);

  return Array.from(out.values());
}

function getDefaultTargets(): string[] {
  const candidates = [
    Deno.env.get("POKE_DEFAULT_TARGETS"),
    Deno.env.get("LIQ_TARGETS"),
    Deno.env.get("ORDERBOOK_ADDRESS"),
    Deno.env.get("POKE_TARGET"),
    Deno.env.get("OB_ADDRESS"),
  ].filter(Boolean) as string[];
  const parts = candidates.flatMap((s) => s.split(/[\s,;]+/));
  const out = new Set<string>();
  for (const p of parts) if (isAddr(norm(p))) out.add(norm(p));
  return Array.from(out.values());
}

async function processAddressesNow(addresses: string[], chainId?: number) {
  const concurrency = 1; // serialize to avoid nonce races
  let i = 0;
  async function worker() {
    while (i < addresses.length) {
      const idx = i++;
      const addr = addresses[idx];
      try {
        console.log("poke start", { addr, chainId });
        const res = await callPokeDirect(addr, chainId || HYPERLIQUID_CHAIN_ID);
        console.log("poke result", addr, res);
      } catch (err) {
        console.log("poke error", addr, String((err as any)?.message || err));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, addresses.length) }).map(() => worker()));
}

Deno.serve(async (req) => {
  const method = req.method.toUpperCase();
  if (method === "POST") {
    const raw = await req.text();
    console.log("liquidation-keeper POST received", { length: raw.length });

    let body: any = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const chainId = Number((body && (body.chainId ?? body.chain_id)) || (Deno.env.get("CHAIN_ID") ?? HYPERLIQUID_CHAIN_ID));

    const addresses = extractAddresses(body);
    const defaults = getDefaultTargets();
    const finalTargets = addresses.length > 0 ? addresses : defaults;

    console.log("targets", { provided: addresses.length, defaults: defaults.length, final: finalTargets.length, chainId });

    if (finalTargets.length > 0) {
      await processAddressesNow(finalTargets, chainId);
    } else {
      console.log("no targets to process");
    }

    return new Response(JSON.stringify({ ok: true, accepted: true, processed: finalTargets.length }), { status: 200, ...json() });
  }

  return new Response(
    JSON.stringify({ ok: true, message: "liquidation-keeper (managed nonce, logs on)" }),
    { status: 200, ...json() },
  );
});