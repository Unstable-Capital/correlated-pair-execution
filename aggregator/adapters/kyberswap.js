import { getTxs } from '../utils/getTxs.js';
import { sendTx } from '../utils/sendTx.js';
import { zeroAddress } from 'viem';
import { extractSettledAmount } from '../utils/extractSettledAmount.js';
import { chainId } from '../../config/chainIdConfig.js';

// https://docs.kyberswap.com/kyberswap-solutions/kyberswap-aggregator/aggregator-api-specification/evm-swaps
export const chainToId = {
	ethereum: 'ethereum',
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
const clientId = "llamaswap"

export async function getQuote(chain, from, to, amount, extra = {}) {
	const tokenFrom = from === zeroAddress ? nativeToken : from;
	const tokenTo = to === zeroAddress ? nativeToken : to;

	// console.log("tokenFrom:", tokenFrom);
	// console.log("tokenTo:", tokenTo);
	// console.log("amount:", amount);
	// console.log("chain:", chain);
	// console.log("clientId:", clientId);
	// console.log("chainToId[chain]:", chainToId[chain]);

	const quote = await fetch(
		`https://aggregator-api.kyberswap.com/${
			chainToId[chain]
		}/api/v1/routes?tokenIn=${tokenFrom}&tokenOut=${tokenTo}&amountIn=${amount}&gasInclude=true`,
		{
			headers: {
				'x-client-id': clientId
			}
		}
	).then((r) => r.json());

	// console.log("log quote:", quote);

	const tx = extra.userAddress === zeroAddress ? null : await fetch(
		`https://aggregator-api.kyberswap.com/${chainToId[chain]}/api/v1/route/build`,
		{
			headers: {
				'x-client-id': clientId
			},
			method: "POST",
			body: JSON.stringify({
				routeSummary: quote.data.routeSummary, 
				sender: extra.userAddress,
				recipient: extra.userAddress,
				slippageTolerance: +extra.slippage * 100,
				source: clientId
			})
		}
	).then((r) => r.json());

	// console.log(tx);

	let gas = tx === null? quote.data.routeSummary.gas : tx.data.gas;

	if(tx !== null){
		if(routers[chain].toLowerCase() !== tx.data.routerAddress.toLowerCase()){
			throw new Error("Approval address doesn't match hardcoded one")
		}
	}

	return {
		amountReturned: tx === null? quote.data.routeSummary.amountOut: tx.data.amountOut,
		estimatedGas: gas,
		tokenApprovalAddress: routers[chain],
		rawQuote: tx === null? {} : tx.data,
	};
}

export async function swap({ signingWallet, tokens, fromAmount, from, rawQuote, eip5792, chain}) {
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
	const txHash = await sendTx(txs, signingWallet, {
		onReceipt: (receipt) => {
			const value = extractSettledAmount(receipt, tokens?.toToken?.address, signingWallet.address);
			if (value != null) {
				settledAmount = value;
			}
		}
	});

	return {
		txHash,
		settledAmount: settledAmount != null ? settledAmount.toString() : null
	};
}

export const getTxData = ({ rawQuote }) => rawQuote?.data;

export const getTx = ({ rawQuote }) => ({
	to: rawQuote.routerAddress,
	data: rawQuote.data
});
