import { getTxs } from '../utils/getTxs.js';
import { sendTx } from '../utils/sendTx.js';
import { zeroAddress } from 'viem';
import { extractSettledAmount } from '../utils/extractSettledAmount.js';

// https://0x.org/docs/api
// v2 uses single base URL with chainId param
const baseUrl = 'https://api.0x.org/';

// Chain name to chainId mapping
export const chainToId = {
	ethereum: '1',
	bsc: '56',
	polygon: '137',
	optimism: '10',
	arbitrum: '42161',
	avax: '43114',
	base: '8453',
	linea: '59144',
	scroll: '534352',
	blast: '81457',
	mantle: '5000',
};

export const name = 'Matcha';
export const token = 'ZRX';

const nativeToken = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

// AllowanceHolder contract addresses by hardfork
// https://0x.org/docs/introduction/0x-cheat-sheet
const allowanceHolderCancun = '0x0000000000001fF3684f28c67538d4D072C22734';
const allowanceHolderShanghai = '0x0000000000005E88410CcDFaDe4a5EfaE4b49562';

// Shanghai hardfork chains use different address
const shanghaiChains = new Set(['mantle']);

export function approvalAddress(chain) {
	return shanghaiChains.has(chain) ? allowanceHolderShanghai : allowanceHolderCancun;
}

/**
 * Get quote from 0x/Matcha API v2 (AllowanceHolder)
 *
 * Pipeline:
 * 1. GET /swap/allowance-holder/price - get indicative price (with baseline slippage)
 * 2. onPriceComplete() - signal price is ready
 * 3. getSlippage() - calculate slippage from quote vs target (if targetBps mode)
 * 4. GET /swap/allowance-holder/quote - get firm quote with transaction data
 *
 * @param {string} chain - Chain name
 * @param {string} from - From token address
 * @param {string} to - To token address
 * @param {string} amount - Amount in wei
 * @param {Object} extra - Extra parameters
 * @param {string} extra.userAddress - User address for transaction
 * @param {string} extra.slippage - Baseline slippage percentage (e.g., "0.5" for 0.5%)
 * @param {Function} extra.onPriceComplete - Callback when price is ready
 * @param {Function} extra.getSlippage - Callback to calculate slippage from quote
 */
export async function getQuote(chain, from, to, amount, extra = {}) {
	const { userAddress, slippage, onPriceComplete, getSlippage } = extra;

	const chainId = chainToId[chain];
	if (!chainId) {
		throw new Error(`Matcha: Chain ${chain} not supported`);
	}

	const tokenFrom = from === zeroAddress ? nativeToken : from;
	const tokenTo = to === zeroAddress ? nativeToken : to;

	const headers = {
		'0x-api-key': process.env.ZERO_X_API_KEY,
		'0x-version': 'v2',
	};

	// Step 1: Get indicative price (with baseline slippage like Odos)
	// slippageBps is integer (50 = 0.5%)
	const baselineSlippageBps = Math.round(Number(slippage) * 100);
	const priceParams = new URLSearchParams({
		chainId,
		sellToken: tokenFrom,
		buyToken: tokenTo,
		sellAmount: amount,
		slippageBps: baselineSlippageBps.toString(),
	});

	const priceResponse = await fetch(`${baseUrl}swap/allowance-holder/price?${priceParams}`, { headers });

	if (!priceResponse.ok) {
		const errorText = await priceResponse.text();
		throw new Error(`Matcha price API error: ${priceResponse.status} - ${errorText}`);
	}

	const priceData = await priceResponse.json();

	if (!priceData.buyAmount) {
		throw new Error(`Matcha: No buyAmount in price response`);
	}

	// Step 2: Signal price is ready
	onPriceComplete?.();

	// Step 3: Calculate slippage from quote vs target (if targetBps mode)
	const finalSlippage = getSlippage
		? getSlippage({ amountReturned: priceData.buyAmount })
		: Number(slippage);

	// Convert to bps for v2 API (0.5% -> 50 bps)
	const finalSlippageBps = Math.round(finalSlippage * 100);

	// Step 4: Get firm quote with transaction data
	// Only if userAddress is provided (not zeroAddress)
	let quoteData = null;
	if (userAddress && userAddress !== zeroAddress) {
		const quoteParams = new URLSearchParams({
			chainId,
			sellToken: tokenFrom,
			buyToken: tokenTo,
			sellAmount: amount,
			slippageBps: finalSlippageBps.toString(),
			taker: userAddress,
		});

		const quoteResponse = await fetch(`${baseUrl}swap/allowance-holder/quote?${quoteParams}`, { headers });

		if (!quoteResponse.ok) {
			const errorText = await quoteResponse.text();
			throw new Error(`Matcha quote API error: ${quoteResponse.status} - ${errorText}`);
		}

		quoteData = await quoteResponse.json();

		if (!quoteData.transaction?.data) {
			throw new Error(`Matcha: No transaction data in quote response`);
		}
	}

	// Use quote data if available, otherwise fall back to price data
	// v2 API returns tx fields under 'transaction' object
	const finalBuyAmount = quoteData?.buyAmount ?? priceData.buyAmount;
	const estimatedGas = quoteData?.transaction?.gas ?? priceData.gas ?? priceData.estimatedGas ?? 200000;

	// AllowanceHolder: approval target from response or fallback to known address
	const approvalTarget = quoteData?.issues?.allowance?.spender ?? approvalAddress(chain);

	return {
		amountReturned: finalBuyAmount,
		estimatedGas: estimatedGas,
		tokenApprovalAddress: approvalTarget,
		rawQuote: quoteData ?? priceData,
	};
}

export async function swap({ signingWallet, tokens, fromAmount, from, rawQuote, eip5792, chain, gasFetchPromise }) {
	// v2 API returns tx fields under 'transaction' object
	const txs = getTxs({
		fromAddress: signingWallet.address,
		routerAddress: rawQuote.transaction.to,
		data: rawQuote.transaction.data,
		value: rawQuote.transaction.value || '0',
		fromTokenAddress: tokens.fromToken.address,
		fromAmount,
		eip5792,
		tokenApprovalAddress: rawQuote.issues?.allowance?.spender ?? approvalAddress(chain),
	});

	let settledAmount = null;
	const { hash: txHash, gasUsed } = await sendTx(txs, signingWallet, {
		gasFetchPromise,
		onReceipt: (receipt) => {
			const value = extractSettledAmount(receipt, tokens?.toToken?.address, signingWallet.address);
			if (value != null) {
				settledAmount = value;
			}
		}
	});

	return {
		txHash,
		settledAmount: settledAmount != null ? settledAmount.toString() : null,
		gasUsed: gasUsed.toString()
	};
}

export const getTxData = ({ rawQuote }) => rawQuote?.transaction?.data;

export const getTx = ({ rawQuote }) => ({
	to: rawQuote.transaction.to,
	data: rawQuote.transaction.data,
	value: rawQuote.transaction.value || '0'
});
