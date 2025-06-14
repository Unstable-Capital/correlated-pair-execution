const fs = require("fs");
const path = require("path");
const os = require("os");
const EventEmitter = require("events");
const { JsonRpcProvider, Contract } = require("ethers");

const CLEAN_FILE = process.env.CLEAN_FILE || path.join(process.cwd(), "cleanHistory.ndjson");
const { rpcUrl, lidoAddress, lidoImplAbi } = require("../config/rpcConfig");

class Executor extends EventEmitter {
  /**
   * @param {Array<Object>} swaps             shared swap history array
   * @param {Array<Object>} historicalLido    shared Lido price history
   * @param {Function}      signalFn          (data, swap) => void
   */
  constructor(swaps, historicalLido, signalFn) {
    super();
    console.log(
      `[Executor] Initializing with ${swaps.length} swaps and ${historicalLido.length} Lido records`
    );

    // normalize swap timestamps
    swaps.forEach(s => s.timestamp = Number(s.timestamp));
    this.data = { swaps, lido: historicalLido };
    this.signalFn = signalFn;

    // prepare Lido contract & initial price
    this.lido = null;
    this.lidoPrice = 0;
    this.ready = this.initLido();

    // build initial clean data
    console.log("[Executor] Building initial clean data…");
    this.cleanData = this.buildCleanData(this.data.swaps);

    // reset clean log
    console.log(`[Executor] Resetting clean log at ${CLEAN_FILE}`);
    fs.writeFileSync(CLEAN_FILE, "", "utf8");
    this.cleanData.forEach(entry =>
      fs.appendFileSync(CLEAN_FILE, JSON.stringify(entry) + os.EOL, "utf8")
    );
    console.log("[Executor] Initial clean data written to disk");

    // on new swap: refresh Lido and update clean entries
    this.on("newSwap", async swap => {
      console.log(`[Executor] newSwap @ ${swap.timestamp}`);
      this.data.swaps.push(swap);
      await this.ready;
      await this.updateLidoData(swap.timestamp);
      console.log(`[Executor] Updated Lido data @ ${swap.timestamp}`);
      this.updateCleanForSwap(swap);
      console.log("[Executor] After updateCleanForSwap, cleanData length =", this.cleanData.length);
      this.signalFn(this.data, swap);
    });

    // schedule minute tick aligned
    const now = Date.now();
    const delay = 60000 - (now % 60000);
    console.log(`[Executor] Scheduling minuteTick in ${delay}ms`);
    setTimeout(() => {
      this.handleMinuteTick();
      setInterval(() => this.handleMinuteTick(), 60000);
    }, delay);
  }

  /** Initialize Lido contract */
  async initLido() {
    const provider = new JsonRpcProvider(rpcUrl);
    this.lido = new Contract(lidoAddress, lidoImplAbi, provider);
    const now = Math.floor(Date.now() / 1000);
    await this.updateLidoData(now);
  }

  /** Fetch and record Lido data */
  async updateLidoData(timestamp) {
    const [pooled, shares] = await Promise.all([
      this.lido.getTotalPooledEther(),
      this.lido.getTotalShares()
    ]);
    const totalPooledEther = Number(pooled.toString());
    const totalShares = Number(shares.toString());
    this.lidoPrice = totalShares ? totalPooledEther / totalShares : 0;
    this.data.lido.push({ timestamp, totalPooledEther, totalShares, lidoPrice: this.lidoPrice });
  }

  /** Build per-minute clean data with swap and Lido price */
  buildCleanData(swaps) {
    const buckets = {};
    swaps.forEach(s => {
      const m = Math.floor(s.timestamp / 60) * 60;
      (buckets[m] = buckets[m] || []).push(s);
    });
    const minutes = Object.keys(buckets).map(Number).sort((a,b) => a - b);

    const clean = [];
    let lastRec = null;
    minutes.forEach(m => {
      const rec = this.aggregateMinute(m, buckets[m]);
      clean.push(rec);
      lastRec = rec;
    });
    // extend to now, carrying last Lido price
    const nowMin = Math.floor(Date.now()/1000/60)*60;
    let prev = lastRec;
    let lastMin = minutes[minutes.length-1] || nowMin;
    for (let gap = lastMin + 60; gap <= nowMin; gap += 60) {
      const rec = { timestamp: gap, amount0:0, amount1:0, amountUSD:0, price: prev.price, lidoPrice: this.lidoPrice };
      clean.push(rec);
      prev = rec;
    }
    return clean;
  }

  aggregateMinute(minuteTs, swaps) {
    const sum0   = swaps.reduce((a,s)=>a+Math.abs(s.amount0),0);
    const sum1   = swaps.reduce((a,s)=>a+Math.abs(s.amount1),0);
    const sumUSD = swaps.reduce((a,s)=>a+Math.abs(s.amountUSD),0);
    const price  = sum1 ? sum0/sum1 : 0;
    return { timestamp: minuteTs, amount0: sum0, amount1: sum1, amountUSD: sumUSD, price, lidoPrice: this.lidoPrice };
  }

  /** Update clean entries for a new swap */
  updateCleanForSwap(swap) {
    const m = Math.floor(swap.timestamp/60)*60;
    [m-60, m].forEach(ts => {
      const bucket = this.data.swaps.filter(s=>Math.floor(s.timestamp/60)*60===ts);
      if (!bucket.length) return;
      const rec = this.aggregateMinute(ts,bucket);
      const idx = this.cleanData.findIndex(c=>c.timestamp===ts);
      if (idx>=0) this.cleanData[idx]=rec;
      else this.cleanData.push(rec);
      fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec)+os.EOL,"utf8");
    });
  }

  /** Handle minute-aligned ticks */
  async handleMinuteTick() {
    await this.ready;
    const now = Math.floor(Date.now()/1000);
    const nowMin = Math.floor(now/60)*60;
    // refresh Lido each minute
    await this.updateLidoData(now);
    console.log(`[Executor] MinuteTick Lido @${nowMin} price=${this.lidoPrice}`);
    // clean data tick (no new swaps): extend last swap price, but record cleanData entry
    const prevMin = nowMin - 60;
    [prevMin, nowMin].forEach(ts => {
      if (!this.cleanData.find(c=>c.timestamp===ts)) {
        const last = this.cleanData.slice(-1)[0];
        const rec = { timestamp: ts, amount0:0, amount1:0, amountUSD:0, price:last.price, lidoPrice: this.lidoPrice };
        this.cleanData.push(rec);
        fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec)+os.EOL,"utf8");
      }
    });
    this.signalFn(this.data);
  }
}

module.exports = { Executor };