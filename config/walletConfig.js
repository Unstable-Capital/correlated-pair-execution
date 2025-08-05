import { createWalletClient, http } from 'viem';
import { privateKeyToAccount }   from 'viem/accounts';
import 'dotenv/config';

// load from env (and check)
export const SK  = process.env.TEST_USER_SK;
export const PK = process.env.TEST_USER_PK;
export const RPC = process.env.RPC_URL_BASE;
if (!SK)  throw new Error('Missing TEST_USER_SK env-var');
if (!RPC) throw new Error('Missing RPC_URL_BASE env-var');

// build a single walletClient; chain will be overridden per call
export const walletClient = createWalletClient({
  transport: http(RPC),
  account: privateKeyToAccount(SK.startsWith('0x') ? SK : `0x${SK}`)
});
