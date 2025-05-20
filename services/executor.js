const fs = require("fs");
const path = require("path");
const os = require("os");
const EventEmitter = require("events");

const CLEAN_FILE = process.env.CLEAN_FILE || path.join(process.cwd(), "cleanHistory.ndjson");

class Executor extends EventEmitter {
  /**
   * @param {Array<Object>} initialData  shared historicalData array
   * @param {Function}      signalFn     (data, newSwap?) => { … }
   */
  constructor(initialData, signalFn) {
    super();
    console.log("[Executor] Initializing with", initialData.length, "raw records");

    // normalize timestamps in-place so subscribeSwaps pushes to same array
    initialData.forEach(s => { s.timestamp = Number(s.timestamp); });
    this.data = initialData;
    this.signalFn = signalFn;

    // build initial clean data
    console.log("[Executor] Building initial clean data…");
    this.cleanData = this.buildCleanData(this.data);
    console.log("[Executor] Initial cleanData length =", this.cleanData.length);

    // reset clean log
    console.log(`[Executor] Resetting clean log at ${CLEAN_FILE}`);
    fs.writeFileSync(CLEAN_FILE, "", "utf8");
    this.cleanData.forEach(entry => fs.appendFileSync(CLEAN_FILE, JSON.stringify(entry) + os.EOL, "utf8"));
    console.log("[Executor] Initial clean data written to disk");

    // new swap handler
    this.on("newSwap", swap => {
      console.log(`[Executor] newSwap event @${swap.timestamp}`);
      // swap already pushed into this.data by subscribeSwaps
      this.updateCleanForSwap(swap);
      console.log("[Executor] After updateCleanForSwap, cleanData length =", this.cleanData.length);
      this.signalFn(this.data, swap);
    });

    // align minute tick
    const now = Date.now();
    const delay = 60_000 - (now % 60_000);
    console.log(`[Executor] Scheduling first minuteTick in ${delay}ms`);
    setTimeout(() => {
      this.handleMinuteTick();
      setInterval(() => this.handleMinuteTick(), 60_000);
    }, delay);
  }

  buildCleanData(data) {
    console.log("[Executor] buildCleanData() with", data.length, "records");
    if (!data.length) return [];

    const byMin = {};
    data.forEach(s => {
      const m = Math.floor(s.timestamp / 60) * 60;
      (byMin[m] = byMin[m] || []).push(s);
    });

    const minutes = Object.keys(byMin).map(Number).sort((a, b) => a - b);
    console.log("[Executor] Minutes buckets:", minutes.length);

    const clean = [];
    let last = null;

    minutes.forEach((m, i) => {
      const rec = this.aggregateMinute(m, byMin[m]);
      clean.push(rec);
      last = rec;
      const next = minutes[i + 1];
      if (next && next - m > 60) {
        console.log(`[Executor] Gap: ${m} → ${next}, filling...`);
        for (let gap = m + 60; gap < next; gap += 60) {
          clean.push({ timestamp: gap, amount0: 0, amount1: 0, amountUSD: 0, price: last.price });
        }
      }
    });

    if (last) {
      const nowSec = Math.floor(Date.now() / 1000);
      const currentMin = Math.floor(nowSec / 60) * 60;
      if (currentMin > last.timestamp) {
        console.log(`[Executor] Extending from ${last.timestamp} to ${currentMin}`);
        for (let gap = last.timestamp + 60; gap <= currentMin; gap += 60) {
          clean.push({ timestamp: gap, amount0: 0, amount1: 0, amountUSD: 0, price: last.price });
        }
      }
    }

    console.log("[Executor] buildCleanData() produced", clean.length, "entries");
    return clean;
  }

  aggregateMinute(minuteTs, swaps) {
    const sum0   = swaps.reduce((a, s) => a + Math.abs(s.amount0),   0);
    const sum1   = swaps.reduce((a, s) => a + Math.abs(s.amount1),   0);
    const sumUSD = swaps.reduce((a, s) => a + Math.abs(s.amountUSD), 0);
    const price  = sum1 === 0 ? 0 : sum0 / sum1;
    return { timestamp: minuteTs, amount0: sum0, amount1: sum1, amountUSD: sumUSD, price };
  }

  updateCleanForSwap(swap) {
    const m = Math.floor(swap.timestamp / 60) * 60;
    const prior = m - 60;
    console.log(`[Executor] updateCleanForSwap: ${prior}, ${m}`);

    [prior, m].forEach(ts => {
      const bucket = this.data.filter(s => Math.floor(s.timestamp / 60) * 60 === ts);
      console.log(`  bucket ${ts}: ${bucket.length}`);
      if (!bucket.length) return;
      const rec = this.aggregateMinute(ts, bucket);
      console.log(`  rec: ${JSON.stringify(rec)}`);

      const idx = this.cleanData.findIndex(c => c.timestamp === ts);
      const existing = this.cleanData[idx];
      const changed = !existing ||
        existing.amount0   !== rec.amount0   ||
        existing.amount1   !== rec.amount1   ||
        existing.amountUSD !== rec.amountUSD ||
        existing.price     !== rec.price;
      console.log(`  changed? ${changed}`);

      if (changed) {
        if (idx >= 0) this.cleanData[idx] = rec;
        else {
          const pos = this.cleanData.findIndex(c => c.timestamp > ts);
          if (pos === -1) this.cleanData.push(rec);
          else this.cleanData.splice(pos, 0, rec);
        }
        console.log(`  Append to ${CLEAN_FILE}`);
        fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec) + os.EOL, "utf8");

        // log last 6 cleanData records
        console.log("[Executor] Last 6 cleanData records:");
        this.cleanData.slice(-6).forEach(r => console.log(`  ${JSON.stringify(r)}`));
      }
    });
  }

  handleMinuteTick() {
    console.log("[Executor] handleMinuteTick()");
    this.signalFn(this.data);
    const nowSec = Math.floor(Date.now()/1000);
    const currentMin = Math.floor(nowSec/60)*60;
    const priorMin = currentMin - 60;
    console.log(` minuteTick for: ${priorMin},${currentMin}`);

    [priorMin, currentMin].forEach(ts => {
      const bucket = this.data.filter(s => Math.floor(s.timestamp/60)*60 === ts);
      console.log(`  bucket ${ts}: ${bucket.length}`);
      if (bucket.length) {
        this.updateCleanForSwap({ timestamp: ts });
      } else {
        const prev = this.cleanData.slice().reverse().find(c => c.timestamp < ts);
        if (prev) {
          const rec = { timestamp: ts, amount0: 0, amount1: 0, amountUSD: 0, price: prev.price };

          // memory update: replace or append
          const idx = this.cleanData.findIndex(c => c.timestamp === ts);
          if (idx >= 0) {
            this.cleanData[idx] = rec;
            console.log(`  Updated cleanData[${idx}] for gap minute ${ts}`);
          } else {
            this.cleanData.push(rec);
            console.log(`  Pushed new cleanData for gap minute ${ts}`);
          }

          // always append to file (duplicate allowed)
          console.log(`  Append extension rec to ${CLEAN_FILE}`);
          fs.appendFileSync(CLEAN_FILE, JSON.stringify(rec) + os.EOL, "utf8");

          // log last 6 cleanData records after extension
          console.log("[Executor] Last 6 cleanData records:");
          this.cleanData.slice(-6).forEach(r => console.log(`  ${JSON.stringify(r)}`));
        } else {
          console.log(` no prior for ${ts}`);
        }
      }
    });
  }
}

module.exports = { Executor };
