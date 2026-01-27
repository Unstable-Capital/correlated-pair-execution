import { ethers } from 'ethers';
import { estimateGas, sendTransaction, sendCalls } from 'viem/actions';
import { getGasLimit } from '../../config/gas.js';

export async function sendTx(calls, signingWallet, options = {}) {
  const { onReceipt, estimateGas: shouldEstimateGas = false, gasFetchPromise = null } = options;
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error('No calls provided');
  }

  // Pre-fetch gas data if promise provided (avoids redundant RPC calls per transaction)
  let feeData = null;
  if (gasFetchPromise) {
    feeData = await gasFetchPromise;
  }

  let lastHash = '';
  let totalGasUsed = 0n;
	// console.log("calls: ", calls);
  for (const call of calls) {
    const { to, data, value } = call;
    if (typeof to !== 'string' || data == '0x') {
      throw new Error('Malformed transaction payload');
    }
    // Build transaction request with pre-fetched fee data
    const txRequest = {
      to,
      data,
      value: value != null ? (typeof value === 'bigint' ? value : BigInt(value)) : undefined,
    };

    // Add fee data to avoid ethers refetching it
    if (feeData) {
      if (feeData.maxFeePerGas) {
        txRequest.maxFeePerGas = feeData.maxFeePerGas;
        txRequest.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas;
      } else if (feeData.gasPrice) {
        txRequest.gasPrice = feeData.gasPrice;
      }
    }

    // Determine gas limit if not provided
    if (!call.gas) {
      const fixedLimit = getGasLimit('swap', shouldEstimateGas);
      if (fixedLimit) {
        call.gas = fixedLimit;
        // console.log(`[sendTx] Using fixed gas limit: ${fixedLimit}`);
      } else {
        const estimated = await signingWallet.estimateGas(txRequest);
        // add 40% buffer
        // console.log("estimated", estimated);
        call.gas = (estimated * 14n) / 10n;
      }
    }
    txRequest.gasLimit = call.gas;

    // Send and wait for confirmation
    const txResponse = await signingWallet.sendTransaction(txRequest);
    const receipt = await txResponse.wait();
    // console.log("txResponse: ", txResponse);
    // console.log("receipt: ", receipt);

    // Track gas used (receipt.gasUsed is already BigInt in ethers v6)
    if (receipt.gasUsed) {
      totalGasUsed += typeof receipt.gasUsed === 'bigint' ? receipt.gasUsed : BigInt(receipt.gasUsed);
    }

    if (typeof onReceipt === 'function') {
      try {
        await onReceipt(receipt);
      } catch (err) {
        // No need to throw as we just attempt to parse settled amount from receipt
        console.error('[sendTx] onReceipt callback failed:', err);
      }
    }

    lastHash = receipt.hash;
  }

  return { hash: lastHash, gasUsed: totalGasUsed };
}
