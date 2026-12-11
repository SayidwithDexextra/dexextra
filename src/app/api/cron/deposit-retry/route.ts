import { NextResponse } from 'next/server'
import { ethers } from 'ethers'
import { createClient } from '@supabase/supabase-js'
import { sendWithNonceRetry } from '@/lib/relayerRouter'
import { getDepositWithdrawalRelayerKey } from '@/lib/relayerKeys'

export const runtime = 'nodejs'
export const maxDuration = 120
export const dynamic = 'force-dynamic'

/**
 * /api/cron/deposit-retry  (Vercel Cron, every 5 minutes)
 *
 * Safety net for Arbitrum -> HyperEVM deposits. The Alchemy deposit webhook
 * fires once; if the hub credit fails at that moment (RPC outage, relayer out
 * of gas, deposit not yet final), the user's USDC sits in the spoke vault
 * without a hub credit. This worker finds those rows in `bridge_deposits` and
 * finishes the hub credit.
 *
 * Safety rules
 *   - Only rows received in the last DEPOSIT_RETRY_LOOKBACK_HOURS (default 72)
 *     and older than 3 minutes (gives the webhook time to finish first).
 *   - Re-verifies the deposit on Arbitrum: the exact log must be a USDC
 *     Transfer from the user to the spoke vault, with the same amount, and be
 *     final. The depositId must match keccak(chainId, txHash, logIndex).
 *   - Never credits transfers from contracts (e.g. old vault migrations).
 *   - CollateralHub.processedDepositIds is checked first; the hub contract also
 *     refuses duplicates on-chain, so a double credit is impossible.
 */

const ARB_CHAIN_ID = 42161
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)')
const NATIVE_USDC_ARB = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const PUBLIC_HYPEREVM_RPC = 'https://rpc.hyperliquid.xyz/evm'
const PUBLIC_ARB_RPC = 'https://arb1.arbitrum.io/rpc'
const DEFAULT_VAULT_ARB = '0xE5A57E4A503eEF1DC320b7f7aAA1e768EEA093B9'
const DEFAULT_COLLATERAL_HUB = '0xB4d81a5093dB98de9088a061fb1b3982Fe09D3b5'
const MAX_PER_RUN = 10

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function isAuthorized(request: Request): boolean {
  const auth = String(request.headers.get('authorization') || '').trim()
  if (!auth.toLowerCase().startsWith('bearer ')) return false
  const presented = auth.slice(7).trim()
  const cronSecret = String(process.env.CRON_SECRET || '').trim()
  const adminKey = String(process.env.ADMIN_API_KEY || '').trim()
  return (!!cronSecret && constantTimeEqual(presented, cronSecret)) ||
    (!!adminKey && constantTimeEqual(presented, adminKey))
}

async function pickProvider(urls: (string | undefined)[], chainId: number): Promise<ethers.JsonRpcProvider> {
  const network = ethers.Network.from(chainId)
  const list = urls.filter((u, i, arr): u is string => !!u && arr.indexOf(u) === i)
  for (let i = 0; i < list.length; i++) {
    const p = new ethers.JsonRpcProvider(list[i], network, { staticNetwork: network })
    if (i === list.length - 1) return p
    try {
      await Promise.race([
        p.getBlockNumber(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000)),
      ])
      return p
    } catch {
      p.destroy()
    }
  }
  throw new Error(`no RPC for chain ${chainId}`)
}

function toBytes32Address(addr: string): string {
  return '0x' + '0'.repeat(24) + addr.toLowerCase().replace(/^0x/, '')
}

function depositIdFor(chainId: number, txHash: string, logIndex: number): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(['uint64', 'bytes32', 'uint32'], [chainId, txHash, logIndex]),
  )
}

function shortErr(e: any): string {
  return String(e?.reason || e?.shortMessage || e?.message || e || '').slice(0, 300)
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }

  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL as string
  const supaKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY) as string
  if (!supaUrl || !supaKey) {
    return NextResponse.json({ ok: false, error: 'supabase not configured' }, { status: 500 })
  }
  const supabase = createClient(supaUrl, supaKey, { auth: { autoRefreshToken: false, persistSession: false } })

  const lookbackHours = Math.min(Math.max(Number(process.env.DEPOSIT_RETRY_LOOKBACK_HOURS || '72'), 1), 24 * 14)
  const since = new Date(Date.now() - lookbackHours * 3600_000).toISOString()
  const until = new Date(Date.now() - 3 * 60_000).toISOString()

  const { data: rows, error } = await supabase
    .from('bridge_deposits')
    .select('chain_id, tx_hash, log_index, user_address, token_address, amount, deposit_id, received_at')
    .eq('processed', false)
    .eq('chain_id', ARB_CHAIN_ID)
    .gte('received_at', since)
    .lte('received_at', until)
    .order('received_at', { ascending: true })
    .limit(50)
  if (error) {
    console.error('[deposit-retry] query failed', error.message)
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
  }
  if (!rows || rows.length === 0) {
    return NextResponse.json({ ok: true, checked: 0, credited: 0 })
  }

  const vaultAddr = ethers.getAddress(process.env.SPOKE_ARBITRUM_VAULT_ADDRESS || DEFAULT_VAULT_ARB)
  const usdcSet = new Set(
    [process.env.SPOKE_ARBITRUM_USDC_ADDRESS, process.env.SPOKE_ARBITRUM_NATIVE_USDC_ADDRESS, NATIVE_USDC_ARB]
      .filter((a): a is string => !!a && ethers.isAddress(a))
      .map((a) => a.toLowerCase()),
  )
  const collateralHubAddr = process.env.COLLATERAL_HUB_ADDRESS || DEFAULT_COLLATERAL_HUB
  const hubInbox = process.env.HUB_INBOX_ADDRESS || ''
  const outboxArb = process.env.SPOKE_OUTBOX_ADDRESS_ARBITRUM || process.env.SPOKE_OUTBOX_ADDRESS || ''
  const srcApp = process.env.BRIDGE_REMOTE_APP_ARBITRUM || (outboxArb ? toBytes32Address(outboxArb) : '')
  const finality = Number(process.env.ARBITRUM_FINALITY_BLOCKS || '10')
  const pk = getDepositWithdrawalRelayerKey()

  if (!hubInbox || !ethers.isAddress(hubInbox) || !/^0x[0-9a-fA-F]{64}$/.test(srcApp) || !pk) {
    console.error('[deposit-retry] missing config', {
      hubInbox: !!hubInbox, srcApp: !!srcApp, relayerKey: !!pk,
    })
    return NextResponse.json({ ok: false, error: 'missing bridge config' }, { status: 500 })
  }

  const arb = await pickProvider(
    [process.env.ALCHEMY_ARBITRUM_HTTP, process.env.RPC_URL_ARBITRUM, process.env.ARBITRUM_RPC_URL, PUBLIC_ARB_RPC],
    ARB_CHAIN_ID,
  )
  const hub = await pickProvider(
    [process.env.HUB_RPC_URL, process.env.RPC_URL, process.env.RPC_URL_BACKUP, PUBLIC_HYPEREVM_RPC],
    Number(process.env.CHAIN_ID || '999'),
  )
  const collateralHub = new ethers.Contract(
    collateralHubAddr,
    ['function processedDepositIds(bytes32) view returns (bool)'],
    hub,
  )
  const vault = new ethers.Contract(
    vaultAddr,
    [
      'function hasDeposited(address) view returns (bool)',
      'function recordPassiveDeposit(address user, uint256 amount) external',
    ],
    arb,
  )
  const head = await arb.getBlockNumber()

  const results: any[] = []
  let credited = 0
  let attempts = 0

  for (const r of rows as any[]) {
    if (attempts >= MAX_PER_RUN) break
    const tag = { depositId: r.deposit_id, tx: r.tx_hash, logIndex: r.log_index }
    try {
      // 1. Already credited on the hub? Just mark the row.
      if (await collateralHub.processedDepositIds(r.deposit_id)) {
        await supabase.from('bridge_deposits').update({ processed: true }).eq('deposit_id', r.deposit_id)
        results.push({ ...tag, status: 'already_credited' })
        continue
      }

      // 2. Re-verify the deposit on Arbitrum.
      if (depositIdFor(ARB_CHAIN_ID, r.tx_hash, Number(r.log_index)).toLowerCase() !== String(r.deposit_id).toLowerCase()) {
        results.push({ ...tag, status: 'skip_id_mismatch' })
        continue
      }
      const rc = await arb.getTransactionReceipt(r.tx_hash)
      if (!rc || rc.status !== 1) {
        results.push({ ...tag, status: 'skip_no_receipt' })
        continue
      }
      if (head - rc.blockNumber < finality) {
        results.push({ ...tag, status: 'wait_finality' })
        continue
      }
      const lg = rc.logs.find((l) => l.index === Number(r.log_index))
      if (!lg || lg.topics[0] !== TRANSFER_TOPIC || lg.topics.length < 3) {
        results.push({ ...tag, status: 'skip_not_transfer' })
        continue
      }
      const token = ethers.getAddress(lg.address)
      const from = ethers.getAddress('0x' + lg.topics[1].slice(26))
      const to = ethers.getAddress('0x' + lg.topics[2].slice(26))
      const amount = BigInt(lg.data)
      if (!usdcSet.has(token.toLowerCase()) || to !== vaultAddr || amount <= 0n ||
          amount.toString() !== String(r.amount) ||
          from.toLowerCase() !== String(r.user_address).toLowerCase()) {
        results.push({ ...tag, status: 'skip_not_vault_deposit' })
        continue
      }
      const code = await arb.getCode(from)
      if (code && code !== '0x') {
        results.push({ ...tag, status: 'skip_contract_sender' })
        continue
      }

      attempts++

      // 3. Make sure the user is whitelisted on the spoke vault for later withdrawals.
      try {
        if (!(await vault.hasDeposited(from))) {
          const spokeWallet = new ethers.Wallet(pk, arb)
          const tx = await (vault.connect(spokeWallet) as any).recordPassiveDeposit(from, amount)
          await tx.wait()
        }
      } catch (e) {
        console.warn('[deposit-retry] recordPassiveDeposit failed (continuing)', shortErr(e))
      }

      // 4. Credit on the hub.
      const hubWallet = new ethers.Wallet(pk, hub)
      const inbox = new ethers.Contract(
        hubInbox,
        ['function receiveMessage(uint64 srcDomain, bytes32 srcApp, bytes payload) external'],
        hubWallet,
      )
      const payload = ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint8', 'address', 'address', 'uint256', 'bytes32'],
        [1, from, token, amount, r.deposit_id],
      )
      try {
        await inbox.receiveMessage.staticCall(ARB_CHAIN_ID, srcApp, payload)
      } catch (simErr: any) {
        const msg = shortErr(simErr)
        if (msg.toLowerCase().includes('processed')) {
          await supabase.from('bridge_deposits').update({ processed: true }).eq('deposit_id', r.deposit_id)
          results.push({ ...tag, status: 'already_credited' })
          continue
        }
        throw new Error(`simulate failed: ${msg}`)
      }
      const tx = await sendWithNonceRetry({
        provider: hub,
        wallet: hubWallet,
        contract: inbox as any,
        method: 'receiveMessage',
        args: [ARB_CHAIN_ID, srcApp, payload],
        overrides: { gasLimit: 300000n },
        label: 'deposit-retry:hub:receiveMessage',
      })
      const hubRc = await tx.wait()
      await supabase.from('bridge_deposits').update({ processed: true }).eq('deposit_id', r.deposit_id)
      credited++
      console.log('[deposit-retry] credited', { ...tag, user: from, amount: amount.toString(), hubTx: tx.hash })
      results.push({ ...tag, status: 'credited', hubTx: tx.hash, block: hubRc?.blockNumber })
    } catch (e) {
      console.error('[deposit-retry] failed', tag, shortErr(e))
      results.push({ ...tag, status: 'error', error: shortErr(e) })
    }
  }

  console.log(`[deposit-retry] checked=${rows.length} credited=${credited}`)
  return NextResponse.json({ ok: true, checked: rows.length, credited, results })
}
