import { estimateGas, sendTransaction, sendCalls } from 'viem/actions';
import { walletClient } from '../../config/walletConfig.js';

export async function sendTx(calls, chainId) {
	console.log("calls: ", calls);
	console.log("chainId: ", chainId);
	try {
		const swaptxObj = calls[calls.length - 1];

		if (swaptxObj.data === '0x' || typeof swaptxObj.to !== 'string') {
			throw new Error('Malformed tx'); // Should never happen
		}

		if (swaptxObj.gas === undefined) {
			// include chain override in estimateGas parameters
			const gasPrediction = await estimateGas(walletClient, {
				...swaptxObj,
				chain: { id: chainId }
			}).catch(() => null);

			if (gasPrediction) {
				swaptxObj.gas = (gasPrediction * 14n) / 10n; // Increase gas +40%
			}
		}

		// use sendTransaction for single tx ,so we can get the status of swap by calling waitForTransactionReceipt()
		// return type is `0x${string}`
		if (calls.length === 1) {
			// pass chain override here as well
			return await sendTransaction(walletClient, {
				...swaptxObj,
				chain: { id: chainId }
			});
		}

		// return type is {id: `0x${string}`}
		return await sendCalls(walletClient, {
			calls: calls.slice(0, -1).concat(swaptxObj),
			chain: { id: chainId },
			forceAtomic: true
		});
	} catch (error) {
		console.log(error.stack);
		throw new Error(error instanceof Error ? error.message : 'Unknown error');
	}
}
