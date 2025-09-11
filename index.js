import "dotenv/config";
import path from "path";
import fs from "fs";
import os from "os";
import { fetchHistorical } from "./services/fetchHistorical.js";
import { fetchHistoricalLido } from "./services/fetchHistoricalLido.js";
import { subscribeSwaps  } from "./services/subscribeSwap.js";
import { Executor       } from "./services/executor.js";
import { executeMeanRevertSignal } from "./services/meanRevertSignal.js";
import { rpcUrl, erc20Abi } from "./config/rpcConfig.js";
import { address } from "./config/addressConfig.js";
import { initializeAaveContracts } from "./leverage/aave.js";

// where we persist our history
const LIDO_FILE = process.env.LIDO_FILE || path.join(__dirname, "lidoHistory.ndjson");

// CLI argument parsing
function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    chain: 'mainnet',
    token1: null,
    token2: null,
    requireLido: false,
    poolAddress: null,
    timeWindowDays: 7,
    highPercentile: 95,
    lowPercentile: 5
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--chain':
        config.chain = args[++i];
        break;
      case '--token1':
        config.token1 = args[++i];
        break;
      case '--token2':
        config.token2 = args[++i];
        break;
      case '--require-lido':
        config.requireLido = true;
        break;
      case '--pool-address':
        config.poolAddress = args[++i];
        break;
      case '--time-window':
        config.timeWindowDays = parseInt(args[++i]);
        break;
      case '--high-percentile':
        config.highPercentile = parseInt(args[++i]);
        break;
      case '--low-percentile':
        config.lowPercentile = parseInt(args[++i]);
        break;
      case '--help':
        console.log(`
Usage: node index.js [options]

Options:
  --chain <chain>              Chain to use (default: mainnet)
  --token1 <address>           First token address (required)
  --token2 <address>           Second token address (required)
  --pool-address <address>     Uniswap pool address (required)
  --require-lido               Require Lido functionality (default: false)
  --time-window <days>         Time window for signal calculation (default: 7)
  --high-percentile <number>   High percentile threshold (default: 95)
  --low-percentile <number>    Low percentile threshold (default: 5)
  --help                       Show this help message

Examples:
  # WETH/WSTETH pair with Lido
  node index.js --chain base --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --token2 0x4200000000000000000000000000000000000006 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --require-lido

  # Generic pair without Lido
  node index.js --chain mainnet --token1 0xA0b86a33E6441b8c4C8D7d3C3Bc0C8c8c8c8c8c8 --token2 0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984 --pool-address 0x0987654321098765432109876543210987654321
        `);
        process.exit(0);
        break;
    }
  }

  // Validate required arguments
  if (!config.token1 || !config.token2 || !config.poolAddress) {
    console.error('Error: --token1, --token2, and --pool-address are required');
    process.exit(1);
  }

  return config;
}

async function main() {
  const config = parseArgs();
  
  console.log(`[Main] Starting with configuration:`, config);

  // Initialize token contracts for position checking
  const { JsonRpcProvider, Contract } = await import('ethers');
  const provider = new JsonRpcProvider(rpcUrl[config.chain]);

  const token1Contract = new Contract(config.token1, erc20Abi, provider);
  const token2Contract = new Contract(config.token2, erc20Abi, provider);
  
  // Get token metadata
  const [token1Decimals, token2Decimals, token1Symbol, token2Symbol] = await Promise.all([
    token1Contract.decimals(),
    token2Contract.decimals(),
    token1Contract.symbol(),
    token2Contract.symbol()
  ]);
  
  config.tokenContracts = {
    token1: token1Contract,
    token2: token2Contract,
    token1Decimals: Number(token1Decimals),
    token2Decimals: Number(token2Decimals),
    token1Symbol,
    token2Symbol
  };
  
  console.log(`[Main] Token contracts initialized: ${token1Symbol}(${config.tokenContracts.token1Decimals} decimals), ${token2Symbol}(${config.tokenContracts.token2Decimals} decimals)`);

  // Initialize Aave contracts (only for supported chains)
  if (address[config.chain]?.aave?.poolProxy) {
    try {
      console.log(`[Main] Initializing Aave contracts for ${config.chain}...`);
      
      const poolProxyAddress = address[config.chain].aave.poolProxy;
      const aaveContracts = await initializeAaveContracts(poolProxyAddress, provider);
      
      config.aaveContracts = aaveContracts;
      
      console.log(`[Main] Aave contracts initialized successfully`);
      console.log(`[Main] - Pool: ${aaveContracts.addresses.poolProxy}`);
      console.log(`[Main] - AddressesProvider: ${aaveContracts.addresses.addressesProvider}`);
      console.log(`[Main] - Oracle: ${aaveContracts.addresses.oracle}`);
      console.log(`[Main] - DataProvider: ${aaveContracts.addresses.dataProvider}`);
      
    } catch (error) {
      console.error(`[Main] Failed to initialize Aave contracts:`, error);
      console.log(`[Main] Continuing without Aave integration...`);
      config.aaveContracts = null;
    }
  } else {
    console.log(`[Main] Aave not configured for chain ${config.chain}, skipping Aave contract initialization`);
    config.aaveContracts = null;
  }

  // Initialize file names
  config.swapFilePath = `univ3${config.chain}_${config.tokenContracts.token1Symbol}_${config.tokenContracts.token2Symbol}.ndjson`;
  config.cleanFilePath = `${config.swapFilePath}_clean.ndjson`;
  config.ratioFilePath = `${config.swapFilePath}_ratio.txt`;

  // Historical swap data from TheGraph.
  // Disk: stored in swapFilePath
  // Memory: same data returned as historicalSwaps
  let historicalSwaps = await fetchHistorical(config.swapFilePath, config.poolAddress, config.timeWindowDays);
  console.log(`[Main] Loaded ${historicalSwaps.length} historical swaps.`);

  let historicalLido = null;
  
  if (config.requireLido) {
    // Historical Lido data
    // Disk: stored in LIDO_FILE
    // Memory: same data returned as rawLido
    let rawLido = await fetchHistoricalLido(LIDO_FILE, config.timeWindowDays);
    console.log(`[Main] Loaded ${rawLido.length} historical Lido records.`);
    
    // Normalize and compute price
    historicalLido = rawLido.map(rec => ({
      timestamp: Number(rec.blockTime),
      totalPooledEther: Number(rec.totalPooledEther),
      totalShares:       Number(rec.totalShares),
      lidoPrice:         rec.totalShares ? Number(rec.totalPooledEther) / Number(rec.totalShares) : 0
    }));
  } else {
    // Initialize empty Lido data for non-Lido mode
    historicalLido = [];
    console.log(`[Main] Running in non-Lido mode`);
  }

  // Clean historical swaps
  // Same logic needs to be implemented in updateSwapData
  historicalSwaps.forEach(s => {
    s.timestamp = Number(s.timestamp);
    // Calculate midPrice from sqrtPriceX96
    const sqrtPrice = Number(s.sqrtPriceX96);
    s.midPrice = 1 / (Math.pow(sqrtPrice / Math.pow(2, 96), 2));
  });
  
  // Start executor with both datasets
  const executor = new Executor(historicalSwaps, historicalLido, executeMeanRevertSignal, config);  

  subscribeSwaps(async swap => {
    executor.emit("newSwap", swap);
  }, config.poolAddress);
}

main().catch(console.error);
