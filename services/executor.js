import fs from 'fs';
import path from 'path';
import os from 'os';
import EventEmitter from 'events';
import { JsonRpcProvider, Contract } from "ethers";
import { rpcUrl, lidoAddress, lidoImplAbi } from '../config/rpcConfig.js';

const CLEAN_FILE = process.env.CLEAN_FILE || path.join(process.cwd(), "cleanHistory.ndjson");
const LIDO_FILE = process.env.LIDO_FILE || path.join(process.cwd(), "lidoHistory.ndjson");

export class Executor extends EventEmitter {
  /**
   * @param {Array<Object>} swaps             shared swap history array
   * @param {Array<Object>} lido    shared Lido price history
   * @param {Function}      signalFn          (data, swap) => void
   */
  constructor(swaps, lido, signalFn) {
    super();
    console.log(
      `[Executor] Initializing with ${swaps.length} swaps and ${lido.length} Lido records`
    );

    this.data = { swaps, lido };
    this.signalFn = signalFn;

    this.lido = null;
    this.lidoPrice = 0;
    this.lastTotalPooledEther = 0;
    this.lastTotalShares = 0;
    this.ready = this.initLido();

    console.log("[Executor] Building initial clean data…");
    this.cleanData = this.buildCleanData(this.data.swaps, this.data.lido);

    console.log(`[Executor] Resetting clean log at ${CLEAN_FILE}`);
    fs.writeFileSync(CLEAN_FILE, "", "utf8");
    this.cleanData.forEach(entry =>
      fs.appendFileSync(CLEAN_FILE, JSON.stringify(entry) + os.EOL, "utf8")
    );
    console.log("[Executor] Initial clean data written to disk");

    this.on("newSwap", async swap => {
      console.log(`[Executor] newSwap @ ${swap.timestamp}`);
      this.data.swaps.push(swap);
      await this.ready;
      await this.updateLidoData(swap.timestamp);
      console.log(`[Executor] Updated Lido data @ ${swap.timestamp}`);
      this.updateCleanForSwap(swap);
      console.log(
        "[Executor] After updateCleanForSwap, cleanData length =",
        this.cleanData.length
      );
      this.signalFn(this.data, swap);
    });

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
    this.lastTotalPooledEther = totalPooledEther;
    this.lastTotalShares = totalShares;
    this.data.lido.push({ timestamp, totalPooledEther, totalShares, lidoPrice: this.lidoPrice });
    console.log(`[Executor] Updated Lido data at ${timestamp}: ` +
      `totalPooledEther=${totalPooledEther}, totalShares=${totalShares}, lidoPrice=${this.lidoPrice}`);
    // Write to file
    fs.appendFileSync(
      LIDO_FILE,
      JSON.stringify({ timestamp, totalPooledEther, totalShares, lidoPrice: this.lidoPrice }) + os.EOL,
      "utf8"
    );
  }

  /**
   * Build per-minute clean data merging swaps and historical Lido
   */
  buildCleanData(swaps, lido) {
    const swapBuckets = {};
    swaps.forEach(s => {
      const m = Math.floor(s.timestamp / 60) * 60;
      (swapBuckets[m] = swapBuckets[m] || []).push(s); // push the swap data to the bucket; if no bucket exists, initialize with empty array
    });
    const lidoBuckets = {};
    lido.forEach(r => {
      const m = Math.floor(r.timestamp / 60) * 60;
      (lidoBuckets[m] = lidoBuckets[m] || []).push(r);
    });

    const swapKeys = Object.keys(swapBuckets).map(Number);
    const lidoKeys = Object.keys(lidoBuckets).map(Number);
    if (swapKeys.length === 0 && lidoKeys.length === 0) return [];
    const startMin = Math.min(...swapKeys, ...lidoKeys);
    const nowMin = Math.floor(Date.now() / 1000 / 60) * 60;

    // generate all minutes, regardless of whether there's swap or Lido data or not
    const allMinutes = [];
    for (let t = startMin; t <= nowMin; t += 60) {
      allMinutes.push(t);
    }

    const clean = [];
    let lastRec = null;
    allMinutes.forEach(minTs => {
      // for swap, if the minute has data, aggregate amount0, amount1, amountUSD, and calculate price as sum of absolute values of one amount0 divided by that of amount1
      // if the minute has no data, use the last known record's price but fill other variables with 0 (because there's no volume)
      // if there's no last known record, everything include price is set to 0
      const swapRec = swapBuckets[minTs]
        ? this.aggregateMinute(minTs, swapBuckets[minTs])
        : { timestamp: minTs, amount0: 0, amount1: 0, amountUSD: 0, price: lastRec ? lastRec.price : 0 };

      // for Lido, if the minute has data, take totalPooledEther and totalShares as average value of all such occurrences in the minute
      // lido price = average total shares / average total pooled ether
      // if the minute has no data, use the last known record's values (for price, average total shares, and average total pooled ether), or 0 if there's no last known record
      const lidoRec = lidoBuckets[minTs]
        ? this.aggregateLidoMinute(minTs, lidoBuckets[minTs])
        : {
            totalPooledEther: lastRec ? lastRec.totalPooledEther : 0,
            totalShares: lastRec ? lastRec.totalShares : 0,
            lidoPrice: lastRec ? lastRec.lidoPrice : 0
          };
      const rec = { ...swapRec, ...lidoRec };
      clean.push(rec);
      lastRec = rec;
    });

    console.log(`[Executor] Clean data built with ${clean.length} records from ${swaps.length} raw swaps and ${lido.length} raw Lido records`);
    return clean;
  }

  /** Aggregate Lido records within a minute: average values */
  aggregateLidoMinute(minuteTs, records) {
    const sumPooled = records.reduce((a, r) => a + r.totalPooledEther, 0);
    const sumShares = records.reduce((a, r) => a + r.totalShares, 0);
    const count = records.length;
    const avgPooled = sumPooled / count;
    const avgShares = sumShares / count;
    const lidoPrice = avgShares ? avgPooled / avgShares : 0;
    return { timestamp: minuteTs, totalPooledEther: avgPooled, totalShares: avgShares, lidoPrice };
  }

  /** aggregate raw swaps */
  aggregateMinute(minuteTs, swaps) {
    // sum up all amounts and USD values in this minute, taking absolute value of all variables (ignore direction of trade, which can create negative values)
    const sum0 = swaps.reduce((a, s) => a + Math.abs(s.amount0), 0);
    const sum1 = swaps.reduce((a, s) => a + Math.abs(s.amount1), 0);
    const sumUSD = swaps.reduce((a, s) => a + Math.abs(s.amountUSD), 0);
    const price = sum1 ? sum0 / sum1 : 0;
    return { timestamp: minuteTs, amount0: sum0, amount1: sum1, amountUSD: sumUSD, price, lidoPrice: this.lidoPrice };
  }

  /** Update clean entries for a new swap (unchanged) */
  updateCleanForSwap(swap) {
    const m = Math.floor(swap.timestamp / 60) * 60;
    [m - 60, m].forEach(ts => {
      const bucket = this.data.swaps.filter(
        s => Math.floor(s.timestamp / 60) * 60 === ts
      );
      if (!bucket.length) return;
      const rec = this.aggregateMinute(ts, bucket);
      const idx = this.cleanData.findIndex(c => c.timestamp === ts);
      if (idx >= 0) this.cleanData[idx] = rec;
      else this.cleanData.push(rec);
      fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec) + os.EOL, "utf8");
    });
  }

  /** Handle minute-aligned ticks (unchanged) */
  async handleMinuteTick() {
    await this.ready;
    const now = Math.floor(Date.now() / 1000);
    const nowMin = Math.floor(now / 60) * 60;
    await this.updateLidoData(now);
    console.log(`[Executor] MinuteTick Lido @${nowMin} price=${this.lidoPrice}`);
    const prevMin = nowMin - 60;
    [prevMin, nowMin].forEach(ts => {
      if (!this.cleanData.find(c => c.timestamp === ts)) {
        const last = this.cleanData.slice(-1)[0];
        const rec = {
          timestamp: ts,
          amount0: 0,
          amount1: 0,
          amountUSD: 0,
          price: last.price,
          totalPooledEther: last.totalPooledEther,
          totalShares: last.totalShares,
          lidoPrice: ts === nowMin ? this.lidoPrice : last.lidoPrice
        };
        this.cleanData.push(rec);
        fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec) + os.EOL, "utf8");
      }
    });
    this.signalFn(this.data);
  }
}
