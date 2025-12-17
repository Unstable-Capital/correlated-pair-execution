import { Interface, getAddress } from 'ethers';
import { zeroAddress } from 'viem';

const erc20Interface = new Interface([
	'event Transfer(address indexed from, address indexed to, uint256 value)'
]);
const transferTopic = erc20Interface.getEvent('Transfer').topicHash;

function normalizeAddress(addr) {
	if (!addr) return null;
	try {
		return getAddress(addr);
	} catch {
		return null;
	}
}

// Extract settled amount by parsing and aggregating `Transfer` event logs from receipt, which is returned value from `tx.wait()`
export function extractSettledAmount(receipt, tokenAddress, recipient) {
	if (!receipt?.logs || !tokenAddress || tokenAddress === zeroAddress) {
		return null;
	}
	const normalizedToken = normalizeAddress(tokenAddress);
	const normalizedRecipient = normalizeAddress(recipient);
	if (!normalizedToken || !normalizedRecipient) {
		return null;
	}

	let total = 0n;
	let found = false;

  // Loop over all logs and filter to the correct token, recipient, and `Transfer` type
  // If multiple such events are parsed, aggregate the amounts, as one aggregator transaction can be executed on multiple protocols and result in multiple `Transfer` events
	for (const log of receipt.logs) {
		try {
			if (normalizeAddress(log.address) !== normalizedToken) continue;
			if (!Array.isArray(log.topics) || log.topics[0] !== transferTopic) continue;
			const [, , toTopic] = log.topics;
			if (!toTopic) continue;
			const topicAddress = normalizeAddress(`0x${toTopic.slice(26)}`);
			if (topicAddress !== normalizedRecipient) continue;
			const decoded = erc20Interface.decodeEventLog('Transfer', log.data, log.topics);
			// decoded.value is already BigInt in ethers v6
			const value = decoded.value != null
				? (typeof decoded.value === 'bigint' ? decoded.value : BigInt(decoded.value))
				: 0n;
			total += value;
			found = true;
		} catch (err) {
			// Ignore and continue searching
		}
	}
	return found ? total : null;
}
