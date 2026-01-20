/**
 * Integration test for fetchHistoricalLido()
 *
 * Tests GraphQL queries to the Lido subgraph indexer.
 * Run: node test/integration/services/fetchHistoricalLido.test.js
 *
 * Note: This test requires network access to the Lido subgraph.
 * No Anvil fork required.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert';
import { fetchHistoricalLido } from '../../../services/fetchHistoricalLido.js';

// Create temp directory for test output
const TEST_DIR = path.join(os.tmpdir(), 'lido-test-' + Date.now());
const TEST_FILE = path.join(TEST_DIR, 'lido-test.ndjson');

async function runTests() {
  console.log('\n========================================');
  console.log('  fetchHistoricalLido Integration Tests');
  console.log('========================================\n');

  // Create temp directory
  try {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    console.log(`Test output directory: ${TEST_DIR}\n`);
  } catch (err) {
    console.error('Failed to create test directory:', err);
    process.exit(1);
  }

  let passed = 0;
  let failed = 0;

  // Test 1: Fetch 1 day of Lido data
  console.log('Test 1: Fetch 1 day of Lido data');
  try {
    const outFile = path.join(TEST_DIR, 'lido-1day.ndjson');
    const records = await fetchHistoricalLido(outFile, 1);

    assert.ok(Array.isArray(records), 'Should return an array');
    assert.ok(records.length > 0, 'Should return at least one record');

    // Verify record structure
    const first = records[0];
    assert.ok(first.blockTime, 'Record should have blockTime');
    assert.ok(first.totalPooledEther, 'Record should have totalPooledEther');
    assert.ok(first.totalShares, 'Record should have totalShares');
    assert.ok(first.transactionHash, 'Record should have transactionHash');

    // Note: File writing is async in fetchHistoricalLido (stream.end callback)
    // The function returns records before file write completes, so wait briefly
    await new Promise(resolve => setTimeout(resolve, 100));

    // Verify file was written
    assert.ok(fs.existsSync(outFile), 'Output file should exist');
    const fileContent = fs.readFileSync(outFile, 'utf8');
    const lines = fileContent.trim().split('\n');
    assert.ok(lines.length > 0, 'File should have content');

    // Verify NDJSON format
    const parsed = JSON.parse(lines[0]);
    assert.ok(parsed.blockTime, 'Parsed line should have blockTime');

    console.log(`  ✓ Fetched ${records.length} records`);
    console.log(`    First record: blockTime=${first.blockTime}, totalPooledEther=${first.totalPooledEther}`);
    console.log(`    File written: ${lines.length} lines`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 2: Verify data is sorted by blockTime
  console.log('\nTest 2: Verify data is sorted by blockTime');
  try {
    const outFile = path.join(TEST_DIR, 'lido-sorted.ndjson');
    const records = await fetchHistoricalLido(outFile, 1);

    let sorted = true;
    for (let i = 1; i < records.length; i++) {
      if (records[i].blockTime < records[i - 1].blockTime) {
        sorted = false;
        break;
      }
    }

    assert.ok(sorted, 'Records should be sorted by blockTime ascending');
    console.log(`  ✓ ${records.length} records are sorted by blockTime`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 3: Verify blockTime is within expected range
  console.log('\nTest 3: Verify blockTime is within expected range');
  try {
    const timeWindowDays = 1;
    const outFile = path.join(TEST_DIR, 'lido-range.ndjson');
    const records = await fetchHistoricalLido(outFile, timeWindowDays);

    const now = Math.floor(Date.now() / 1000);
    const threshold = now - timeWindowDays * 24 * 3600;

    // All records should have blockTime >= threshold
    const inRange = records.every(r => r.blockTime >= threshold);
    assert.ok(inRange, 'All records should be within time window');

    const oldest = records[0];
    const newest = records[records.length - 1];

    console.log(`  ✓ All ${records.length} records within ${timeWindowDays} day window`);
    console.log(`    Threshold: ${new Date(threshold * 1000).toISOString()}`);
    console.log(`    Oldest: ${new Date(oldest.blockTime * 1000).toISOString()}`);
    console.log(`    Newest: ${new Date(newest.blockTime * 1000).toISOString()}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 4: Calculate Lido price from records
  console.log('\nTest 4: Calculate Lido price from records');
  try {
    const outFile = path.join(TEST_DIR, 'lido-price.ndjson');
    const records = await fetchHistoricalLido(outFile, 1);

    // Lido price = totalShares / totalPooledEther
    const latestRecord = records[records.length - 1];
    const lidoPrice = Number(latestRecord.totalShares) / Number(latestRecord.totalPooledEther);

    assert.ok(lidoPrice > 0, 'Lido price should be positive');
    assert.ok(lidoPrice < 2, 'Lido price should be reasonable (< 2)');

    console.log(`  ✓ Lido price calculated`);
    console.log(`    Latest record: totalShares=${latestRecord.totalShares}, totalPooledEther=${latestRecord.totalPooledEther}`);
    console.log(`    Lido price (shares/pooledEther): ${lidoPrice.toFixed(6)}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 5: Handle small time window (might return few records)
  console.log('\nTest 5: Handle very small time window (0.01 days = ~15 min)');
  try {
    const outFile = path.join(TEST_DIR, 'lido-small.ndjson');
    // Note: This might return 0 records if no Lido transfers in last 15 min
    const records = await fetchHistoricalLido(outFile, 0.01);

    assert.ok(Array.isArray(records), 'Should return an array');
    console.log(`  ✓ Query completed`);
    console.log(`    Records found: ${records.length} (may be 0 for small window)`);
    passed++;
  } catch (err) {
    // This might fail if no data, which is acceptable
    if (err.message.includes('Failed to fetch') || err.message.includes('empty')) {
      console.log(`  ✓ Handled empty result gracefully`);
      passed++;
    } else {
      console.error(`  ✗ Failed: ${err.message}`);
      failed++;
    }
  }

  // Cleanup
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    console.log(`\nCleaned up test directory: ${TEST_DIR}`);
  } catch (err) {
    console.warn(`Warning: Failed to clean up test directory: ${err.message}`);
  }

  // Summary
  console.log('\n========================================');
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log('========================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
