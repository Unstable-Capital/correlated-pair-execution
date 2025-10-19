import fs from 'fs';
import path from 'path';
import os from 'os';
import EventEmitter from 'events';
import { JsonRpcProvider, Contract } from 'ethers';
import { rpcUrl, lidoAddress, lidoImplAbi } from '../config/rpcConfig.js';
import { fetchParams    } from "../config/historicalConfig.js";
import { scheduleRpc } from '../services/rateLimiter.js';
import { scheduleUpdateCleanRunSignal } from '../services/serialQueue.js';

const LIDO_FILE = process.env.LIDO_FILE || path.join(process.cwd(), 'lidoHistory.ndjson');

export class Executor extends EventEmitter {
  /**
   * @param {Array<Object>} swaps             shared swap history array
   * @param {Array<Object>} lido              shared Lido price history (can be empty array)
   * @param {Function}      signalFn          (data, swap) => void
   * @param {Object}        config            configuration object with requireLido flag
   */
  constructor(swaps, lido, signalFn, config) {
    super();
    this.config = config;
    this.requireLido = config.requireLido;
    
    console.log(
      `[Executor] Initializing with ${swaps.length} swaps and ${lido.length} Lido records. Lido required: ${this.requireLido}`
    );

    this.data = { swaps, lido };
    this.signalFn = signalFn;

    this.newLido = null; // will hold the latest fetched Lido snapshot
    this.lido = null; // lido contract
    
    if (this.requireLido) {
      this.ready = this.initLido(); // error will be caught in main
    } else {
      // No need to wait for anything in non-Lido mode
      this.ready = null;
    }

    // initial merge of minute-by-minute data
    this.cleanData = this.buildCleanData(this.data.swaps, this.data.lido);

    // update raw data --> update clean data --> produce signal
    this.on('newSwap', async swap => {
      try {
        // `updateSwapData` should be serialized for `this.data.swap` update in call order,
        // because `this.data.swap` updates are synchrous and therefore atomic before the file write.
        await this.updateSwapData(swap);

        // Clean and execute signal via serialized, debounced queue
        scheduleUpdateCleanRunSignal(swap.timestamp, () => this.updateCleanRunSignal());
      } catch (error) {
        console.error('[Executor] newSwap failed @${swap.timestamp}:', error);
        // Non breaking: continue
      }
    });

    const now = Date.now();
    const delay = 60000 - (now % 60000);
    console.log(`[Executor] Scheduling minuteTick in ${delay}ms`);
    // trigger every minute after a delay to produce whole minute
    setTimeout(() => {
      this.handleMinuteTick();
      setInterval(() => this.handleMinuteTick(), 60000);
    }, delay);
  }

  /** Initialize Lido contract and fetch initial snapshot */
  async initLido() {
    if (!this.requireLido) return;
    
    try {
      // Lido provider is only on mainnet and doesn't require signing
      const provider = new JsonRpcProvider(rpcUrl['mainnet']);
      this.lido = new Contract(lidoAddress, lidoImplAbi, provider);
      const now = Math.floor(Date.now() / 1000); // round milliseconds to whole seconds
      await this.updateLidoData(now);
    } catch (err) {
      console.error('[Executor] initLido encountered an error');
      throw err;
    }
  }

  /** Append new swap to memory and file */
  async updateSwapData(swap) {
    // Clean historical swaps
    swap.timestamp = Number(swap.timestamp);
    const sqrtPrice = Number(swap.sqrtPriceX96); // Calculate midPrice from sqrtPriceX96
    swap.midPrice = 1 / (Math.pow(sqrtPrice / Math.pow(2, 96), 2));

    this.data.swaps.push(swap);

    // drop older than cutoff to keep the memory always 7 days of data
    this.removeOlderThanCutoff(this.data.swaps);

    // append the new swap to the file (file is not truncated to 7 days of data but keeps growing)
    await fs.promises.appendFile(this.config.swapFilePath, JSON.stringify(swap) + os.EOL, { encoding: 'utf8' });

    console.log(`[Executor] Updated swap data on newSwap @${swap.timestamp}, n=${this.data.swaps.length}`);
    
    // Debug only: log the last 6 swap records, one in each line
    // this.data.swaps.slice(-6).forEach(s => console.log(`[Executor] Last 6 swap records:`, s));
  }

  /** Fetch Lido on-chain, store snapshot in memory and file */
  async updateLidoDataOnTimestamp(timestamp) {
    if (!this.requireLido) return;
    
    try {
      const [pooled, shares] = await Promise.all([
        scheduleRpc(() => this.lido.getTotalPooledEther()),
        scheduleRpc(() => this.lido.getTotalShares())
      ]);
      const totalPooledEther = Number(pooled.toString());
      const totalShares = Number(shares.toString());
      const lidoPrice = totalShares ? totalPooledEther / totalShares : 0;

      this.newLido = { timestamp, totalPooledEther, totalShares, lidoPrice };
      this.data.lido.push(this.newLido);

      // drop older than cutoff to keep the memory always 7 days of data
      this.removeOlderThanCutoff(this.data.lido);

      await fs.promises.appendFile(
        LIDO_FILE,
        JSON.stringify(this.newLido) + os.EOL,
        { encoding: 'utf8' }
      );

      console.log(`[Executor] Updated Lido data periodically @${timestamp}, n=${this.data.lido.length}`);

      // Debug only: log the last 6 Lido records, one in each line
      // this.data.lido.slice(-6).forEach(l => console.log(`[Executor] Last 6 Lido records:`, l));
    } catch (err) {
      console.error('[Executor] updateLidoDataOnTimestamp failed');
      throw err;
    }
  }

  /** Build per-minute merged clean data from swaps and Lido history */
  buildCleanData(swaps, lido) {
    const swapBuckets = {};
    swaps.forEach(s => {
      const m = Math.floor(s.timestamp / 60) * 60;
      (swapBuckets[m] = swapBuckets[m] || []).push(s); // push the swap data to the bucket; if no bucket exists, initialize with empty array
    });
    
    const lidoBuckets = {};
    if (this.requireLido) {
      lido.forEach(r => {
        const m = Math.floor(r.timestamp / 60) * 60;
        (lidoBuckets[m] = lidoBuckets[m] || []).push(r);
      });
    }

    const swapKeys = Object.keys(swapBuckets).map(Number);
    const lidoKeys = this.requireLido ? Object.keys(lidoBuckets).map(Number) : [];
    if (!swapKeys.length && !lidoKeys.length) return [];
    const startMin = Math.min(...swapKeys, ...lidoKeys);
    const nowMin = Math.floor(Date.now() / 1000 / 60) * 60;

    // generate all minutes, regardless of whether there's swap or Lido data or not
    const allMinutes = [];
    for (let t = startMin; t <= nowMin; t += 60) allMinutes.push(t);

    const clean = [];
    let lastSwapRec = null;
    let lastLidoRec = null;
    
    allMinutes.forEach(minTs => {
      // for swap, if the minute has data, aggregate amount0, amount1, amountUSD, and calculate price as sum of absolute values of one amount0 divided by that of amount1
      // if the minute has no data, use the last known record's price but fill other variables with 0 (because there's no volume)
      // if there's no last known record, everything include price is set to 0
      const swapRec = swapBuckets[minTs]
        ? this.aggregateMinute(minTs, swapBuckets[minTs])
        : { timestamp: minTs, amount0: 0, amount1: 0, amountUSD: 0, lastMidPrice: lastSwapRec?.lastMidPrice || 0, price: lastSwapRec?.price || 0 };

      // for Lido, if the minute has data, take totalPooledEther and totalShares as average value of all such occurrences in the minute
      // lido price = average total shares / average total pooled ether
      // if the minute has no data, use the last known record's values (for price, average total shares, and average total pooled ether), or 0 if there's no last known record
      let lidoRec;
      if (this.requireLido) {
        lidoRec = lidoBuckets[minTs]
          ? this.aggregateLidoMinute(minTs, lidoBuckets[minTs])
          : { timestamp: minTs, totalPooledEther: lastLidoRec?.totalPooledEther || 0, totalShares: lastLidoRec?.totalShares || 0, lidoPrice: lastLidoRec?.lidoPrice || 0 };
      } else {
        // In non-Lido mode, don't include Lido fields at all
        lidoRec = {};
      }
      
      const rec = { ...swapRec, ...lidoRec };
      clean.push(rec);
      lastSwapRec = rec;
      if (this.requireLido) lastLidoRec = rec;
    });

    console.log(
      `[Executor] Clean data built in memory: ${clean.length} entries from ` +
      `${swaps.length} swaps & ${this.requireLido ? lido.length : 0} Lido records`
    );

    fs.writeFileSync(this.config.cleanFilePath, '', 'utf8');
    clean.forEach(entry =>
      fs.appendFileSync(this.config.cleanFilePath, JSON.stringify(entry) + os.EOL, 'utf8')
    );
    console.log(`[Executor] Wrote clean data to ${this.config.cleanFilePath}.`);
    
    return clean;
  }

  removeOlderThanCutoff(data) {
    const windowSecs = this.config.timeWindowDays * 24 * 3600;
    const cutoff = Math.floor(Date.now() / 1000) - windowSecs;
    const firstInRange = data.findIndex(s => s.timestamp >= cutoff);
    if (firstInRange > 0) data.splice(0, firstInRange);
    return data;
  }

  async updateCleanRunSignal() {
    // These two awaits are sequential (signal is only run after clean data is updated)
    // However, there's no guarantee that nothing runs between them (after the first await yields to the event loop) though
    await this.updateClean();
    await this.signalFn(this.cleanData, this.requireLido, this.config);
  }

  /** Update clean data starting from the last unsettled timestamp */
  async updateClean() {
    // Preconditions: require non-empty data sets (Lido only if required)
    if (!this.cleanData.length) throw new Error('updateClean requires non-empty cleanData');
    if (!this.data.swaps.length) throw new Error('updateClean requires non-empty swaps');
    if (this.requireLido && !this.data.lido.length) throw new Error('updateClean requires non-empty lido when requireLido is true');

    // Determine the last unsettled timestamp from clean, swaps, and (optionally) lido
    const lastCleanTs = this.cleanData[this.cleanData.length - 1].timestamp;
    const lastSwapTs  = this.data.swaps[this.data.swaps.length - 1].timestamp;
    const lastLidoTs  = this.requireLido ? this.data.lido[this.data.lido.length - 1].timestamp : null;

    // We subtract 60 from `lastCleanTs`, which is the start time of each minute bin, 
    // because the bin might contain partial minute data for an unfinished minute and therefore isn't settled.
    const candidates = [lastCleanTs - 60, lastSwapTs];
    if (this.requireLido) candidates.push(lastLidoTs);

    const startMinute = Math.floor(Math.min(...candidates) / 60) * 60;
    // The `nowMinute` bin might include partial minute data but that's fine, because we want the most up to date clean data.
    const nowMinute = Math.floor(Date.now() / 1000 / 60) * 60;

    // Seed prior records for carry-forward when a minute lacks data
    const prevClean = this.cleanData.find(c => c.timestamp === startMinute - 60);
    if (!prevClean) throw new Error(`updateClean missing previous clean record at ${startMinute - 60}`);
    let lastSwapRec = prevClean;
    let lastLidoRec = prevClean;

    // Prefilter swaps and (optionally) lido into per-minute buckets within the range
    const swapBuckets = new Map();
    for (const s of this.data.swaps) {
      const m = Math.floor(s.timestamp / 60) * 60;
      if (m < startMinute || m > nowMinute) continue;
      const arr = swapBuckets.get(m) || [];
      arr.push(s);
      swapBuckets.set(m, arr);
    }

    const lidoBuckets = new Map();
    if (this.requireLido) {
      for (const r of this.data.lido) {
        const m = Math.floor(r.timestamp / 60) * 60;
        if (m < startMinute || m > nowMinute) continue;
        const arr = lidoBuckets.get(m) || [];
        arr.push(r);
        lidoBuckets.set(m, arr);
      }
    }

    const linesToAppend = [];
    for (let t = startMinute; t <= nowMinute; t += 60) {
      // Swaps: aggregate this minute or carry forward last price
      const swapsInMinute = swapBuckets.get(t) || [];
      let swapRec = {};
      if (swapsInMinute.length) {
        swapRec = this.aggregateMinute(t, swapsInMinute);
        lastSwapRec = swapRec;
      } else {
        swapRec = {
          timestamp: t,
          amount0: 0,
          amount1: 0,
          amountUSD: 0,
          lastMidPrice: lastSwapRec.lastMidPrice,
          price: lastSwapRec.price
        };
      }

      // Lido: aggregate this minute or carry forward last snapshot (if required)
      let lidoRec = {};
      if (this.requireLido) {
        const lidosInMinute = lidoBuckets.get(t) || [];
        if (lidosInMinute.length) {
          lidoRec = this.aggregateLidoMinute(t, lidosInMinute);
          lastLidoRec = lidoRec;
        } else {
          lidoRec = {
            timestamp: t,
            totalPooledEther: lastLidoRec.totalPooledEther,
            totalShares: lastLidoRec.totalShares,
            lidoPrice: lastLidoRec.lidoPrice
          };
        }
      }

      const rec = { ...swapRec, ...lidoRec };

      // Update in-memory clean data for this minute
      const idx = this.cleanData.findIndex(c => c.timestamp === t);
      if (idx >= 0) this.cleanData[idx] = rec;
      else this.cleanData.push(rec);

      // Defer disk writes; batch into a single append after trimming
      linesToAppend.push(JSON.stringify(rec) + os.EOL);
    }

    // Trim memory to the configured window
    this.removeOlderThanCutoff(this.cleanData);

    // Single append write for all updated records
    if (linesToAppend.length) {
      await fs.promises.appendFile(this.config.cleanFilePath, linesToAppend.join(''), { encoding: 'utf8' });
    }

    console.log(`[Executor] Updated clean data with last bin start @${nowMinute}, n=${this.cleanData.length}`);

    // Debug only: log the last 6 clean records, one in each line
    // this.cleanData.slice(-6).forEach(c => console.log(`[Executor] Last 6 clean records:`, c));
  }

  /** Handle clock-aligned ticks: fetch Lido and backfill clean data */
  async handleMinuteTick() {
    try {
      // align to the nearest whole minute
      const nowMs = Date.now();
      const timestamp = Math.floor(nowMs / 1000 / 60) * 60;
  
      // Only update Lido on each time interval
      if (this.requireLido) {
        await this.ready;
        await this.updateLidoDataOnTimestamp(timestamp);
      }

      // Queue clean data update and signal run via serialized, debounced queue
      scheduleUpdateCleanRunSignal(timestamp, () => this.updateCleanRunSignal());
    } catch (err) {
      console.error('[Executor] handleMinuteTick failed @${timestamp}:', err);
      // non-breaking: continue
    }
  }
  
  /** Aggregate Lido records within a minute */
  aggregateLidoMinute(minuteTs, records) {
    const sumPooled = records.reduce((a, r) => a + r.totalPooledEther, 0);
    const sumShares = records.reduce((a, r) => a + r.totalShares, 0);
    const count = records.length;
    const avgPooled = count ? sumPooled / count : 0;
    const avgShares = count ? sumShares / count : 0;
    const lidoPrice = avgShares ? avgPooled / avgShares : 0;
    return { timestamp: minuteTs, totalPooledEther: avgPooled, totalShares: avgShares, lidoPrice };
  }

  /** Aggregate swap records within a minute */
  aggregateMinute(minuteTs, swaps) {
    const sum0 = swaps.reduce((a, s) => a + Math.abs(s.amount0), 0);
    const sum1 = swaps.reduce((a, s) => a + Math.abs(s.amount1), 0);
    const sumUSD = swaps.reduce((a, s) => a + Math.abs(s.amountUSD), 0);
    const price = sum1 ? sum0 / sum1 : 0;
    const lastMidPrice = swaps[swaps.length - 1].midPrice;
    return { timestamp: minuteTs, amount0: sum0, amount1: sum1, amountUSD: sumUSD, price, lastMidPrice };
  }
}
