require("dotenv").config();
const path = require("path");
const fs   = require("fs");
const os   = require("os");
const { fetchHistorical } = require("./services/fetchHistorical");
const { subscribeSwaps  } = require("./services/subscribeSwap");
const { Executor       } = require("./services/executor");
const { fetchParams    } = require("./config/historicalConfig");

// where we persist our history
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "history.ndjson");

// your custom signal function (replace with your real logic)
function computeSignal(historicalData, latestSwap) {
  // e.g. compute some moving -average or z-score
  console.log(
    latestSwap
      ? `Signal after new swap @ ${latestSwap.timestamp}`
      : `Signal on minute tick`
  );
  // return a number, compare to threshold, etc.
  return Math.random() * 2 - 1;
}

async function main() {
  // use `let` since we’ll re-assign after truncating in memory:
  let historicalData = await fetchHistorical(DATA_FILE);
  console.log(`Loaded ${historicalData.length} historical swaps.`);

  // Start executor
  const executor = new Executor(historicalData, (data, swap) => {
    const sig = computeSignal(data, swap);
    // placeholder: if (sig > X) place a trade…
  });

  // compute window size in seconds
  const windowSecs = fetchParams.timeWindowDays * 24 * 3600;

  subscribeSwaps(async swap => {
    historicalData.push(swap);
  
    // drop anything older than cutoff, *in place*
    const cutoff = Math.floor(Date.now()/1000) - windowSecs;
    // find first index that is in‐range
    const firstInRange = historicalData.findIndex(s => s.timestamp >= cutoff);
    if (firstInRange > 0) {
      // remove everything before that
      // here, the historicalData that's an input to executor constructor also gets updated, because we are modifying it in place
      historicalData.splice(0, firstInRange);
    }
  
    // append to disk...
    fs.appendFileSync(DATA_FILE, JSON.stringify(swap) + os.EOL);
    executor.emit("newSwap", swap);
  });
}

main().catch(console.error);
