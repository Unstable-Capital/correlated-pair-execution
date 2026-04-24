import { ethers } from "ethers";
import { createMulticaller } from "../services/multicall.js";
import { calculateTargetLtv } from "./utils.js";
import { CompoundV3Provider, COMET_ABI } from "./providers/compoundV3Provider.js";
import { createProviderId } from "./providers/base.js";
import { isBlacklisted } from "../config/blacklist.js";

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

const COMET_DEPLOYMENTS = {
  mainnet: [
    { address: '0xc3d688B66703497DAA19211EEdff47f25384cdc3', symbol: 'USDC' },
    { address: '0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840', symbol: 'USDT' },
    { address: '0xA17581A9E3356d9A858b789D68B4d866e593aE94', symbol: 'WETH' },
    { address: '0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3', symbol: 'wstETH' },
  ],
  base: [
    { address: '0xb125E6687d4313864e53df431d5425969c15Eb2F', symbol: 'USDC' },
    { address: '0x46e6b214b524310239732D51387075E0e70970bf', symbol: 'WETH' },
    { address: '0x784efeB622244d2348d4F2522f8860B96fbEcE89', symbol: 'USDT' },
  ],
  arbitrum: [
    { address: '0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA', symbol: 'USDC' },
    { address: '0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07', symbol: 'WETH' },
    { address: '0xbB1c2A9CCe3df7a955a2E2e77C4E826d7deb24B4', symbol: 'USDT' },
  ],
};

export async function createCompoundV3Providers({ chain, tokenService, signingWallet, safetyMarginPercent, targetNumTrades }) {
  const comets = COMET_DEPLOYMENTS[chain];
  if (!comets || comets.length === 0) {
    console.log(`[CompoundV3] No Comet deployments configured for chain "${chain}"`);
    return [];
  }

  const token0Address = tokenService.getAddress('token0').toLowerCase();
  const token1Address = tokenService.getAddress('token1').toLowerCase();
  const provider = signingWallet.provider ?? signingWallet;

  const decimals = {
    token0: tokenService.getDecimals('token0'),
    token1: tokenService.getDecimals('token1'),
  };

  const mc = createMulticaller(provider, { context: 'CompoundV3Init' });
  const pauseMc = createMulticaller(provider, { context: 'CompoundV3Pause', logErrors: false });

  for (const comet of comets) {
    if (isBlacklisted('compoundV3', comet.address)) {
      console.log(`[CompoundV3] Skipping blacklisted comet ${comet.symbol} (${comet.address})`);
      continue;
    }
    mc.add(`baseToken_${comet.address}`, comet.address, COMET_ABI, 'baseToken');
    mc.add(`basePriceFeed_${comet.address}`, comet.address, COMET_ABI, 'baseTokenPriceFeed');
    mc.add(`numAssets_${comet.address}`, comet.address, COMET_ABI, 'numAssets');
    mc.add(`totalSupply_${comet.address}`, comet.address, COMET_ABI, 'totalSupply');
    mc.add(`totalBorrow_${comet.address}`, comet.address, COMET_ABI, 'totalBorrow');
    pauseMc.add(`isSupplyPaused_${comet.address}`, comet.address, COMET_ABI, 'isSupplyPaused');
    pauseMc.add(`isBorrowPaused_${comet.address}`, comet.address, COMET_ABI, 'isBorrowPaused');
    pauseMc.add(`isWithdrawPaused_${comet.address}`, comet.address, COMET_ABI, 'isWithdrawPaused');
  }

  const [{ values: initValues }, { values: pauseValues }] = await Promise.all([mc.execute(), pauseMc.execute()]);

  const detailMc = createMulticaller(provider, { context: 'CompoundV3Detail' });
  const validComets = [];

  for (const comet of comets) {
    const supplyPaused = pauseValues[`isSupplyPaused_${comet.address}`] === true;
    const borrowPaused = pauseValues[`isBorrowPaused_${comet.address}`] === true;
    const withdrawPaused = pauseValues[`isWithdrawPaused_${comet.address}`] === true;
    if (supplyPaused || borrowPaused || withdrawPaused) {
      console.log(`[CompoundV3] Skipping ${comet.symbol} (${comet.address}) — paused (supply=${supplyPaused} borrow=${borrowPaused} withdraw=${withdrawPaused})`);
      continue;
    }

    const totalSupply = initValues[`totalSupply_${comet.address}`];
    if (totalSupply != null && BigInt(totalSupply) === 0n) {
      console.log(`[CompoundV3] Skipping ${comet.symbol} (${comet.address}) — zero total supply`);
      continue;
    }

    const baseTokenAddr = initValues[`baseToken_${comet.address}`];
    const numAssets = initValues[`numAssets_${comet.address}`];
    const basePriceFeed = initValues[`basePriceFeed_${comet.address}`];

    if (!baseTokenAddr || numAssets == null || !basePriceFeed) continue;

    const numAssetsNum = Number(numAssets);
    validComets.push({
      ...comet,
      baseTokenAddr,
      basePriceFeed,
      numAssets: numAssetsNum,
    });

    detailMc.add(`baseSymbol_${comet.address}`, baseTokenAddr, ERC20_ABI, 'symbol');
    detailMc.add(`baseDecimals_${comet.address}`, baseTokenAddr, ERC20_ABI, 'decimals');

    for (let i = 0; i < numAssetsNum; i++) {
      detailMc.add(`assetInfo_${comet.address}_${i}`, comet.address, COMET_ABI, 'getAssetInfo', [i]);
    }
  }

  if (detailMc.count === 0) return [];

  const { values: detailValues } = await detailMc.execute();

  const providers = [];

  for (const comet of validComets) {
    const baseTokenAddr = comet.baseTokenAddr.toLowerCase();
    const baseSymbol = detailValues[`baseSymbol_${comet.address}`];
    const baseDecimals = detailValues[`baseDecimals_${comet.address}`];

    if (!baseSymbol || baseDecimals == null) continue;

    const baseDecimalsNum = Number(baseDecimals);
    const baseIsToken0 = baseTokenAddr === token0Address;
    const baseIsToken1 = baseTokenAddr === token1Address;

    if (!baseIsToken0 && !baseIsToken1) continue;

    for (let i = 0; i < comet.numAssets; i++) {
      const assetInfo = detailValues[`assetInfo_${comet.address}_${i}`];
      if (!assetInfo) continue;

      const collateralAddr = (assetInfo.asset ?? assetInfo[1]).toLowerCase();
      const priceFeed = assetInfo.priceFeed ?? assetInfo[2];
      const borrowCollateralFactor = assetInfo.borrowCollateralFactor ?? assetInfo[4];

      let collateralSlot = null;
      let collateralDecimals = null;

      if (baseIsToken0 && collateralAddr === token1Address) {
        collateralSlot = 'token1';
        collateralDecimals = decimals.token1;
      } else if (baseIsToken1 && collateralAddr === token0Address) {
        collateralSlot = 'token0';
        collateralDecimals = decimals.token0;
      }

      if (!collateralSlot) continue;

      const lltv = Number(borrowCollateralFactor) / 1e18;
      const tradingLtv = lltv * (1 - safetyMarginPercent / 100);
      const targetLtv = calculateTargetLtv(tradingLtv, targetNumTrades);

      const id = createProviderId("compoundV3", [chain, comet.address.toLowerCase()]);
      const cometContract = new ethers.Contract(comet.address, COMET_ABI, signingWallet);

      const prov = new CompoundV3Provider({
        id,
        chain,
        cometAddress: comet.address,
        cometContract,
        baseToken: {
          address: comet.baseTokenAddr,
          symbol: baseSymbol,
          decimals: baseDecimalsNum,
          priceFeed: comet.basePriceFeed,
        },
        collateralToken: {
          address: collateralAddr,
          decimals: collateralDecimals,
          priceFeed: priceFeed,
        },
        collateralSlot,
        tradingLtv,
        targetLtv,
        decimals,
        tokenService,
        tokenData: {
          lltv,
          baseDecimals: baseDecimalsNum,
          collateralDecimals,
        },
      });

      console.log(
        `[CompoundV3] Added provider ${id} (${collateralSlot} collateral, ${collateralSlot === 'token0' ? 'token1' : 'token0'} borrow) LTV=${(tradingLtv * 100).toFixed(1)}%`
      );
      providers.push(prov);
    }
  }

  return providers;
}

export { COMET_DEPLOYMENTS };
