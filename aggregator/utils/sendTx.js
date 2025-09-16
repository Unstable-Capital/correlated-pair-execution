import { ethers } from 'ethers';
import { SK, RPC } from '../../config/walletConfig.js';
import { estimateGas, sendTransaction, sendCalls } from 'viem/actions';
import { walletClient } from '../../config/walletConfig.js';

export async function sendTx(calls, chainId) {
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error('No calls provided');
  }
  // Set up provider and signer
  const provider = new ethers.JsonRpcProvider(RPC, chainId);
  const signer = new ethers.Wallet(SK, provider);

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
      value: value != null ? ethers.BigNumber.from(value) : undefined,
    };

    // Estimate gas if not provided
    if (!call.gas) {
      const estimated = await signer.estimateGas(txRequest);
      // add 40% buffer

			// console.log("estimated", estimated);
      call.gas = (estimated * 14n) / 10n;
    }
    txRequest.gasLimit = call.gas;

    // Send and wait for confirmation
    const txResponse = await signer.sendTransaction(txRequest);
    const receipt = await txResponse.wait();
    lastHash = receipt.transactionHash;
  }
  return lastHash;
}
