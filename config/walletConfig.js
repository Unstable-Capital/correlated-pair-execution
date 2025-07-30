import { createWalletClient, http } from 'viem';
import { privateKeyToAccount }   from 'viem/accounts';
import 'dotenv/config';

// load from env (and check)
export const PK  = process.env.PRIVATE_KEY;
export const RPC = process.env.RPC_URL_BASE;
if (!PK)  throw new Error('Missing PRIVATE_KEY env-var');
if (!RPC) throw new Error('Missing RPC_URL_BASE env-var');

// build a single walletClient; chain will be overridden per call
export const walletClient = createWalletClient({
  transport: http(RPC),
  account: privateKeyToAccount(PK.startsWith('0x') ? PK : `0x${PK}`)
});
