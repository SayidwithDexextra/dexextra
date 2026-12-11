import { ethers } from 'ethers'

// Shared by the browser (to sign) and the server (to verify). Keep both in sync
// by only ever building the message through this function.
export function buildWithdrawAuthMessage(p: {
  user: string
  amount: string
  targetChainId: number
  nonce: string
  issuedAt: string
}): string {
  return [
    'Dexetera withdrawal request',
    `Wallet: ${ethers.getAddress(p.user)}`,
    `Amount: ${p.amount} USDC`,
    `Destination chain: ${p.targetChainId}`,
    `Nonce: ${p.nonce}`,
    `Issued at: ${p.issuedAt}`,
  ].join('\n')
}
