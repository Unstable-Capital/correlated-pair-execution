// Source: https://developers.paraswap.network/api/master

import { sendTx } from '../utils/sendTx.js';
// import { defillamaReferrerAddress } from '../constants';
import { zeroAddress } from 'viem';
import { getTxs } from '../utils/getTxs.js';
import { extractSettledAmount } from '../utils/extractSettledAmount.js';

// api docs have an outdated chain list, need to check https://app.paraswap.io/# to find supported networks
export const chainToId = {
	ethereum: 1,
	mainnet: 1,
	bsc: 56,
	polygon: 137,
	avax: 43114,
	arbitrum: 42161,
	fantom: 250,
	optimism: 10,
	polygonzkevm: 1101,
	base: 8453,
	gnosis: 100
};

const approvers = {
	ethereum: "0x6a000f20005980200259b80c5102003040001068",
	mainnet: "0x6a000f20005980200259b80c5102003040001068",
	bsc: "0x6a000f20005980200259b80c5102003040001068",
	polygon: "0x6a000f20005980200259b80c5102003040001068",
	avax: "0x6a000f20005980200259b80c5102003040001068",
	arbitrum: "0x6a000f20005980200259b80c5102003040001068",
	fantom: "0x6a000f20005980200259b80c5102003040001068",
	optimism: "0x6a000f20005980200259b80c5102003040001068",
	polygonzkevm: "0x6a000f20005980200259b80c5102003040001068",
	base: "0x6a000f20005980200259b80c5102003040001068",
	gnosis: "0x6a000f20005980200259b80c5102003040001068"
}

export const name = 'ParaSwap';
export const token = 'PSP';
export const partner = 'llamaswap';
export const isOutputAvailable = true;

export function approvalAddress() {
	return '0x216b4b4ba9f3e719726886d34a177484278bfcae';
}
const nativeToken = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';


export async function getQuote(chain, from, to, amount, extra = {}) {
	const { fromToken, toToken, userAddress, slippage, amountOut, onPriceComplete, getSlippage, dispatcher } = extra;

	// ethereum = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE
	// amount should include decimals

	const tokenFrom = from === zeroAddress ? nativeToken : from;
	const tokenTo = to === zeroAddress ? nativeToken : to;
	const side = amountOut && amountOut !== '0' ? 'BUY' : 'SELL';
	const finalAmount = side === 'BUY' ? amountOut : amount;
	// Default to 18 decimals if not provided (most common for ERC20 tokens)
	const srcDecimals = fromToken?.decimals ?? 18;
	const destDecimals = toToken?.decimals ?? 18;
	const data = await fetch(
		`https://apiv5.paraswap.io/prices/?srcToken=${tokenFrom}&destToken=${tokenTo}&amount=${finalAmount}&srcDecimals=${srcDecimals}&destDecimals=${destDecimals}&partner=${partner}&side=${side}&network=${chainToId[chain]}&excludeDEXS=ParaSwapPool,ParaSwapLimitOrders&version=6.2`,
		{ ...(dispatcher && { dispatcher }) }
	).then((r) => r.json());

	onPriceComplete?.();

	// Allow caller to recalculate slippage based on quote (for targetBps mode)
	const finalSlippage = getSlippage
		? getSlippage({ amountReturned: data.priceRoute.destAmount })
		: slippage;

	const dataSwap =
		userAddress !== zeroAddress
			? await fetch(`https://apiv5.paraswap.io/transactions/${chainToId[chain]}?ignoreChecks=true`, {
					method: 'POST',
					...(dispatcher && { dispatcher }),
					body: JSON.stringify({
						srcToken: data.priceRoute.srcToken,
						srcDecimals: data.priceRoute.srcDecimals,
						destToken: data.priceRoute.destToken,
						destDecimals: data.priceRoute.destDecimals,
						slippage: finalSlippage * 100,
						userAddress: userAddress,
						partner: partner,
						// partnerAddress: defillamaReferrerAddress,
						takeSurplus: true,
						priceRoute: data.priceRoute,
						isCapSurplus: true,
						...(side === 'BUY' ? { destAmount: data.priceRoute.destAmount } : { srcAmount: data.priceRoute.srcAmount })
					}),
					headers: {
						'Content-Type': 'application/json'
					}
				}).then((r) => r.json())
			: null;

	if (dataSwap?.error) {
		throw new Error(dataSwap.error)
	}

	let gas = data.priceRoute.gasCost;

	if(data.priceRoute.tokenTransferProxy.toLowerCase() !== approvers[chain].toLowerCase()){
		throw new Error("Approval address doesn't match")
	}
	const tokenApprovalAddress = data.priceRoute.tokenTransferProxy;
	const isDC = !extra.userAddress || extra.userAddress === zeroAddress;
	let routeData = null;
	if (isDC) {
		const { hmac, ...priceRoute } = data.priceRoute;
		routeData = priceRoute;
	}
	return {
		amountReturned: data.priceRoute.destAmount,
		amountIn: data.priceRoute.srcAmount || 0,
		estimatedGas: gas,
		tokenApprovalAddress,
		rawQuote: { ...dataSwap, gasLimit: gas , tokenApprovalAddress},
		logo: 'https://assets.coingecko.com/coins/images/20403/small/ep7GqM19_400x400.jpg?1636979120',
		...(isDC && { routeData }),
	};
}

export async function swap({ signingWallet, tokens, fromAmount, from, rawQuote, eip5792, chain, gasFetchPromise }) {
	const txs = getTxs({
		fromAddress: rawQuote.from,
		routerAddress: rawQuote.to,
		data: rawQuote.data,
		value: rawQuote.value,
		fromTokenAddress: tokens.fromToken.address,
		fromAmount,
		eip5792,
		tokenApprovalAddress: rawQuote.tokenApprovalAddress,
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
	from: rawQuote.from,
	to: rawQuote.to,
	data: rawQuote.data,
	value: rawQuote.value
});