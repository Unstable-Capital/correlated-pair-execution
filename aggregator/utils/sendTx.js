import { ethers } from 'ethers';
import { estimateGas, sendTransaction, sendCalls } from 'viem/actions';

export async function sendTx(calls, signingWallet) {
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error('No calls provided');
  }

  let lastHash = '';
	// console.log("calls: ", calls);
  for (const call of calls) {
    const { to, data, value } = call;
    if (typeof to !== 'string' || data == '0x') {
      throw new Error('Malformed transaction payload');
    }
    // Build transaction request
    const txRequest = {
      to,
      data,
      value: value != null ? (typeof value === 'bigint' ? value : BigInt(value)) : undefined,
    };

    // Estimate gas if not provided
    if (!call.gas) {
      const estimated = await signingWallet.estimateGas(txRequest);
      // add 40% buffer

			// console.log("estimated", estimated);
      call.gas = (estimated * 14n) / 10n;
    }
    txRequest.gasLimit = call.gas;

    // Send and wait for confirmation
    const txResponse = await signingWallet.sendTransaction(txRequest);
    const receipt = await txResponse.wait();
    lastHash = receipt.hash;
  }
  return lastHash;
}
