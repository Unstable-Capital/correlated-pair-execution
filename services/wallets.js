import { Wallet } from 'ethers';

/**
 * Parse configured wallets from WALLETS_JSON.
 * Mirrors existing validation from index.js so both CLIs behave consistently.
 * @param {number} [requiredCount] - Optional minimum number of wallets expected.
 * @returns {{sk: string, pk: string}[]} Array of normalized wallet configs.
 */
export function parseWalletsFromEnv(requiredCount) {
  const raw = process.env.WALLETS_JSON || '[]';
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('[Wallets] Invalid WALLETS_JSON: must be valid JSON');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('[Wallets] WALLETS_JSON must be an array');
  }

  const wallets = parsed.map((entry, idx) => {
    const skRaw = entry?.sk || entry?.privateKey || '';
    if (!skRaw) {
      throw new Error(`[Wallets] Wallet entry ${idx} missing sk/privateKey`);
    }
    const sk = skRaw.startsWith('0x') ? skRaw : `0x${skRaw}`;
    const addr = new Wallet(sk).address;
    if (entry.pk && String(entry.pk).toLowerCase() !== addr.toLowerCase()) {
      throw new Error(`[Wallets] Configured pk ${entry.pk} does not match derived address ${addr}`);
    }
    return { sk, pk: addr };
  });

  if (requiredCount != null && wallets.length < requiredCount) {
    throw new Error(`[Wallets] Not enough wallets: need ${requiredCount}, have ${wallets.length}`);
  }

  return wallets;
}
