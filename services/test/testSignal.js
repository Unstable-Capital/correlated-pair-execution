import { checkPosition } from '../meanRevertSignal.js';
import { PK } from '../../config/walletConfig.js';

async function main() {
  const chain = 'base';
  const wstethBaseAddress = '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452';
  const wethBaseAddress = '0x4200000000000000000000000000000000000006';
  const userAddress = PK;
  const result = await checkPosition(chain, wstethBaseAddress, wethBaseAddress, userAddress);
  console.log(result);
}

main();
