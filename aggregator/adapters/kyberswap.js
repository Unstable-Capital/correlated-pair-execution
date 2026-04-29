import { getTxs } from '../utils/getTxs.js';
import { sendTx } from '../utils/sendTx.js';
import { zeroAddress } from 'viem';
import { extractSettledAmount } from '../utils/extractSettledAmount.js';
import { chainId } from '../../config/chains.js';

// https://docs.kyberswap.com/kyberswap-solutions/kyberswap-aggregator/aggregator-api-specification/evm-swaps
export const chainToId = {
	ethereum: 'ethereum',
	mainnet: 'ethereum',
	bsc: 'bsc',
	polygon: 'polygon',
	optimism: 'optimism',
	arbitrum: 'arbitrum',
	avax: 'avalanche',
	fantom: 'fantom',
	zksync: 'zksync',
	polygonzkevm: 'polygon-zkevm',
	linea: 'linea',
	base: 'base',
	scroll: 'scroll',
	sonic: 'sonic',
	unichain: 'unichain'
	//mantle
	//blast

	// removed
	// cronos: 'cronos',
	// aurora: 'aurora',
	// bttc: 'bttc',
};

const universalRouter = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5"

const routers = {
	ethereum: universalRouter,
	mainnet: universalRouter,
	bsc: universalRouter,
	polygon: universalRouter,
	optimism: universalRouter,
	arbitrum: universalRouter,
	avax: universalRouter,
	fantom: universalRouter,
	zksync: '0x3F95eF3f2eAca871858dbE20A93c01daF6C2e923',
	polygonzkevm: universalRouter,
	linea: universalRouter,
	base: universalRouter,
	scroll: universalRouter,
	sonic: universalRouter,
	unichain: universalRouter
}

export const name = 'KyberSwap';
export const token = 'KNC';

export function approvalAddress() {
	return universalRouter;
}

const nativeToken = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const clientId = "levarbexec"

export async function getQuote(chain, from, to, amount, extra = {}) {
	const tokenFrom = from === zeroAddress ? nativeToken : from;
	const tokenTo = to === zeroAddress ? nativeToken : to;

	// Fetch route quote
	const quoteResponse = await fetch(
		`https://aggregator-api.kyberswap.com/${
			chainToId[chain]
		}/api/v1/routes?tokenIn=${tokenFrom}&tokenOut=${tokenTo}&amountIn=${amount}&gasInclude=true`,
		{
			headers: {
				'x-client-id': clientId
			},
			...(extra.dispatcher && { dispatcher: extra.dispatcher }),
		}
	);

	if (!quoteResponse.ok) {
		throw new Error(`KyberSwap route API error: ${quoteResponse.status} ${quoteResponse.statusText}`);
	}

	const quote = await quoteResponse.json();

	if (!quote.data?.routeSummary) {
		const errorMsg = quote.message || quote.error || 'No route found';
		throw new Error(`KyberSwap quote failed: ${errorMsg}`);
	}

	extra.onPriceComplete?.();

	// Build transaction if user address provided
	let tx = null;
	if (extra.userAddress !== zeroAddress) {
		// Allow caller to recalculate slippage based on quote (for targetBps mode)
		const finalSlippage = extra.getSlippage
			? extra.getSlippage({ amountReturned: quote.data.routeSummary.amountOut })
			: extra.slippage;

		const buildResponse = await fetch(
			`https://aggregator-api.kyberswap.com/${chainToId[chain]}/api/v1/route/build`,
			{
				headers: {
					'x-client-id': clientId
				},
				method: "POST",
				...(extra.dispatcher && { dispatcher: extra.dispatcher }),
				body: JSON.stringify({
					routeSummary: quote.data.routeSummary,
					sender: extra.userAddress,
					recipient: extra.userAddress,
					slippageTolerance: +finalSlippage * 100,
					source: clientId
				})
			}
		);

		if (!buildResponse.ok) {
			throw new Error(`KyberSwap build API error: ${buildResponse.status} ${buildResponse.statusText}`);
		}

		tx = await buildResponse.json();

		if (!tx.data) {
			const errorMsg = tx.message || tx.error || 'Failed to build transaction';
			throw new Error(`KyberSwap build failed: ${errorMsg}`);
		}
	}

	let gas = tx === null ? quote.data.routeSummary.gas : tx.data.gas;

	if(tx !== null){
		if(routers[chain].toLowerCase() !== tx.data.routerAddress.toLowerCase()){
			throw new Error("Approval address doesn't match hardcoded one")
		}
	}

	// If userAddress was provided (build was attempted), require valid tx data
	// Otherwise allow quote-only flow with routeSummary fallback
	const buildWasAttempted = extra.userAddress && extra.userAddress !== zeroAddress;
	if (buildWasAttempted && (tx === null || !tx.data)) {
		throw new Error('KyberSwap: Failed to build transaction - no tx data returned despite userAddress being provided.');
	}

	const isDC = !extra.userAddress || extra.userAddress === zeroAddress;
	return {
		amountReturned: tx?.data?.amountOut ?? quote.data.routeSummary.amountOut,
		estimatedGas: gas,
		tokenApprovalAddress: routers[chain],
		rawQuote: tx?.data ?? null,
		...(isDC && { routeData: quote.data.routeSummary }),
	};
}

export async function swap({ signingWallet, tokens, fromAmount, from, rawQuote, eip5792, chain, gasFetchPromise}) {
	const txs = getTxs({
		fromAddress: signingWallet.address,
		routerAddress: rawQuote.routerAddress,
		data: rawQuote.data,
		...(from === zeroAddress ? { value: rawQuote.amountIn } : {}),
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

export const getTxData = ({ rawQuote }) => rawQuote?.data;

export const getTx = ({ rawQuote }) => ({
	to: rawQuote.routerAddress,
	data: rawQuote.data
});
