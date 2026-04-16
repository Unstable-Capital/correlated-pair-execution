/**
 * Wallet funding — transfers base tokens from a funding wallet to test wallets.
 *
 * Sequential execution (one transfer at a time) to avoid nonce contention
 * on the single funding wallet.
 */

import { ethers } from 'ethers';

const ERC20_ABI = [
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

/**
 * Transfer native ETH from funding wallet to target.
 * @param {import('ethers').Wallet} fundingWallet
 * @param {string} targetAddress
 * @param {bigint} amountWei
 * @returns {Promise<string>} tx hash
 */
export async function transferEth(fundingWallet, targetAddress, amountWei) {
  const tx = await fundingWallet.sendTransaction({
    to: targetAddress,
    value: amountWei,
  });
  await tx.wait();
  console.log(`  Sent ${ethers.formatEther(amountWei)} ETH → ${targetAddress.slice(0, 10)} (tx: ${tx.hash.slice(0, 14)})`);
  return tx.hash;
}

/**
 * Transfer ERC20 token from funding wallet to target.
 * @param {import('ethers').Wallet} fundingWallet
 * @param {string} tokenAddress
 * @param {string} targetAddress
 * @param {bigint} amount - in token's smallest unit
 * @param {string} [symbol] - for logging
 * @returns {Promise<string>} tx hash
 */
export async function transferToken(fundingWallet, tokenAddress, targetAddress, amount, symbol) {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, fundingWallet);
  const sym = symbol || await token.symbol();
  const dec = await token.decimals();
  const tx = await token.transfer(targetAddress, amount);
  await tx.wait();
  console.log(`  Sent ${ethers.formatUnits(amount, dec)} ${sym} → ${targetAddress.slice(0, 10)} (tx: ${tx.hash.slice(0, 14)})`);
  return tx.hash;
}

/**
 * Check funding wallet has sufficient balances.
 * @param {import('ethers').Wallet} fundingWallet
 * @param {Object} required - { ETH: amountWei, WETH: amountWei, USDC: amountWei, WBTC: amountWei }
 * @param {Object} tokenAddresses - { WETH: addr, USDC: addr, WBTC: addr }
 * @returns {Promise<{ sufficient: boolean, balances: Object, shortfalls: string[] }>}
 */
export async function checkFundingBalance(fundingWallet, required, tokenAddresses) {
  const balances = {};
  const shortfalls = [];

  // Check native ETH
  const ethBal = await fundingWallet.provider.getBalance(fundingWallet.address);
  balances.ETH = ethBal;
  if (required.ETH && ethBal < required.ETH) {
    shortfalls.push(`ETH: have ${ethers.formatEther(ethBal)}, need ${ethers.formatEther(required.ETH)}`);
  }

  // Check ERC20 tokens
  for (const [symbol, addr] of Object.entries(tokenAddresses)) {
    if (!required[symbol]) continue;
    const token = new ethers.Contract(addr, ERC20_ABI, fundingWallet.provider);
    const bal = await token.balanceOf(fundingWallet.address);
    balances[symbol] = bal;
    const dec = await token.decimals();
    if (bal < required[symbol]) {
      shortfalls.push(`${symbol}: have ${ethers.formatUnits(bal, dec)}, need ${ethers.formatUnits(required[symbol], dec)}`);
    }
  }

  return {
    sufficient: shortfalls.length === 0,
    balances,
    shortfalls,
  };
}

/**
 * Fund a test wallet with a base token to reach the target USD value.
 * Processes funding requests sequentially (caller must await each before next).
 *
 * @param {import('ethers').Wallet} fundingWallet
 * @param {string} targetAddress
 * @param {string} baseToken - 'ETH', 'WETH', 'USDC', 'WBTC'
 * @param {bigint} amount - amount in smallest unit
 * @param {Object} tokenAddresses - { WETH: addr, USDC: addr, WBTC: addr }
 * @returns {Promise<string>} tx hash
 */
export async function fundWallet(fundingWallet, targetAddress, baseToken, amount, tokenAddresses) {
  if (baseToken === 'ETH') {
    return transferEth(fundingWallet, targetAddress, amount);
  }
  const addr = tokenAddresses[baseToken];
  if (!addr) throw new Error(`No address for base token ${baseToken}`);
  return transferToken(fundingWallet, addr, targetAddress, amount, baseToken);
}
