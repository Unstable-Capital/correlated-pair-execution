// import * as cowswap from './adapters/cowswap';
//import * as firebird from './adapters/firebird';
import * as kyberswap from './adapters/kyberswap.js';
//import * as hashflow from './adapters/hashflow';
//import * as openocean from './adapters/openocean';
import * as paraswap from './adapters/paraswap.js';
// import * as lifi from './adapters/lifi';
// import * as rango from './adapters/rango';

// import * as unidex from "./adapters/unidex" - disabled, their api is broken
// import * as airswap from './adapters/airswap' cors
import * as odos from './adapters/odos.js';
// import * as matcha from './adapters/matcha.js'; // Requires ZERO_X_API_KEY - not yet tested
// import * as inch from './adapters/1inch.js'; // Requires INCH_API_KEY (KYC required) - not yet tested
// import * as yieldyak from './adapters/yieldyak';
// import * as llamazip from './adapters/llamazip';
// import * as krystal from './adapters/krystal'
// import * as matchaGasless from './adapters/0xGasless';
// import * as matchaV2 from './adapters/0xV2';

export const adapters = [
	paraswap,
	kyberswap,
	odos,
	// matcha, // Requires ZERO_X_API_KEY - not yet tested
	// inch, // Requires INCH_API_KEY (KYC required) - not yet tested
];

/**
 * Get all aggregator approval addresses for a given chain
 * @param {string} chain - Chain name (e.g., 'base', 'ethereum')
 * @returns {string[]} Array of unique approval addresses
 */
export function getAllApprovalAddresses(chain) {
	const addresses = new Set();
	for (const adapter of adapters) {
		if (adapter.approvalAddress) {
			const addr = adapter.approvalAddress(chain);
			if (addr) addresses.add(addr.toLowerCase());
		}
	}
	return [...addresses];
}

// export const inifiniteApprovalAllowed = [matcha.name, cowswap.name, matchaGasless.name];

// export const adaptersWithApiKeys = {
// 	[matcha.name]: true,
// 	[matchaGasless.name]: true,
// 	[matchaV2.name]: true,
// 	[inch.name]: true,
// 	//[hashflow.name]: true
// };
