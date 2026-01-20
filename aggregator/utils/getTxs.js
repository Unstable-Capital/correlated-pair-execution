import { encodeFunctionData } from 'viem';
import { erc20Abi } from '../../config/abis/index.js';

// fromAddress: `0x${string}`;
// routerAddress: `0x${string}`;
// data: `0x${string}`;
// value?: bigint;
// fromTokenAddress?: `0x${string}`;
// fromAmount?: bigint;
// eip5792?: any;
// tokenApprovalAddress?: `0x${string}`;
export function getTxs({
	fromAddress,
	routerAddress,
	data,
	value,
	fromTokenAddress,
	fromAmount,
	eip5792,
	tokenApprovalAddress
}) {
	const txObj = {
		from: fromAddress,
		to: routerAddress,
		data: data,
		...(value ? { value } : {})
	};

	// console.log(txObj);

	const txs = [];

	if (eip5792 && (eip5792.shouldRemoveApproval || !eip5792.isTokenApproved)) {
		if (!fromTokenAddress) throw new Error('fromTokenAddress is required');
		if (!tokenApprovalAddress) throw new Error('tokenApprovalAddress is required');
		if (!fromAmount) throw new Error('fromAmount is required');

		if (eip5792.shouldRemoveApproval) {
			txs.push({
				from: txObj.from,
				to: fromTokenAddress,
				data: encodeFunctionData({
					abi: erc20Abi,
					functionName: 'approve',
					args: [tokenApprovalAddress, 0n]
				})
			});
		}

		if (!eip5792.isTokenApproved) {
			txs.push({
				from: txObj.from,
				to: fromTokenAddress,
				data: encodeFunctionData({
					abi: erc20Abi,
					functionName: 'approve',
					args: [tokenApprovalAddress, 2n ** 256n - 1n] // Infinite approval (max uint256)
				})
			});
		}
	}

	txs.push(txObj);

	return txs;
}
