import fs from 'fs';
import path from 'path';
import os from 'os';
import EventEmitter from 'events';
import { JsonRpcProvider, Contract } from 'ethers';
import { rpcUrl, lidoAddress, lidoImplAbi } from '../config/rpcConfig.js';
import { wrapProviderSend } from '../services/rateLimiter.js';
import { scheduleSerialDebounced } from '../services/serialQueue.js';
import { retry } from '../services/retry.js';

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
    this.binSize = this.config.binSize; // initialized as a separate instance variable for easy reference
    this.binSizeMs = this.binSize * 1000;
    this.binOffsetSec = Number(this.config.binOffsetSec || 0) % this.binSize;
    this.requireLido = this.config.requireLido;
    this.queueName = String(this.config.queueName || 'runSignal');
    
    console.log(
      `[Executor] Initializing with ${swaps.length} swaps and ${lido.length} Lido records. Lido required: ${this.requireLido}`
    );

    this.data = { swaps, lido };
    this.signalFn = signalFn;

    this.newLido = null; // will hold the latest fetched Lido snapshot
    this.lido = null; // lido contract
    
    if (this.requireLido) {
      this.initLido().then(() => this.startLidoPolling()); // error will be caught in main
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
        scheduleSerialDebounced(this.queueName, swap.timestamp, () => this.updateCleanRunSignal());
      } catch (error) {
        console.log('[Executor] newSwap failed @${swap.timestamp}:', error);
        // Non breaking: continue
      }
    });

    const now = Date.now();
    const offsetMs = (this.binOffsetSec * 1000) % this.binSizeMs;
    const alignedNow = (now + offsetMs) % this.binSizeMs;
    const delay = this.binSizeMs - alignedNow;
    console.log(`[Executor] Scheduling binTick in ${delay}ms (offset=${this.binOffsetSec}s)`);
    // trigger every bin after a delay to produce aligned bin
    setTimeout(() => {
      this.handleBinTick();
      setInterval(() => this.handleBinTick(), this.binSizeMs);
    }, delay);
  }

  /** Initialize Lido contract and fetch initial snapshot */
  async initLido() {
    if (!this.requireLido) return;
    
    try {
      // Lido provider is only on mainnet and doesn't require signing
      const provider = new JsonRpcProvider(rpcUrl['mainnet']);
      wrapProviderSend(provider, { queueName: "default" });
      this.lido = new Contract(lidoAddress, lidoImplAbi, provider);
      const now = Math.floor(Date.now() / 1000); // round milliseconds to whole seconds
      await this.updateLidoDataOnTimestamp(now);
    } catch (err) {
      console.log('[Executor] initLido encountered an error');
      throw err;
    }
  }

  /** Append new swap to memory and file */
  async updateSwapData(swap) {
    // Clean historical swaps
    swap.timestamp = Number(swap.timestamp);
    const sqrtPrice = Number(swap.sqrtPriceX96); // Calculate midPrice from sqrtPriceX96
    const sqrtRatio = sqrtPrice / Math.pow(2, 96);
    swap.midPrice = Math.pow(sqrtRatio, 2); // token1/token0 mid price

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
      const pooled = await retry(() => this.lido.getTotalPooledEther(), {
        onRetry: (err, attempt) => console.error(`[Executor] getTotalPooledEther retry ${attempt}:`, err?.message || err)
      });
      const shares = await retry(() => this.lido.getTotalShares(), {
        onRetry: (err, attempt) => console.error(`[Executor] getTotalShares retry ${attempt}:`, err?.message || err)
      });
      const totalPooledEther = Number(pooled.toString());
      const totalShares = Number(shares.toString());
      const lidoPrice = totalPooledEther ? totalShares / totalPooledEther : 0;

      this.newLido = { timestamp, totalPooledEther, totalShares, lidoPrice };
      this.data.lido.push(this.newLido);

      // drop older than cutoff to keep the memory always 7 days of data
      this.removeOlderThanCutoff(this.data.lido);

      await fs.promises.appendFile(
        LIDO_FILE,
        JSON.stringify(this.newLido) + os.EOL,
        { encoding: 'utf8' }
      );

      console.log(`[Executor] Updated Lido data @${timestamp}, n=${this.data.lido.length}`);

      // Debug only: log the last 6 Lido records, one in each line
      // this.data.lido.slice(-6).forEach(l => console.log(`[Executor] Last 6 Lido records:`, l));
    } catch (err) {
      console.log('[Executor] updateLidoDataOnTimestamp failed');
      throw err;
    }
  }

  /** Build per-bin merged clean data from swaps and Lido history */
  buildCleanData(swaps, lido) {
    const swapBuckets = {};
    swaps.forEach(s => {
      const m = Math.floor(s.timestamp / this.binSize) * this.binSize;
      (swapBuckets[m] = swapBuckets[m] || []).push(s); // push the swap data to the bucket; if no bucket exists, initialize with empty array
    });
    
    const lidoBuckets = {};
    if (this.requireLido) {
      lido.forEach(r => {
        const m = Math.floor(r.timestamp / this.binSize) * this.binSize;
        (lidoBuckets[m] = lidoBuckets[m] || []).push(r);
      });
    }

    const swapKeys = Object.keys(swapBuckets).map(Number);
    const lidoKeys = this.requireLido ? Object.keys(lidoBuckets).map(Number) : [];
    if (!swapKeys.length && !lidoKeys.length) return [];
    const startBin = Math.min(...swapKeys, ...lidoKeys);
    const nowBin = Math.floor(Date.now() / 1000 / this.binSize) * this.binSize;

    // generate all minutes, regardless of whether there's swap or Lido data or not
    const allBins = [];
    for (let t = startBin; t <= nowBin; t += this.binSize) allBins.push(t);

    const clean = [];
    let lastSwapRec = null;
    let lastLidoRec = null;
    
    allBins.forEach(binTs => {
      // for swap, if the bin has data, aggregate amount0, amount1, amountUSD, and calculate price as sum of absolute values of one amount0 divided by that of amount1
      // if the bin has no data, use the last known record's price but fill other variables with 0 (because there's no volume)
      // if there's no last known record, everything include price is set to 0
      const swapRec = swapBuckets[binTs]
        ? this.aggregateBin(binTs, swapBuckets[binTs])
        : { timestamp: binTs, amount0: 0, amount1: 0, amountUSD: 0, lastMidPrice: lastSwapRec?.lastMidPrice || 0, price: lastSwapRec?.price || 0 };

      // for Lido, if the bin has data, take totalPooledEther and totalShares as average value of all such occurrences in the bin
      // lido price = average total shares / average total pooled ether
      // if the minute has no data, use the last known record's values (for price, average total shares, and average total pooled ether), or 0 if there's no last known record
      let lidoRec;
      if (this.requireLido) {
        lidoRec = lidoBuckets[binTs]
          ? this.aggregateLidoBin(binTs, lidoBuckets[binTs])
          : { timestamp: binTs, totalPooledEther: lastLidoRec?.totalPooledEther || 0, totalShares: lastLidoRec?.totalShares || 0, lidoPrice: lastLidoRec?.lidoPrice || 0 };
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

  /** Update clean data starting from the last unsettled bin */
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

    const startBin = Math.floor(Math.min(...candidates) / this.binSize) * this.binSize;
    // The `nowBin` bin might include partial data but that's fine, because we want the most up to date clean data.
    const nowBin = Math.floor(Date.now() / 1000 / this.binSize) * this.binSize;

    // Seed prior records for carry-forward when a minute lacks data
    const prevClean = this.cleanData.find(c => c.timestamp === startBin - this.binSize);
    if (!prevClean) throw new Error(`updateClean missing previous clean record at ${startBin - this.binSize}`);
    let lastSwapRec = prevClean;
    let lastLidoRec = prevClean;

    // Prefilter swaps and (optionally) lido into per-bin buckets within the range
    const swapBuckets = new Map();
    for (const s of this.data.swaps) {
      const m = Math.floor(s.timestamp / this.binSize) * this.binSize;
      if (m < startBin || m > nowBin) continue;
      const arr = swapBuckets.get(m) || [];
      arr.push(s);
      swapBuckets.set(m, arr);
    }

    const lidoBuckets = new Map();
    if (this.requireLido) {
      for (const r of this.data.lido) {
        const m = Math.floor(r.timestamp / this.binSize) * this.binSize;
        if (m < startBin || m > nowBin) continue;
        const arr = lidoBuckets.get(m) || [];
        arr.push(r);
        lidoBuckets.set(m, arr);
      }
    }

    const linesToAppend = [];
    for (let t = startBin; t <= nowBin; t += this.binSize) {
      // Swaps: aggregate this bin or carry forward last price
      const swapsInMinute = swapBuckets.get(t) || [];
      let swapRec = {};
      if (swapsInMinute.length) {
        swapRec = this.aggregateBin(t, swapsInMinute);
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

      // Lido: aggregate this bin or carry forward last snapshot (if required)
      let lidoRec = {};
      if (this.requireLido) {
        const lidosInMinute = lidoBuckets.get(t) || [];
        if (lidosInMinute.length) {
          lidoRec = this.aggregateLidoBin(t, lidosInMinute);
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

    console.log(`[Executor] Updated clean data with last bin start @${nowBin}, n=${this.cleanData.length}`);

    // Debug only: log the last 6 clean records, one in each line
    // this.cleanData.slice(-6).forEach(c => console.log(`[Executor] Last 6 clean records:`, c));
  }

  /** Handle clock-aligned ticks: fetch Lido and backfill clean data */
  async handleBinTick() {
    try {
      const timestamp = Math.floor(Date.now() / 1000);

      // Queue clean data update and signal run via serialized, debounced queue
      scheduleSerialDebounced(this.queueName, timestamp, () => this.updateCleanRunSignal());
    } catch (err) {
      console.log('[Executor] handleBinTick failed @${timestamp}:', err);
      // non-breaking: continue
    }
  }
  
  /** Aggregate Lido records within an bin */
  aggregateLidoBin(binTs, records) {
    const sumPooled = records.reduce((a, r) => a + r.totalPooledEther, 0);
    const sumShares = records.reduce((a, r) => a + r.totalShares, 0);
    const count = records.length;
    const avgPooled = count ? sumPooled / count : 0;
    const avgShares = count ? sumShares / count : 0;
    const lidoPrice = avgPooled ? avgShares / avgPooled : 0;
    return { timestamp: binTs, totalPooledEther: avgPooled, totalShares: avgShares, lidoPrice };
  }

  /** Kick off background Lido polling every ~10 minutes (no alignment required) */
  startLidoPolling() {
    if (!this.requireLido) return;
    const intervalMs = 10 * 60 * 1000;
    const poll = async () => {
      try {
        await this.updateLidoDataOnTimestamp(Math.floor(Date.now() / 1000));
      } catch (err) {
        console.error('[Executor] Lido polling failed:', err);
        // non-breaking: continue
      }
    };
    this.lidoPollInterval = setInterval(poll, intervalMs);
  }

  /** Aggregate swap records within an bin */
  aggregateBin(binTs, swaps) {
    const sum0 = swaps.reduce((a, s) => a + Math.abs(s.amount0), 0);
    const sum1 = swaps.reduce((a, s) => a + Math.abs(s.amount1), 0);
    const sumUSD = swaps.reduce((a, s) => a + Math.abs(s.amountUSD), 0);
    const price = sum0 ? sum1 / sum0 : 0;
    const lastMidPrice = swaps[swaps.length - 1].midPrice;
    return { timestamp: binTs, amount0: sum0, amount1: sum1, amountUSD: sumUSD, price, lastMidPrice };
  }
}
