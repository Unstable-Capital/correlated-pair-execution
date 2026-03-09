/**
 * Sky Lending (formerly MakerDAO) adapter for pair discovery.
 *
 * Discovers all active CDP vault types ("ilks") on the MakerDAO/Sky system.
 * Each ilk is an isolated market where users deposit collateral to mint DAI.
 *
 * Key contracts (Ethereum mainnet):
 *   - Vat: Core accounting (Art, rate, spot, line, dust)
 *   - Spot: Price feed integration (mat = liquidation ratio)
 *   - Jug: Stability fee accumulator (duty = per-second fee rate)
 *   - IlkRegistry: Lists all registered ilks with metadata
 *
 * MakerDAO precision types:
 *   - WAD = 1e18 (token amounts, prices)
 *   - RAY = 1e27 (rates, ratios)
 *   - RAD = 1e45 (Vat internal accounting: Art * rate)
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Constants ─────────────────────────────────────────────

const RAY = 1e27;
const WAD = 1e18;

const DAI_ADDRESS = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;

// ─── Contract addresses (Ethereum mainnet) ─────────────────

const CONTRACTS = {
  vat: '0x35D1b3F3D7966A1DFe207aa4514C12a259A0492B',
  spot: '0x65C79fcB50Ca1594B025960e539eD7A9a6D434A3',
  jug: '0x19c0976f590D67707E62397C87829d896Dc0f1F1',
  ilkRegistry: '0x5a464C28D19848f44199D003BeF5ecc87d090F87',
};

// ─── Minimal ABIs (inline) ─────────────────────────────────

const ILK_REGISTRY_ABI = [
  'function list() view returns (bytes32[])',
  'function info(bytes32 ilk) view returns (string name, string symbol, uint256 class, uint256 dec, address gem, address pip, address join, address xlip)',
];

const VAT_ABI = [
  // ilks(bytes32) returns (Art, rate, spot, line, dust)
  // Art: total normalized debt [wad]
  // rate: accumulated rates [ray]
  // spot: price with safety margin [ray]
  // line: debt ceiling [rad]
  // dust: minimum debt [rad]
  'function ilks(bytes32) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)',
];

const SPOT_ABI = [
  // ilks(bytes32) returns (pip, mat)
  // pip: price feed address
  // mat: liquidation ratio [ray] (e.g., 1.5e27 = 150%)
  'function ilks(bytes32) view returns (address pip, uint256 mat)',
];

const JUG_ABI = [
  // ilks(bytes32) returns (duty, rho)
  // duty: per-second stability fee rate [ray]
  // rho: last drip timestamp
  'function ilks(bytes32) view returns (uint256 duty, uint256 rho)',
  'function base() view returns (uint256)',
];

// ─── Adapter ────────────────────────────────────────────────

export class SkyLendingAdapter extends ILendingAdapter {
  get name() { return 'sky'; }

  get supportedChains() { return ['mainnet']; }

  async discoverMarkets(chain, provider) {
    if (chain !== 'mainnet') {
      console.warn(`[SkyAdapter] Sky/MakerDAO only operates on mainnet, got "${chain}"`);
      return [];
    }

    console.log(`[SkyAdapter] Scanning Sky/MakerDAO vaults on ${chain}`);

    try {
      return await this._discover(chain, provider);
    } catch (err) {
      console.error(`[SkyAdapter] Failed on ${chain}: ${err.message}`);
      return [];
    }
  }

  async _discover(chain, provider) {
    // Step 1: Get all registered ilk identifiers
    const ilkRegistry = new ethers.Contract(CONTRACTS.ilkRegistry, ILK_REGISTRY_ABI, provider);
    const ilkList = await ilkRegistry.list();
    console.log(`[SkyAdapter] Found ${ilkList.length} registered ilks`);

    if (ilkList.length === 0) return [];

    // Step 2: Fetch the Jug base rate (added to each ilk's duty)
    const jug = new ethers.Contract(CONTRACTS.jug, JUG_ABI, provider);
    const jugBase = await jug.base();
    const baseRate = Number(jugBase);

    // Step 3: Batch-fetch ilk info, Vat data, Spot data, and Jug data via multicall
    const calls = [];
    for (const ilk of ilkList) {
      calls.push({
        name: `info_${ilk}`,
        target: CONTRACTS.ilkRegistry,
        abi: ILK_REGISTRY_ABI,
        method: 'info',
        args: [ilk],
      });
      calls.push({
        name: `vat_${ilk}`,
        target: CONTRACTS.vat,
        abi: VAT_ABI,
        method: 'ilks',
        args: [ilk],
      });
      calls.push({
        name: `spot_${ilk}`,
        target: CONTRACTS.spot,
        abi: SPOT_ABI,
        method: 'ilks',
        args: [ilk],
      });
      calls.push({
        name: `jug_${ilk}`,
        target: CONTRACTS.jug,
        abi: JUG_ABI,
        method: 'ilks',
        args: [ilk],
      });
    }

    const { values, failedNames } = await multicall(provider, calls, {
      context: 'SkyDiscovery',
      logErrors: false,
    });

    if (failedNames.length > 0) {
      console.warn(`[SkyAdapter] ${failedNames.length} multicall failures (skipping affected ilks)`);
    }

    // Step 4: Parse ilk data and build markets
    const markets = [];
    let skipped = 0;

    for (const ilk of ilkList) {
      const info = values[`info_${ilk}`];
      const vatData = values[`vat_${ilk}`];
      const spotData = values[`spot_${ilk}`];
      const jugData = values[`jug_${ilk}`];

      // Skip if any data is missing
      if (!info || !vatData || !spotData || !jugData) {
        skipped++;
        continue;
      }

      // IlkRegistry.info returns: (name, symbol, class, dec, gem, pip, join, xlip)
      const symbol = info[1];       // collateral token symbol
      const ilkClass = Number(info[2]); // 1 = standard, 2 = PSM, 3 = RWA, etc.
      const decimals = Number(info[3]);
      const gem = info[4];           // collateral token address

      // Skip ilks with zero address gem (deprecated/invalid)
      if (gem === ethers.ZeroAddress) {
        skipped++;
        continue;
      }

      // Vat.ilks returns: (Art, rate, spot, line, dust)
      const art = vatData[0];        // total normalized debt [wad]
      const rate = vatData[1];       // accumulated rate [ray]
      const line = vatData[3];       // debt ceiling [rad]

      // Skip ilks with zero debt ceiling (deprecated/inactive)
      if (line === 0n) {
        skipped++;
        continue;
      }

      // Spot.ilks returns: (pip, mat)
      const mat = spotData[1];       // liquidation ratio [ray]

      // Skip if mat is zero (misconfigured)
      if (mat === 0n) {
        skipped++;
        continue;
      }

      // Jug.ilks returns: (duty, rho)
      const duty = jugData[0];      // per-second stability fee [ray]

      // Compute LTV from liquidation ratio: ltv = 1 / (mat / RAY)
      const liquidationRatio = Number(mat) / RAY;
      const ltv = 1 / liquidationRatio;

      // Compute total debt in DAI: Art (wad) * rate (ray) = rad, then / 1e45 to get DAI units
      const totalDebtDai = Number(art) * Number(rate) / (WAD * RAY);

      // Compute debt ceiling in DAI: line is in rad (1e45)
      const debtCeilingDai = Number(line) / (WAD * RAY);

      // Compute utilization: total debt / debt ceiling
      const utilization = debtCeilingDai > 0 ? totalDebtDai / debtCeilingDai : 0;

      // Compute borrow APR from stability fee:
      // Annual rate = (duty + base)^SECONDS_PER_YEAR - 1
      // duty and base are per-second rates in ray (e.g., 1e27 = 0% per second)
      const combinedDutyRay = Number(duty) + baseRate;
      const perSecondRate = combinedDutyRay / RAY;
      const borrowApr = perSecondRate > 0 ? Math.pow(perSecondRate, SECONDS_PER_YEAR) - 1 : 0;

      // Decode ilk bytes32 to readable string for marketId
      const ilkName = ethers.decodeBytes32String(ilk);

      // Determine if market is active
      // An ilk is considered active if it has a non-zero debt ceiling and a valid liquidation ratio
      const isActive = debtCeilingDai > 0 && liquidationRatio > 1;

      markets.push({
        protocol: 'sky',
        chain,
        marketId: `sky-${ilkName}`,
        collateral: {
          address: gem,
          symbol,
          decimals,
        },
        loan: {
          address: DAI_ADDRESS,
          symbol: 'DAI',
          decimals: 18,
        },
        ltv,
        liquidationThreshold: ltv, // In MakerDAO, LTV and liquidation threshold are the same (1/mat)
        totalSupplyUsd: null,       // CDP system doesn't have a supply-side pool
        totalBorrowUsd: totalDebtDai, // Total debt is in DAI (1:1 with USD)
        utilization,
        borrowApr: Number.isFinite(borrowApr) ? borrowApr : null,
        supplyApr: null,            // CDPs don't earn supply APR
        poolType: 'isolated',       // Each ilk is isolated
        isActive,
        isFrozen: !isActive,
        borrowingEnabled: isActive,
        raw: {
          ilk: ilkName,
          ilkHex: ilk,
          ilkClass,
          gem,
          art: art.toString(),
          rate: rate.toString(),
          mat: mat.toString(),
          duty: duty.toString(),
          jugBase: jugBase.toString(),
          liquidationRatio,
          debtCeilingDai,
          totalDebtDai,
        },
      });
    }

    console.log(`[SkyAdapter] Generated ${markets.length} markets (skipped ${skipped} inactive/invalid ilks)`);
    return markets;
  }
}
