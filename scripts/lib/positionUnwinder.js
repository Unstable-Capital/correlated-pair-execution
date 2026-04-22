/**
 * Detect and unwind leveraged positions for a wallet.
 *
 * Uses the same LendingProviderManager and flashLoanDeleverage patterns
 * as the main execution system, but with safe defaults for the
 * wallet-preparation context (no live signal, no slippage optimization).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ethers } from 'ethers';
import { TokenService } from '../../services/TokenService.js';
import { LendingProviderManager } from '../../leverage/providers/manager.js';
import { getFlashLoanExecutorAddress } from '../../config/urls.js';
import { address } from '../../config/addresses.js';
import { preApproveFlashLoan } from '../../leverage/flashLoan/index.js';
import { flashLoanDeleverage } from '../../leverage/flashLoanLeverage.js';
import { aaveRepay, aaveWithdraw } from '../../leverage/aave.js';
import { fetchPosition } from '../../services/utils.js';
import { aavePoolProxyImplAbi } from '../../config/index.js';
import { blueAbi } from '@morpho-org/blue-sdk-viem';
import { getChainAddresses } from '@morpho-org/blue-sdk';
import { chainId } from '../../config/chains.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Unwind all leveraged positions for a wallet.
 *
 * @param {Object} opts
 * @param {string} opts.chain
 * @param {import('ethers').Wallet} opts.wallet - signing wallet (with provider attached)
 * @param {string} opts.token0 - token0 address
 * @param {string} opts.token1 - token1 address
 * @param {number} opts.walletIndex
 * @param {import('ethers').Wallet} [opts.fundingSigner] - optional signer to top up small shortfalls
 * @returns {Promise<{ unwound: boolean, error?: string }>}
 */
export async function unwindLeveragedPositions({ chain, wallet, token0, token1, walletIndex, fundingSigner }) {
  const label = `[PositionUnwinder] wallet=${walletIndex} chain=${chain}`;

  // 1. Resolve flash loan executor address
  const flashLoanExecutorAddr = getFlashLoanExecutorAddress(chain, walletIndex);
  if (!flashLoanExecutorAddr) {
    console.warn(`${label} No FlashLoanExecutor address configured, skipping unwind`);
    return { unwound: false, error: 'No FlashLoanExecutor address configured' };
  }

  try {
    // 2. Create TokenService
    const tokenService = await TokenService.create(token0, token1, wallet);
    console.log(`${label} TokenService created: ${tokenService.toString()}`);

    // 3. Build LendingProviderManager (discovers all providers, fetches positions)
    // Pass executorAddress so Fluid providers detect executor-owned positions during initial fetch
    const manager = await LendingProviderManager.build({
      chain,
      tokenService,
      signingWallet: wallet,
      userAddress: wallet.address,
      executorAddress: flashLoanExecutorAddr,
      safetyMarginPercent: 5,
      roundingMarginPercent: 1,
      targetNumTrades: 1,
    });

    // 4. Pre-approve flash loan (credit delegation, aToken, Morpho auth)
    const aavePoolAddress = address[chain]?.aave?.poolProxy;
    if (!aavePoolAddress) {
      console.warn(`${label} No Aave pool address for chain ${chain}, skipping Aave approvals`);
    }

    if (aavePoolAddress) {
      await preApproveFlashLoan({
        executorAddress: flashLoanExecutorAddr,
        wallet,
        chain,
        token0Address: token0,
        token1Address: token1,
        aavePoolAddress,
        lendingProviderManager: manager,
      });
    }

    // 5. Find providers with leveraged positions
    const nonZeroProviders = manager.getNonZeroProviders({ userAddress: wallet.address });
    const leveragedProviders = [];

    for (const prov of nonZeroProviders) {
      let pos;
      try {
        pos = prov.readPosition();
      } catch {
        continue;
      }

      // Check for leverage: collateral on one token AND debt on the other
      const t0Coll = Number(pos.token0?.collateral || 0);
      const t0Debt = Number(pos.token0?.debt || 0);
      const t1Coll = Number(pos.token1?.collateral || 0);
      const t1Debt = Number(pos.token1?.debt || 0);

      if (t0Coll > 0 && t1Debt > 0) {
        leveragedProviders.push({ provider: prov, collateralSlot: 'token0' });
      } else if (t1Coll > 0 && t0Debt > 0) {
        leveragedProviders.push({ provider: prov, collateralSlot: 'token1' });
      }
    }

    if (leveragedProviders.length === 0) {
      console.log(`${label} No leveraged positions found`);
      return { unwound: false };
    }

    console.log(`${label} Found ${leveragedProviders.length} leveraged position(s) to unwind`);

    // 6. Unwind each leveraged position
    let unwoundCount = 0;
    for (const { provider: _prov, collateralSlot } of leveragedProviders) {
      console.log(`${label} Unwinding: collateralSlot=${collateralSlot}`);

      try {
        // Re-fetch position data before each deleverage (state may have changed)
        manager.invalidateAllCaches();
        const allProviders = Object.values(manager.providerMap);
        await fetchPosition({
          tokenService,
          userAddress: wallet.address,
          providers: allProviders,
          signer: wallet,
        });

        // Try direct repay for Aave if wallet has enough of the borrow token
        const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
        const provPos = _prov.readPosition();
        const debtWei = BigInt(provPos[debtSlot].debtWei || '0');

        if (debtWei > 0n && _prov.protocol === 'aave') {
          const walletPos = tokenService.readPosition({ userAddress: wallet.address });
          let walletWei = BigInt(walletPos[debtSlot].walletWei || '0');

          // Top up small shortfalls (e.g., interest accrual) via funding wallet or micro-swap
          if (walletWei < debtWei && fundingSigner) {
            const shortfall = debtWei - walletWei;
            const shortfallPct = Number(shortfall * 10000n / debtWei); // basis points
            if (shortfallPct <= 100) { // within 1% — likely interest accrual
              const debtTokenAddr = tokenService.get(debtSlot).address;
              const debtSymbol = tokenService.get(debtSlot).symbol;

              // Try 1: Direct top-up if funding wallet has the debt token
              const erc20Abi = ['function transfer(address, uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)'];
              const fundingDebtContract = new ethers.Contract(debtTokenAddr, erc20Abi, fundingSigner);
              const fundingDebtBal = await fundingDebtContract.balanceOf(fundingSigner.address);
              if (fundingDebtBal >= shortfall) {
                console.log(`${label} Topping up ${shortfall} wei ${debtSymbol} from funding wallet`);
                const topUpTx = await fundingDebtContract.transfer(wallet.address, shortfall);
                await topUpTx.wait();
                walletWei += shortfall;
                console.log(`${label} Top-up confirmed, wallet now has ${walletWei} wei ${debtSymbol}`);
              } else {
                // Try 2: Send collateral token from funding wallet, swap → debt token via Uniswap V3
                const collTokenAddr = tokenService.get(collateralSlot).address;
                const collSymbol = tokenService.get(collateralSlot).symbol;
                const acquireAmount = shortfall * 3n; // 3x buffer for interest accrual between blocks
                const inputMax = acquireAmount * 2n;
                const fundingCollContract = new ethers.Contract(collTokenAddr, erc20Abi, fundingSigner);
                const fundingCollBal = await fundingCollContract.balanceOf(fundingSigner.address);

                if (fundingCollBal >= inputMax) {
                  console.log(`${label} Funding wallet lacks ${debtSymbol}; sending ${inputMax} wei ${collSymbol} for micro-swap`);
                  const sendTx = await fundingCollContract.transfer(wallet.address, inputMax);
                  await sendTx.wait();

                  const SWAP_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
                  const routerAbi = ['function exactOutputSingle(tuple(address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96)) external payable returns (uint256)'];
                  const router = new ethers.Contract(SWAP_ROUTER, routerAbi, wallet);
                  const walletCollContract = new ethers.Contract(collTokenAddr, erc20Abi, wallet);
                  await walletCollContract.approve(SWAP_ROUTER, inputMax);

                  let swapped = false;
                  for (const fee of [100, 500, 3000]) {
                    try {
                      const swapTx = await router.exactOutputSingle({
                        tokenIn: collTokenAddr,
                        tokenOut: debtTokenAddr,
                        fee,
                        recipient: wallet.address,
                        deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
                        amountOut: acquireAmount,
                        amountInMaximum: inputMax,
                        sqrtPriceLimitX96: 0n,
                      });
                      await swapTx.wait();
                      swapped = true;
                      walletWei += acquireAmount;
                      console.log(`${label} Micro-swap confirmed: ${acquireAmount} wei ${debtSymbol} via Uni V3 fee=${fee}`);
                      break;
                    } catch {
                      // try next fee tier
                    }
                  }
                  if (!swapped) {
                    console.warn(`${label} Micro-swap failed for all fee tiers, falling through to flash loan`);
                  }
                }
              }
            }
          }

          if (walletWei >= debtWei) {
            const debtTokenContract = tokenService.getContract(debtSlot);
            const collTokenContract = tokenService.getContract(collateralSlot);
            const pool = _prov.contracts.pool;
            const debtSymbol = tokenService.get(debtSlot).symbol;
            const collSymbol = tokenService.get(collateralSlot).symbol;
            const debtDecimals = tokenService.get(debtSlot).decimals;
            const collDecimals = tokenService.get(collateralSlot).decimals;

            console.log(`${label} Attempting direct repay: wallet has enough ${debtSymbol} to cover debt`);

            await aaveRepay({
              signingRepayTokenContract: debtTokenContract,
              signingAavePool: pool,
              amount: 'max',
              assetDecimals: debtDecimals,
              priceUsd: 0,
              tokenSymbol: debtSymbol,
              approve: true,
              estimateGas: false,
            });
            console.log(`${label} Direct repay confirmed for ${debtSymbol}`);

            await aaveWithdraw({
              withdrawTokenContract: collTokenContract,
              signingAavePool: pool,
              amount: 'max',
              assetDecimals: collDecimals,
              priceUsd: 0,
              tokenSymbol: collSymbol,
              estimateGas: false,
            });
            console.log(`${label} Direct withdraw confirmed for ${collSymbol}`);

            unwoundCount++;
            console.log(`${label} Successfully unwound collateralSlot=${collateralSlot} via direct repay`);
            continue;
          }
        }

        // Per-provider pre-approval for CompoundV3/Euler/Fluid before flash loan deleverage
        if (_prov.protocol === 'compoundV3' && _prov.cometAddress) {
          const COMET_ALLOW_ABI = [
            'function isAllowed(address owner, address manager) view returns (bool)',
            'function allow(address manager, bool isAllowed_) external',
          ];
          const cometContract = new ethers.Contract(_prov.cometAddress, COMET_ALLOW_ABI, wallet);
          const isAllowed = await cometContract.isAllowed(wallet.address, flashLoanExecutorAddr);
          if (!isAllowed) {
            console.log(`${label} Allowing executor on Compound V3 comet ${_prov.cometAddress}...`);
            const tx = await cometContract.allow(flashLoanExecutorAddr, true);
            await tx.wait();
            console.log(`${label} Compound V3 executor allowed`);
          }
        } else if (_prov.protocol === 'euler') {
          const EVC_ABI = [
            'function isAccountOperatorAuthorized(address account, address operator) view returns (bool)',
            'function setAccountOperator(address account, address operator, bool authorized) external',
          ];
          const EVC_ADDRESS = '0x0C9a3dd6b8F28529d72d7f9cE918D493519EE383';
          const evc = new ethers.Contract(EVC_ADDRESS, EVC_ABI, wallet);
          const isAuthorized = await evc.isAccountOperatorAuthorized(wallet.address, flashLoanExecutorAddr);
          if (!isAuthorized) {
            console.log(`${label} Setting executor as EVC account operator...`);
            const tx = await evc.setAccountOperator(wallet.address, flashLoanExecutorAddr, true);
            await tx.wait();
            console.log(`${label} Euler EVC account operator set`);
          }
        } else if (_prov.protocol === 'fluid' && _prov.vaultAddress) {
          const FLUID_VAULT_AUTH_ABI = [
            'function isAuth(address user) view returns (bool)',
            'function updateAuth(address auth_, bool isAuth_) external',
          ];
          const fluidVault = new ethers.Contract(_prov.vaultAddress, FLUID_VAULT_AUTH_ABI, wallet);
          try {
            const isAuth = await fluidVault.isAuth(flashLoanExecutorAddr);
            if (!isAuth) {
              console.log(`${label} Authorizing executor on Fluid vault ${_prov.vaultAddress}...`);
              const tx = await fluidVault.updateAuth(flashLoanExecutorAddr, true);
              await tx.wait();
              console.log(`${label} Fluid vault executor authorized`);
            }
          } catch (err) {
            console.warn(`${label} Fluid vault auth check failed (${err.message}). Skipping — verify ABI.`);
          }
        }

        // Override bestBorrow to match the actual provider holding the position,
        // so detectLendingProtocol in flashLoanDeleverage targets the correct protocol.
        const origBestBorrow = manager.bestMarkets.bestBorrow[debtSlot];
        manager.bestMarkets.bestBorrow[debtSlot] = {
          id: _prov.id,
          tradingLtv: _prov.getTradingLtv?.(collateralSlot) ?? _prov.tokenTradingLTV ?? 0.7,
          targetLtv: _prov.getTargetLtv?.(collateralSlot) ?? _prov.tokenTargetLTV ?? 0.8,
        };

        await flashLoanDeleverage({
          collateralSlot,
          tokenService,
          lendingProviderManager: manager,
          signingWallet: wallet,
          chain,
          flashLoanExecutorAddress: flashLoanExecutorAddr,
          signalPrice: 0,
          signal: 'PREPARE_WALLET',
          slippageMethod: 'fixed',
          meanPrice: null,
          executionSignalBpsDiff: null,
          thresholdMethod: 'bps',
          estimateGas: false,
          signalBps: 0,
          signalThresholdPrice: null,
          action: collateralSlot === 'token0' ? 'CLOSE_LONG_TOKEN0' : 'CLOSE_LONG_TOKEN1',
          forceFlashLoanProvider: null,
          gasFetchPromise: null,
          poolAddress: null,
          nativeTokenPriceUsdPromise: null,
          quoteNetGas: false,
          pairIndex: null,
        });

        manager.bestMarkets.bestBorrow[debtSlot] = origBestBorrow;

        unwoundCount++;
        console.log(`${label} Successfully unwound collateralSlot=${collateralSlot}`);
      } catch (err) {
        console.error(`${label} Failed to unwind collateralSlot=${collateralSlot}: ${err.message}`);
        return {
          unwound: unwoundCount > 0,
          error: `Failed to unwind ${collateralSlot}: ${err.message}`,
        };
      }
    }

    console.log(`${label} Unwind complete: ${unwoundCount}/${leveragedProviders.length} positions unwound`);
    return { unwound: true };
  } catch (err) {
    console.error(`${label} Unwind failed: ${err.message}`);
    return { unwound: false, error: err.message };
  }
}

// ── Supply position withdrawal ──

/**
 * Load Morpho market data from the latest discovery snapshot (same as walletScanner).
 * Returns a Map of marketId → market object (includes marketParams).
 */
function loadMorphoMarketsMap(chain) {
  const rawDir = path.join(__dirname, '..', '..', 'discovery', 'snapshots', 'raw');
  try {
    const files = fs.readdirSync(rawDir)
      .filter(f => f.startsWith(`${chain}_morpho_`) && !f.includes('flash'))
      .sort()
      .reverse();
    if (files.length === 0) return new Map();
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, files[0])));
    const markets = (Array.isArray(raw) ? raw : raw.markets || []).filter(m => m.marketId);
    const map = new Map();
    for (const m of markets) map.set(m.marketId, m);
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Withdraw supply-only positions (no debt) back to wallet.
 *
 * Handles three cases:
 *   1. Aave supply: collateral > 0, debt === 0 → Pool.withdraw(asset, max, wallet)
 *   2. Morpho Blue collateral: collateral > 0, borrowShares === 0 → withdrawCollateral()
 *   3. Morpho Blue supply shares: supplyShares > 0, borrowShares === 0 → withdraw() by shares
 *
 * @param {Object} opts
 * @param {string} opts.chain
 * @param {import('ethers').Provider} opts.provider
 * @param {import('ethers').Wallet} opts.signer - signing wallet
 * @param {Object} opts.result - scan result for this wallet (from walletScanner)
 * @param {boolean} opts.dryRun
 * @param {number} opts.walletIndex - for logging
 * @returns {Promise<{ withdrawn: number, errors: string[] }>}
 */
export async function withdrawSupplyPositions({ chain, provider, signer, result, dryRun, walletIndex }) {
  const label = `[SupplyWithdraw] wallet=${walletIndex} chain=${chain}`;
  let withdrawn = 0;
  const errors = [];

  // ── Aave supply-only positions ──

  const aaveSupplyPositions = (result.aavePositions || []).filter(
    pos => pos.collateral > 0n && pos.debt === 0n
  );

  if (aaveSupplyPositions.length > 0) {
    const aavePoolAddress = address[chain]?.aave?.poolProxy;
    if (!aavePoolAddress) {
      console.warn(`${label} No Aave pool address for ${chain}, skipping Aave supply withdrawal`);
    } else {
      const aavePool = new ethers.Contract(aavePoolAddress, aavePoolProxyImplAbi, signer);

      for (const pos of aaveSupplyPositions) {
        const decimals = result.tokenBalances[pos.symbol]?.decimals ?? 18;
        const collFormatted = ethers.formatUnits(pos.collateral, decimals);
        console.log(`${label} Aave supply: ${pos.symbol} collateral=${collFormatted}`);

        if (dryRun) {
          console.log(`${label} [DRY RUN] Would withdraw ${collFormatted} ${pos.symbol} from Aave`);
          withdrawn++;
          continue;
        }

        try {
          // withdraw(asset, amount, to) — use MaxUint256 for full withdrawal
          const tx = await aavePool.withdraw(pos.reserve, ethers.MaxUint256, signer.address);
          console.log(`${label} Aave withdraw tx sent: ${tx.hash}`);
          const receipt = await tx.wait();
          console.log(`${label} Aave withdraw confirmed block=${receipt.blockNumber} ${pos.symbol}`);
          withdrawn++;
        } catch (err) {
          const msg = `Aave withdraw ${pos.symbol} failed: ${err.message}`;
          console.error(`${label} ${msg}`);
          errors.push(msg);
        }
      }
    }
  }

  // ── Morpho Blue supply-only positions ──

  const morphoSupplyPositions = (result.morphoPositions || []).filter(
    pos => (pos.collateral > 0n || pos.supplyShares > 0n) && pos.borrowShares === 0n
  );

  if (morphoSupplyPositions.length > 0) {
    // Load morpho market snapshot data to get marketParams
    const morphoMarketsMap = loadMorphoMarketsMap(chain);

    // Get Morpho Blue contract address from SDK
    const morphoAddress = getChainAddresses(chainId[chain]).morpho;
    const morphoBlue = new ethers.Contract(morphoAddress, blueAbi, signer);

    for (const pos of morphoSupplyPositions) {
      const market = morphoMarketsMap.get(pos.marketId);
      if (!market || !market.marketParams) {
        const msg = `Morpho market ${pos.marketId.slice(0, 14)} not found in snapshot, skipping`;
        console.warn(`${label} ${msg}`);
        errors.push(msg);
        continue;
      }

      const mp = market.marketParams;
      // ethers needs lltv as BigInt
      const marketParams = {
        loanToken: mp.loanToken,
        collateralToken: mp.collateralToken,
        oracle: mp.oracle,
        irm: mp.irm,
        lltv: BigInt(mp.lltv),
      };

      // Case A: collateral > 0 → withdrawCollateral
      if (pos.collateral > 0n) {
        const collFormatted = ethers.formatUnits(pos.collateral, pos.collDecimals);
        console.log(`${label} Morpho collateral: ${pos.collSymbol || 'unknown'} amount=${collFormatted} market=${pos.marketId.slice(0, 14)}`);

        if (dryRun) {
          console.log(`${label} [DRY RUN] Would withdrawCollateral ${collFormatted} ${pos.collSymbol || ''} from Morpho`);
        } else {
          try {
            const tx = await morphoBlue.withdrawCollateral(
              marketParams,
              pos.collateral,         // full amount
              signer.address,         // onBehalf
              signer.address,         // receiver
            );
            console.log(`${label} Morpho withdrawCollateral tx sent: ${tx.hash}`);
            const receipt = await tx.wait();
            console.log(`${label} Morpho withdrawCollateral confirmed block=${receipt.blockNumber} ${pos.collSymbol || ''}`);
          } catch (err) {
            const msg = `Morpho withdrawCollateral ${pos.collSymbol || pos.marketId.slice(0, 14)} failed: ${err.message}`;
            console.error(`${label} ${msg}`);
            errors.push(msg);
          }
        }
        withdrawn++;
      }

      // Case B: supplyShares > 0 → withdraw (lending supply in the market)
      if (pos.supplyShares > 0n) {
        const sharesFormatted = ethers.formatUnits(pos.supplyShares, 18); // shares are always 18 decimals
        console.log(`${label} Morpho supply shares: ${pos.loanSymbol || 'unknown'} shares=${sharesFormatted} market=${pos.marketId.slice(0, 14)}`);

        if (dryRun) {
          console.log(`${label} [DRY RUN] Would withdraw supply shares (${sharesFormatted}) for ${pos.loanSymbol || ''} from Morpho`);
        } else {
          try {
            // withdraw(marketParams, assets=0, shares=supplyShares, onBehalf, receiver)
            const tx = await morphoBlue.withdraw(
              marketParams,
              0n,                     // assets = 0 (withdraw by shares)
              pos.supplyShares,       // shares = full amount
              signer.address,         // onBehalf
              signer.address,         // receiver
            );
            console.log(`${label} Morpho withdraw tx sent: ${tx.hash}`);
            const receipt = await tx.wait();
            console.log(`${label} Morpho withdraw confirmed block=${receipt.blockNumber} ${pos.loanSymbol || ''}`);
          } catch (err) {
            const msg = `Morpho withdraw supply ${pos.loanSymbol || pos.marketId.slice(0, 14)} failed: ${err.message}`;
            console.error(`${label} ${msg}`);
            errors.push(msg);
          }
        }
        withdrawn++;
      }
    }
  }

  // ── MetaMorpho vault (ERC4626) supply positions ──
  // These are earning vault deposits (not Morpho Blue markets).
  // Scan all vaults for this chain's tokens and redeem any non-zero balanceOf.

  if (result.vaultPositions && result.vaultPositions.length > 0) {
    const vaultAbi = [
      'function balanceOf(address) view returns (uint256)',
      'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
      'function symbol() view returns (string)',
    ];

    for (const vp of result.vaultPositions) {
      if (vp.shares <= 0n) continue;

      console.log(`${label} MetaMorpho vault: ${vp.symbol} shares=${vp.shares} at ${vp.address.slice(0, 10)}`);

      if (dryRun) {
        console.log(`${label} [DRY RUN] Would redeem ${vp.shares} shares from vault ${vp.symbol}`);
        withdrawn++;
        continue;
      }

      try {
        const vaultContract = new ethers.Contract(vp.address, vaultAbi, signer);
        const tx = await vaultContract.redeem(vp.shares, signer.address, signer.address);
        console.log(`${label} Vault redeem tx sent: ${tx.hash}`);
        const receipt = await tx.wait();
        console.log(`${label} Vault redeem confirmed block=${receipt.blockNumber} ${vp.symbol}`);
        withdrawn++;
      } catch (err) {
        const msg = `Vault redeem ${vp.symbol} (${vp.address.slice(0, 10)}) failed: ${err.message}`;
        console.error(`${label} ${msg}`);
        errors.push(msg);
      }
    }
  }

  // ── CompoundV3 supply-only positions ──

  const compV3SupplyPositions = (result.compoundV3Positions || []).filter(
    pos => pos.borrow === 0n && pos.collaterals && pos.collaterals.length > 0
  );

  if (compV3SupplyPositions.length > 0) {
    const cometWithdrawAbi = ['function withdraw(address asset, uint256 amount) external'];

    for (const pos of compV3SupplyPositions) {
      for (const coll of pos.collaterals) {
        if (coll.balance <= 0n) continue;

        const collFormatted = ethers.formatUnits(coll.balance, coll.decimals ?? 18);
        console.log(`${label} CompoundV3 supply: ${coll.symbol ?? 'unknown'} balance=${collFormatted} comet=${pos.cometAddress.slice(0, 10)}`);

        if (dryRun) {
          console.log(`${label} [DRY RUN] Would withdraw ${collFormatted} ${coll.symbol ?? ''} from CompoundV3`);
          withdrawn++;
          continue;
        }

        try {
          const comet = new ethers.Contract(pos.cometAddress, cometWithdrawAbi, signer);
          const tx = await comet.withdraw(coll.address, coll.balance);
          console.log(`${label} CompoundV3 withdraw tx sent: ${tx.hash}`);
          const receipt = await tx.wait();
          console.log(`${label} CompoundV3 withdraw confirmed block=${receipt.blockNumber} ${coll.symbol ?? ''}`);
          withdrawn++;
        } catch (err) {
          const msg = `CompoundV3 withdraw ${coll.symbol ?? coll.address?.slice(0, 10)} failed: ${err.message}`;
          console.error(`${label} ${msg}`);
          errors.push(msg);
        }
      }
    }
  }

  // ── Euler V2 supply-only positions ──

  const eulerSupplyPositions = (result.eulerPositions || []).filter(
    pos => pos.debt === 0n && pos.collateral > 0n
  );

  if (eulerSupplyPositions.length > 0) {
    const eVaultAbi = [
      'function balanceOf(address) view returns (uint256)',
      'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
    ];

    for (const pos of eulerSupplyPositions) {
      const collFormatted = ethers.formatUnits(pos.collateral, pos.collDecimals ?? 18);
      console.log(`${label} Euler supply: ${pos.collSymbol ?? 'unknown'} collateral=${collFormatted} vault=${pos.collateralVault?.slice(0, 10)}`);

      if (dryRun) {
        console.log(`${label} [DRY RUN] Would redeem Euler vault shares for ${collFormatted} ${pos.collSymbol ?? ''}`);
        withdrawn++;
        continue;
      }

      try {
        const eVault = new ethers.Contract(pos.collateralVault, eVaultAbi, signer);
        const shares = await eVault.balanceOf(signer.address);
        if (shares > 0n) {
          const tx = await eVault.redeem(shares, signer.address, signer.address);
          console.log(`${label} Euler redeem tx sent: ${tx.hash}`);
          const receipt = await tx.wait();
          console.log(`${label} Euler redeem confirmed block=${receipt.blockNumber} ${pos.collSymbol ?? ''}`);
          withdrawn++;
        } else {
          console.log(`${label} Euler vault shares already 0, skipping`);
        }
      } catch (err) {
        const msg = `Euler redeem ${pos.collSymbol ?? pos.collateralVault?.slice(0, 10)} failed: ${err.message}`;
        console.error(`${label} ${msg}`);
        errors.push(msg);
      }
    }
  }

  // ── Fluid supply-only positions ──

  const fluidSupplyPositions = (result.fluidPositions || []).filter(
    pos => pos.borrow === 0n && pos.supply > 0n
  );

  if (fluidSupplyPositions.length > 0) {
    const fluidVaultAbi = [
      'function operate(uint256 nftId_, int256 newCol_, int256 newDebt_, address to_) external payable returns (uint256, int256, int256)',
    ];

    for (const pos of fluidSupplyPositions) {
      if (!pos.nftId || pos.nftId === 0n) {
        console.warn(`${label} Fluid position at ${pos.vaultAddress?.slice(0, 10)} has no nftId, skipping`);
        continue;
      }

      const supplyFormatted = ethers.formatUnits(pos.supply, pos.collDecimals ?? 18);
      console.log(`${label} Fluid supply: ${pos.collSymbol ?? 'unknown'} supply=${supplyFormatted} vault=${pos.vaultAddress?.slice(0, 10)} nftId=${pos.nftId}`);

      if (dryRun) {
        console.log(`${label} [DRY RUN] Would withdraw ${supplyFormatted} ${pos.collSymbol ?? ''} from Fluid vault`);
        withdrawn++;
        continue;
      }

      try {
        const vault = new ethers.Contract(pos.vaultAddress, fluidVaultAbi, signer);
        const negSupply = -pos.supply;
        const tx = await vault.operate(pos.nftId, negSupply, 0n, signer.address);
        console.log(`${label} Fluid withdraw tx sent: ${tx.hash}`);
        const receipt = await tx.wait();
        console.log(`${label} Fluid withdraw confirmed block=${receipt.blockNumber} ${pos.collSymbol ?? ''}`);
        withdrawn++;
      } catch (err) {
        const msg = `Fluid withdraw ${pos.collSymbol ?? pos.vaultAddress?.slice(0, 10)} failed: ${err.message}`;
        console.error(`${label} ${msg}`);
        errors.push(msg);
      }
    }
  }

  if (withdrawn === 0 && errors.length === 0) {
    console.log(`${label} No supply-only positions to withdraw`);
  } else {
    console.log(`${label} Supply withdrawal complete: ${withdrawn} position(s), ${errors.length} error(s)`);
  }

  return { withdrawn, errors };
}
