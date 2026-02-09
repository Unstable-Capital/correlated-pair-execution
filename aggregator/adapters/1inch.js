import { getTxs } from '../utils/getTxs.js';
import { sendTx } from '../utils/sendTx.js';
import { zeroAddress } from 'viem';
import { extractSettledAmount } from '../utils/extractSettledAmount.js';

// https://portal.1inch.dev/documentation/apis/swap/classic-swap/introduction
export const chainToId = {
	ethereum: 1,
	bsc: 56,
	polygon: 137,
	optimism: 10,
	arbitrum: 42161,
	gnosis: 100,
	avax: 43114,
	fantom: 250,
	zksync: 324,
	base: 8453,
	linea: 59144,
	scroll: 534352,
};

const router = '0x111111125421ca6dc452d289314280a0f8842a65';

const routers = {
	ethereum: router,
	bsc: router,
	polygon: router,
	optimism: router,
	arbitrum: router,
	gnosis: router,
	avax: router,
	fantom: router,
	zksync: '0x6fd4383cb451173d5f9304f041c7bcbf27d561ff',
	base: router,
	linea: router,
	scroll: router,
};

export const name = '1inch';
export const token = '1INCH';

export function approvalAddress(chain) {
	return routers[chain];
}

const nativeToken = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const apiEndpoint = 'https://api.1inch.dev/swap/v6.0/';

export async function getQuote(chain, from, to, amount, extra = {}) {
	const { userAddress, slippage, onPriceComplete, getSlippage } = extra;

	const tokenFrom = from === zeroAddress ? nativeToken : from;
	const tokenTo = to === zeroAddress ? nativeToken : to;
	const apiKey = process.env.INCH_API_KEY;
	if (!apiKey) {
		throw new Error('1inch: INCH_API_KEY is required (get from https://portal.1inch.dev)');
	}
	const headers = { 'Authorization': `Bearer ${apiKey}` };
	const cid = chainToId[chain];
	if (!cid) {
		throw new Error(`1inch: unsupported chain ${chain}`);
	}

	// Step 1: Get indicative quote (no slippage)
	const quoteResponse = await fetch(
		`${apiEndpoint}${cid}/quote?src=${tokenFrom}&dst=${tokenTo}&amount=${amount}&includeGas=true`,
		{ headers }
	);

	if (!quoteResponse.ok) {
		const body = await quoteResponse.text().catch(() => '');
		throw new Error(`1inch quote API error: ${quoteResponse.status} ${quoteResponse.statusText} ${body}`);
	}

	const quoteData = await quoteResponse.json();

	if (!quoteData.dstAmount) {
		const errorMsg = quoteData.message || quoteData.error || 'No quote returned';
		throw new Error(`1inch quote failed: ${errorMsg}`);
	}

	onPriceComplete?.();

	// Step 2: Build swap transaction (with slippage)
	let swapData = null;
	if (userAddress && userAddress !== zeroAddress) {
		// Calculate slippage from quote vs target (targetBps mode)
		const finalSlippage = getSlippage
			? getSlippage({ amountReturned: quoteData.dstAmount })
			: Number(slippage);

		const swapResponse = await fetch(
			`${apiEndpoint}${cid}/swap?src=${tokenFrom}&dst=${tokenTo}&amount=${amount}&from=${userAddress}&origin=${userAddress}&slippage=${finalSlippage}&disableEstimate=true`,
			{ headers }
		);

		if (!swapResponse.ok) {
			const body = await swapResponse.text().catch(() => '');
			throw new Error(`1inch swap API error: ${swapResponse.status} ${swapResponse.statusText} ${body}`);
		}

		swapData = await swapResponse.json();

		if (!swapData.tx) {
			const errorMsg = swapData.message || swapData.error || 'No swap data returned';
			throw new Error(`1inch swap failed: ${errorMsg}`);
		}

		// Verify approval address matches
		const tokenApprovalAddress = routers[chain];
		if (tokenApprovalAddress && swapData.tx.to.toLowerCase() !== tokenApprovalAddress.toLowerCase()) {
			throw new Error(`1inch: router address mismatch - expected ${tokenApprovalAddress}, got ${swapData.tx.to}`);
		}
	}

	return {
		amountReturned: swapData?.dstAmount ?? quoteData.dstAmount,
		estimatedGas: quoteData.gas || 0,
		tokenApprovalAddress: routers[chain],
		rawQuote: swapData,
	};
}

export async function swap({ signingWallet, tokens, fromAmount, from, rawQuote, eip5792, chain, gasFetchPromise }) {
	const txs = getTxs({
		fromAddress: signingWallet.address,
		routerAddress: rawQuote.tx.to,
		data: rawQuote.tx.data,
		...(from === zeroAddress ? { value: rawQuote.tx.value } : {}),
		fromTokenAddress: tokens.fromToken.address,
		fromAmount,
		eip5792,
		tokenApprovalAddress: routers[chain],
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

export const getTxData = ({ rawQuote }) => rawQuote?.tx?.data;
