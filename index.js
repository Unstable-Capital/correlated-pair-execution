import "dotenv/config";
import path from "path";
import fs from "fs";
import os from "os";
import { fetchHistorical } from "./services/fetchHistorical.js";
import { fetchHistoricalLido } from "./services/fetchHistoricalLido.js";
import { subscribeSwaps  } from "./services/subscribeSwap.js";
import { Executor       } from "./services/executor.js";

// where we persist our history
const SWAP_FILE = process.env.SWAP_FILE || path.join(__dirname, "history.ndjson");
const LIDO_FILE = process.env.LIDO_FILE || path.join(__dirname, "lidoHistory.ndjson");

// custom signal function (TODO replace with real logic)
function computeSignal(data, latestSwap) {
  console.log(
    latestSwap
      ? `Signal after new swap @ ${latestSwap.timestamp}`
      : `Signal on minute tick`
  );
  return Math.random() * 2 - 1;
}

async function main() {
  // Historical swap data from TheGraph.
  // Disk: stored in SWAP_FILE
  // Memory: same data returned as historicalSwaps
  let historicalSwaps = await fetchHistorical(SWAP_FILE);
  console.log(`[Main] Loaded ${historicalSwaps.length} historical swaps.`);

  // Historical Lido data
  // Disk: stored in LIDO_FILE
  // Memory: same data returned as rawLido
  let rawLido = await fetchHistoricalLido(LIDO_FILE);
  console.log(`[Main] Loaded ${rawLido.length} historical Lido records.`);

  // Clean historical swaps
  historicalSwaps.forEach(s => (s.timestamp = Number(s.timestamp)));
  
  // Normalize and compute price
  const historicalLido = rawLido.map(rec => ({
    timestamp: Number(rec.blockTime),
    totalPooledEther: Number(rec.totalPooledEther),
    totalShares:       Number(rec.totalShares),
    lidoPrice:         rec.totalShares ? Number(rec.totalPooledEther) / Number(rec.totalShares) : 0
  }));

  // Start executor with both datasets
  const executor = new Executor(historicalSwaps, historicalLido, computeSignal);

  // compute window size in seconds
  

  subscribeSwaps(async swap => {
    executor.emit("newSwap", swap);
  });
}

main().catch(console.error);
