// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// Balancer V2 Vault interface for flash loans
interface IBalancerVault {
    function flashLoan(
        address recipient,
        address[] memory tokens,
        uint256[] memory amounts,
        bytes memory userData
    ) external;
}

// Aave V3 Pool interface
interface IAavePool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external;
    function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) external returns (uint256);
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function getReserveData(address asset) external view returns (
        uint256 configuration,
        uint128 liquidityIndex,
        uint128 currentLiquidityRate,
        uint128 variableBorrowIndex,
        uint128 currentVariableBorrowRate,
        uint128 currentStableBorrowRate,
        uint40 lastUpdateTimestamp,
        uint16 id,
        address aTokenAddress,
        address stableDebtTokenAddress,
        address variableDebtTokenAddress,
        address interestRateStrategyAddress,
        uint128 accruedToTreasury,
        uint128 unbacked,
        uint128 isolationModeTotalDebt
    );
}

// Morpho Blue interface (simplified)
interface IMorphoBlue {
    struct MarketParams {
        address loanToken;
        address collateralToken;
        address oracle;
        address irm;
        uint256 lltv;
    }

    function supply(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        bytes memory data
    ) external returns (uint256, uint256);

    function supplyCollateral(
        MarketParams memory marketParams,
        uint256 assets,
        address onBehalfOf,
        bytes memory data
    ) external;

    function borrow(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        address receiver
    ) external returns (uint256, uint256);

    function repay(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        bytes memory data
    ) external returns (uint256, uint256);

    function withdraw(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        address receiver
    ) external returns (uint256, uint256);

    function withdrawCollateral(
        MarketParams memory marketParams,
        uint256 assets,
        address onBehalfOf,
        address receiver
    ) external;

    function flashLoan(address token, uint256 assets, bytes calldata data) external;

    function position(bytes32 id, address user) external view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);

    function idToMarketParams(bytes32 id) external view returns (MarketParams memory);
}

// ERC4626 vault interface (for Morpho Earn vaults)
interface IERC4626 {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function balanceOf(address owner) external view returns (uint256);
    function asset() external view returns (address);
}

// Compound V3 Comet interface
interface IComet {
    function supply(address asset, uint amount) external;
    function withdraw(address asset, uint amount) external;
    function supplyTo(address dst, address asset, uint amount) external;
    function withdrawFrom(address src, address dst, address asset, uint amount) external;
    function borrowBalanceOf(address account) external view returns (uint256);
    function userCollateral(address account, address asset) external view returns (uint128 balance, uint128 _reserved);
}

// Euler V2 interfaces
interface IEVC {
    function call(address targetContract, address onBehalfOfAccount, uint256 value, bytes calldata data) external payable returns (bytes memory);
}

interface IEVault {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares);
    function borrow(uint256 assets, address receiver) external returns (uint256);
    function repay(uint256 assets, address receiver) external returns (uint256);
    function skim(uint256 amount, address receiver) external returns (uint256);
    function debtOf(address account) external view returns (uint256);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function maxWithdraw(address owner) external view returns (uint256);
    function asset() external view returns (address);
}

// WETH interface for wrapping native ETH
interface IWETH {
    function deposit() external payable;
    function withdraw(uint256 wad) external;
}

// Fluid Vault interface
interface IFluidVault {
    function operate(
        uint256 nftId,
        int256 newCol,
        int256 newDebt,
        address to
    ) external payable returns (uint256 nftId_, int256 colShares_, int256 debtShares_);
}

// Callback interfaces
interface IMorphoFlashLoanCallback {
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external;
}

interface IFlashLoanRecipient {
    function receiveFlashLoan(
        IERC20[] memory tokens,
        uint256[] memory amounts,
        uint256[] memory feeAmounts,
        bytes memory userData
    ) external;
}

/**
 * @title FlashLoanExecutor
 * @notice Executes atomic leverage/deleverage operations using flash loans
 * @dev Supports:
 *      - Balancer (0% fee) and Morpho (0% fee) flash loan providers
 *      - Aave and Morpho as lending protocols
 *      - Dual user contributions (debt token before swap AND collateral token after swap)
 *
 * Leverage flow:
 *   1. Flash loan debt token
 *   2. Add debt contribution to swap input (if any)
 *   3. Swap all debt tokens → collateral tokens
 *   4. Add collateral contribution to deposit (if any)
 *   5. Deposit all collateral
 *   6. Borrow debt token to repay flash loan
 *
 * Deleverage scenarios:
 *   D: User contributes debtToken → repay debt → withdraw → swap → add contribution → repay flash loan
 *   E: User contributes collateralToken → repay debt → withdraw → add to swap → repay flash loan
 *   F: No contribution → repay debt → withdraw → swap → repay flash loan
 */
contract FlashLoanExecutor is IFlashLoanRecipient, IMorphoFlashLoanCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // Enums
    enum FlashLoanProvider { BALANCER, MORPHO }
    enum LendingProtocol { AAVE, MORPHO, COMPOUND_V3, EULER, FLUID }
    enum SupplyProtocol { MORPHO_VAULT, AAVE }  // For combined operations: vault (ERC4626) or direct Aave supply
    enum Operation { LEVERAGE, DELEVERAGE, WITHDRAW_AND_LEVERAGE, DELEVERAGE_AND_SUPPLY }

    // Immutable addresses
    address public immutable owner;
    IBalancerVault public immutable balancerVault;

    // Configurable addresses
    IAavePool public aavePool;
    IMorphoBlue public morphoBlue;

    // New protocol addresses (configurable)
    address public evc;  // Euler Vault Connector — used for all Euler operations

    // Flash loan callback guard — prevents external parties from triggering
    // receiveFlashLoan via balancerVault.flashLoan(thisContract, ..., maliciousData)
    bool private _flashLoanActive;

    // Accept native ETH — required for Fluid vaults that send borrowed ETH as native transfer
    receive() external payable {}

    /**
     * @notice Parameters for leverage operation
     * @param operation LEVERAGE or DELEVERAGE
     * @param lendingProtocol AAVE or MORPHO
     * @param flashLoanToken Token to flash loan (and repay)
     * @param flashLoanAmount Amount to flash loan
     * @param collateralToken Token to use as collateral
     * @param debtContributionAmount User's debt token contribution (added before swap, 0 if none)
     * @param collateralContributionAmount User's collateral token contribution (added after swap, 0 if none)
     * @param minSwapOutput Minimum swap output (slippage protection)
     * @param swapTarget DEX aggregator router (contract to call)
     * @param approvalTarget Token approval target (may differ from swapTarget, e.g., ParaSwap tokenTransferProxy)
     * @param swapCalldata Pre-computed swap calldata
     * @param borrowAmount Amount to borrow (can differ from flashLoanAmount)
     * @param lendingExtraData Extra data for lending protocol (e.g., Morpho market params)
     */
    struct LeverageParams {
        Operation operation;
        LendingProtocol lendingProtocol;
        address flashLoanToken;
        uint256 flashLoanAmount;
        address collateralToken;
        uint256 debtContributionAmount;
        uint256 collateralContributionAmount;
        uint256 minSwapOutput;
        address swapTarget;
        address approvalTarget;
        bytes swapCalldata;
        uint256 borrowAmount;
        bytes lendingExtraData;
        // For combined operations (WITHDRAW_AND_LEVERAGE, DELEVERAGE_AND_SUPPLY)
        SupplyProtocol supplyProtocol;  // MORPHO_VAULT or AAVE
        address supplyAddress;          // Vault address (Morpho) or underlying asset address (Aave)
    }

    // Events
    event LeverageExecuted(
        address indexed user,
        address flashLoanToken,
        address collateralToken,
        uint256 flashLoanAmount,
        uint256 debtContribution,
        uint256 collateralContribution,
        uint256 collateralDeposited,
        uint256 amountBorrowed
    );

    event DeleverageExecuted(
        address indexed user,
        address debtToken,
        address collateralToken,
        uint256 flashLoanAmount,
        uint256 debtRepaid,
        uint256 collateralWithdrawn,
        uint256 returnedToUser
    );

    // Errors
    error OnlyOwner();
    error InvalidFlashLoanCaller();
    error FlashLoanNotInitiated();
    error SwapFailed();
    error InsufficientOutput(uint256 received, uint256 minimum);
    error InvalidOperation();
    error InsufficientBorrowForRepayment(uint256 borrowed, uint256 needed);
    error InvalidContributionToken(address provided, address expected);

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    constructor(
        address _balancerVault,
        address _aavePool,
        address _morphoBlue,
        address _evc
    ) {
        owner = msg.sender;
        balancerVault = IBalancerVault(_balancerVault);
        aavePool = IAavePool(_aavePool);
        morphoBlue = IMorphoBlue(_morphoBlue);
        evc = _evc;
    }

    // ============================================================
    // ADMIN FUNCTIONS
    // ============================================================

    function setAavePool(address _aavePool) external onlyOwner {
        aavePool = IAavePool(_aavePool);
    }

    function setMorphoBlue(address _morphoBlue) external onlyOwner {
        morphoBlue = IMorphoBlue(_morphoBlue);
    }

    function setEvc(address _evc) external onlyOwner {
        evc = _evc;
    }

    function rescueTokens(address token, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(owner, amount);
    }

    /// @notice Execute an arbitrary call from the executor (owner only).
    /// Used for rescuing stuck NFTs, revoking approvals, or other admin operations.
    function execute(address target, bytes calldata data) external onlyOwner nonReentrant returns (bytes memory) {
        (bool success, bytes memory result) = target.call(data);
        require(success, "Execute failed");
        return result;
    }

    // ============================================================
    // LEVERAGE ENTRY POINTS
    // ============================================================

    /**
     * @notice Execute leverage using Balancer flash loan (0% fee)
     * @param debtContributionAmount User's debt token contribution (added before swap, 0 if none)
     * @param collateralContributionAmount User's collateral token contribution (added after swap, 0 if none)
     * @param flashLoanToken Token to flash loan (and borrow from lending protocol)
     * @param flashLoanAmount Amount to flash loan (= amount to borrow, since 0% fee)
     * @param collateralToken Token to deposit as collateral
     * @param minSwapOutput Minimum swap output (slippage protection)
     * @param swapTarget DEX aggregator router (contract to call)
     * @param approvalTarget Token approval target (use swapTarget if same, or tokenTransferProxy for ParaSwap)
     * @param swapCalldata Pre-computed swap calldata
     * @param lendingProtocol AAVE (0) or MORPHO (1)
     * @param lendingExtraData Extra data for Morpho (market params)
     */
    function leverageWithBalancer(
        uint256 debtContributionAmount,
        uint256 collateralContributionAmount,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Pull user contributions if any
        if (debtContributionAmount > 0) {
            IERC20(flashLoanToken).safeTransferFrom(msg.sender, address(this), debtContributionAmount);
        }
        if (collateralContributionAmount > 0) {
            IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), collateralContributionAmount);
        }

        LeverageParams memory params = LeverageParams({
            operation: Operation.LEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: debtContributionAmount,
            collateralContributionAmount: collateralContributionAmount,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: 0, // Not used for leverage (borrow = flashLoanAmount)
            lendingExtraData: lendingExtraData,
            supplyProtocol: SupplyProtocol.MORPHO_VAULT, // Unused for regular leverage
            supplyAddress: address(0)
        });

        // Request flash loan from Balancer
        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

        _flashLoanActive = true;
        balancerVault.flashLoan(address(this), tokens, amounts, abi.encode(params));
    }

    /**
     * @notice Execute leverage using Morpho flash loan (0% fee)
     */
    function leverageWithMorpho(
        uint256 debtContributionAmount,
        uint256 collateralContributionAmount,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Pull user contributions if any
        if (debtContributionAmount > 0) {
            IERC20(flashLoanToken).safeTransferFrom(msg.sender, address(this), debtContributionAmount);
        }
        if (collateralContributionAmount > 0) {
            IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), collateralContributionAmount);
        }

        LeverageParams memory params = LeverageParams({
            operation: Operation.LEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: debtContributionAmount,
            collateralContributionAmount: collateralContributionAmount,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: 0, // Not used for leverage (borrow = flashLoanAmount)
            lendingExtraData: lendingExtraData,
            supplyProtocol: SupplyProtocol.MORPHO_VAULT, // Unused for regular leverage
            supplyAddress: address(0)
        });

        morphoBlue.flashLoan(flashLoanToken, flashLoanAmount, abi.encode(params));
    }

    // ============================================================
    // DELEVERAGE ENTRY POINTS
    // ============================================================

    /**
     * @notice Execute deleverage using Balancer flash loan (0% fee)
     * @param flashLoanToken Token to flash loan (debt token to repay)
     * @param flashLoanAmount Amount to flash loan (should include buffer for interest accrual)
     * @param collateralToken Token to withdraw
     * @param collateralAmount Amount of collateral to withdraw (type(uint256).max for all)
     * @param minSwapOutput Minimum swap output (to repay flash loan)
     * @param swapTarget DEX aggregator router (contract to call)
     * @param approvalTarget Token approval target (use swapTarget if same, or tokenTransferProxy for ParaSwap)
     * @param swapCalldata Pre-computed swap calldata
     * @param lendingProtocol AAVE (0) or MORPHO (1)
     * @param repayMaxDebt True to repay all debt (uses max semantics), false to repay flashLoanAmount
     * @param contributionToken User's contribution token for deleverage (address(0) if none)
     * @param contributionAmount User's contribution amount (0 if none)
     * @param addContributionAfterSwap For deleverage: True=add debt token after swap (D), False=add collateral to swap input (E)
     * @param lendingExtraData Extra data for Morpho (market params + borrowShares if repayMaxDebt)
     *
     * Deleverage Contribution Scenarios:
     *   D: User has debt token → contributes after swap → helps repay flash loan
     *   E: User has collateral token → contributes to swap input → more debt token output
     *   F: No contribution
     */
    function deleverageWithBalancer(
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 collateralAmount,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bool repayMaxDebt,
        address contributionToken,
        uint256 contributionAmount,
        bool addContributionAfterSwap,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Validate contribution token matches expected token based on scenario
        if (contributionToken != address(0) && contributionAmount > 0) {
            address expectedToken = addContributionAfterSwap ? flashLoanToken : collateralToken;
            if (contributionToken != expectedToken) {
                revert InvalidContributionToken(contributionToken, expectedToken);
            }
            IERC20(contributionToken).safeTransferFrom(msg.sender, address(this), contributionAmount);
        }

        // Map single contribution to dual contribution fields based on scenario
        // Scenario D (addContributionAfterSwap=true): debt token contribution → debtContributionAmount (used after swap)
        // Scenario E (addContributionAfterSwap=false): collateral token contribution → collateralContributionAmount (used before swap)
        uint256 debtContrib = addContributionAfterSwap ? contributionAmount : 0;
        uint256 collateralContrib = addContributionAfterSwap ? 0 : contributionAmount;

        LeverageParams memory params = LeverageParams({
            operation: Operation.DELEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: debtContrib,
            collateralContributionAmount: collateralContrib,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: collateralAmount, // Reuse for collateral withdrawal amount
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData),
            supplyProtocol: SupplyProtocol.MORPHO_VAULT, // Unused for regular deleverage
            supplyAddress: address(0)
        });

        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

        _flashLoanActive = true;
        balancerVault.flashLoan(address(this), tokens, amounts, abi.encode(params));
    }

    /**
     * @notice Execute deleverage using Morpho flash loan (0% fee)
     */
    function deleverageWithMorpho(
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 collateralAmount,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bool repayMaxDebt,
        address contributionToken,
        uint256 contributionAmount,
        bool addContributionAfterSwap,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Validate contribution token matches expected token based on scenario
        if (contributionToken != address(0) && contributionAmount > 0) {
            address expectedToken = addContributionAfterSwap ? flashLoanToken : collateralToken;
            if (contributionToken != expectedToken) {
                revert InvalidContributionToken(contributionToken, expectedToken);
            }
            IERC20(contributionToken).safeTransferFrom(msg.sender, address(this), contributionAmount);
        }

        // Map single contribution to dual contribution fields based on scenario
        uint256 debtContrib = addContributionAfterSwap ? contributionAmount : 0;
        uint256 collateralContrib = addContributionAfterSwap ? 0 : contributionAmount;

        LeverageParams memory params = LeverageParams({
            operation: Operation.DELEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: debtContrib,
            collateralContributionAmount: collateralContrib,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: collateralAmount,
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData),
            supplyProtocol: SupplyProtocol.MORPHO_VAULT, // Unused for regular deleverage
            supplyAddress: address(0)
        });

        morphoBlue.flashLoan(flashLoanToken, flashLoanAmount, abi.encode(params));
    }

    // ============================================================
    // COMBINED OPERATION ENTRY POINTS (withdraw+leverage, deleverage+supply)
    // ============================================================

    /**
     * @notice Atomically withdraw from supply position and execute leverage using Balancer flash loan
     * @param supplyProtocol MORPHO_VAULT or AAVE
     * @param supplyAddress Vault address (Morpho) or underlying asset (Aave)
     * @param walletDebtContribution Additional debt token contribution from wallet (0 if none)
     * @param walletCollateralContribution Additional collateral token contribution from wallet (0 if none)
     * @param flashLoanToken Token to flash loan (debt token)
     * @param flashLoanAmount Amount to flash loan
     * @param collateralToken Token to use as collateral
     * @param minSwapOutput Minimum swap output (slippage protection)
     * @param swapTarget DEX aggregator router
     * @param approvalTarget Token approval target
     * @param swapCalldata Pre-computed swap calldata
     * @param lendingProtocol AAVE or MORPHO for leverage position
     * @param lendingExtraData Extra data for lending protocol
     */
    function withdrawAndLeverageWithBalancer(
        SupplyProtocol supplyProtocol,
        address supplyAddress,
        uint256 walletDebtContribution,
        uint256 walletCollateralContribution,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Step 1: Pull wallet contributions if any
        if (walletDebtContribution > 0) {
            IERC20(flashLoanToken).safeTransferFrom(msg.sender, address(this), walletDebtContribution);
        }
        if (walletCollateralContribution > 0) {
            IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), walletCollateralContribution);
        }

        // Step 2: Withdraw from supply (handles both Morpho and Aave)
        (address withdrawnAsset, uint256 withdrawnAmount) = _withdrawFromSupply(supplyProtocol, supplyAddress);

        // Step 3: Combine wallet contributions with supply withdrawal
        uint256 totalDebtContrib = walletDebtContribution;
        uint256 totalCollateralContrib = walletCollateralContribution;

        if (withdrawnAsset == flashLoanToken) {
            totalDebtContrib += withdrawnAmount;      // Withdrawn token = debt token
        } else if (withdrawnAsset == collateralToken) {
            totalCollateralContrib += withdrawnAmount; // Withdrawn token = collateral token
        } else {
            revert("Supply asset mismatch");
        }

        // Step 4: Build params and request flash loan
        LeverageParams memory params = LeverageParams({
            operation: Operation.LEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: totalDebtContrib,
            collateralContributionAmount: totalCollateralContrib,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: 0,
            lendingExtraData: lendingExtraData,
            supplyProtocol: supplyProtocol,
            supplyAddress: supplyAddress
        });

        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

        _flashLoanActive = true;
        balancerVault.flashLoan(address(this), tokens, amounts, abi.encode(params));
    }

    /**
     * @notice Atomically withdraw from supply position and execute leverage using Morpho flash loan
     */
    function withdrawAndLeverageWithMorpho(
        SupplyProtocol supplyProtocol,
        address supplyAddress,
        uint256 walletDebtContribution,
        uint256 walletCollateralContribution,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Step 1: Pull wallet contributions if any
        if (walletDebtContribution > 0) {
            IERC20(flashLoanToken).safeTransferFrom(msg.sender, address(this), walletDebtContribution);
        }
        if (walletCollateralContribution > 0) {
            IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), walletCollateralContribution);
        }

        // Step 2: Withdraw from supply
        (address withdrawnAsset, uint256 withdrawnAmount) = _withdrawFromSupply(supplyProtocol, supplyAddress);

        // Step 3: Combine wallet contributions with supply withdrawal
        uint256 totalDebtContrib = walletDebtContribution;
        uint256 totalCollateralContrib = walletCollateralContribution;

        if (withdrawnAsset == flashLoanToken) {
            totalDebtContrib += withdrawnAmount;
        } else if (withdrawnAsset == collateralToken) {
            totalCollateralContrib += withdrawnAmount;
        } else {
            revert("Supply asset mismatch");
        }

        // Step 4: Build params and request flash loan
        LeverageParams memory params = LeverageParams({
            operation: Operation.LEVERAGE,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: totalDebtContrib,
            collateralContributionAmount: totalCollateralContrib,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: 0,
            lendingExtraData: lendingExtraData,
            supplyProtocol: supplyProtocol,
            supplyAddress: supplyAddress
        });

        morphoBlue.flashLoan(flashLoanToken, flashLoanAmount, abi.encode(params));
    }

    /**
     * @notice Atomically deleverage and deposit to supply position using Balancer flash loan
     * @param supplyProtocol MORPHO_VAULT or AAVE
     * @param supplyAddress Vault address (Morpho) or underlying asset (Aave) - must match debt token
     * @param flashLoanToken Token to flash loan (debt token to repay)
     * @param flashLoanAmount Amount to flash loan
     * @param collateralToken Token to withdraw
     * @param collateralAmount Amount of collateral to withdraw (type(uint256).max for all)
     * @param minSwapOutput Minimum swap output
     * @param swapTarget DEX aggregator router
     * @param approvalTarget Token approval target
     * @param swapCalldata Pre-computed swap calldata
     * @param lendingProtocol AAVE or MORPHO for the leveraged position
     * @param repayMaxDebt True to repay all debt
     * @param lendingExtraData Extra data for lending protocol
     */
    function deleverageAndSupplyWithBalancer(
        SupplyProtocol supplyProtocol,
        address supplyAddress,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 collateralAmount,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bool repayMaxDebt,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Verify supply asset matches debt token (what we'll deposit)
        address expectedAsset = supplyProtocol == SupplyProtocol.MORPHO_VAULT
            ? IERC4626(supplyAddress).asset()
            : supplyAddress;
        require(expectedAsset == flashLoanToken, "Supply asset must match debt token");

        LeverageParams memory params = LeverageParams({
            operation: Operation.DELEVERAGE_AND_SUPPLY,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: 0,
            collateralContributionAmount: 0,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: collateralAmount,
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData),
            supplyProtocol: supplyProtocol,
            supplyAddress: supplyAddress
        });

        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

        _flashLoanActive = true;
        balancerVault.flashLoan(address(this), tokens, amounts, abi.encode(params));
    }

    /**
     * @notice Atomically deleverage and deposit to supply position using Morpho flash loan
     */
    function deleverageAndSupplyWithMorpho(
        SupplyProtocol supplyProtocol,
        address supplyAddress,
        address flashLoanToken,
        uint256 flashLoanAmount,
        address collateralToken,
        uint256 collateralAmount,
        uint256 minSwapOutput,
        address swapTarget,
        address approvalTarget,
        bytes calldata swapCalldata,
        LendingProtocol lendingProtocol,
        bool repayMaxDebt,
        bytes calldata lendingExtraData
    ) external onlyOwner nonReentrant {
        // Verify supply asset matches debt token
        address expectedAsset = supplyProtocol == SupplyProtocol.MORPHO_VAULT
            ? IERC4626(supplyAddress).asset()
            : supplyAddress;
        require(expectedAsset == flashLoanToken, "Supply asset must match debt token");

        LeverageParams memory params = LeverageParams({
            operation: Operation.DELEVERAGE_AND_SUPPLY,
            lendingProtocol: lendingProtocol,
            flashLoanToken: flashLoanToken,
            flashLoanAmount: flashLoanAmount,
            collateralToken: collateralToken,
            debtContributionAmount: 0,
            collateralContributionAmount: 0,
            minSwapOutput: minSwapOutput,
            swapTarget: swapTarget,
            approvalTarget: approvalTarget,
            swapCalldata: swapCalldata,
            borrowAmount: collateralAmount,
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData),
            supplyProtocol: supplyProtocol,
            supplyAddress: supplyAddress
        });

        morphoBlue.flashLoan(flashLoanToken, flashLoanAmount, abi.encode(params));
    }

    // ============================================================
    // FLASH LOAN CALLBACKS
    // ============================================================

    function receiveFlashLoan(
        IERC20[] memory tokens,
        uint256[] memory amounts,
        uint256[] memory feeAmounts,
        bytes memory userData
    ) external override {
        if (msg.sender != address(balancerVault)) revert InvalidFlashLoanCaller();
        if (!_flashLoanActive) revert FlashLoanNotInitiated();
        _flashLoanActive = false;

        LeverageParams memory params = abi.decode(userData, (LeverageParams));

        if (params.operation == Operation.LEVERAGE) {
            _executeLeverage(params);
        } else if (params.operation == Operation.DELEVERAGE) {
            _executeDeleverage(params);
        } else if (params.operation == Operation.DELEVERAGE_AND_SUPPLY) {
            _executeDeleverageAndSupply(params);
        } else {
            revert InvalidOperation();
        }

        // Repay flash loan (Balancer has 0 fee)
        uint256 repayAmount = amounts[0] + feeAmounts[0];
        tokens[0].safeTransfer(address(balancerVault), repayAmount);
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external override {
        if (msg.sender != address(morphoBlue)) revert InvalidFlashLoanCaller();

        LeverageParams memory params = abi.decode(data, (LeverageParams));

        if (params.operation == Operation.LEVERAGE) {
            _executeLeverage(params);
        } else if (params.operation == Operation.DELEVERAGE) {
            _executeDeleverage(params);
        } else if (params.operation == Operation.DELEVERAGE_AND_SUPPLY) {
            _executeDeleverageAndSupply(params);
        } else {
            revert InvalidOperation();
        }

        // Repay flash loan (Morpho pulls tokens automatically)
        IERC20(params.flashLoanToken).forceApprove(address(morphoBlue), assets);
    }

    // ============================================================
    // INTERNAL EXECUTION LOGIC
    // ============================================================

    /**
     * @notice Execute leverage operation
     * Flow:
     *   1. Calculate swap input (flash loan + debt contribution)
     *   2. Swap to collateral token
     *   3. Calculate deposit amount (swap output + collateral contribution)
     *   4. Deposit collateral
     *   5. Borrow to repay flash loan
     *   6. (Caller repays flash loan from borrowed funds)
     */
    function _executeLeverage(LeverageParams memory params) internal {
        // Step 1: Execute swap (flash loan + debt contribution already in balance)
        // Note: swapCalldata encodes the exact input amount, we just execute it
        uint256 swapOutput = _executeSwap(
            params.flashLoanToken,
            params.collateralToken,
            params.minSwapOutput,
            params.swapTarget,
            params.approvalTarget,
            params.swapCalldata
        );

        // Step 3: Calculate deposit amount (swap output + collateral contribution)
        uint256 depositAmount = swapOutput + params.collateralContributionAmount;

        // Fluid: single operate() call for supply + borrow to avoid nftId=0 double-create
        if (params.lendingProtocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(params.lendingExtraData, (address, uint256));
            IERC20(params.collateralToken).forceApprove(fluidVault, depositAmount);
            IFluidVault(fluidVault).operate(
                nftId,
                int256(depositAmount),
                int256(params.flashLoanAmount),
                address(this)
            );
            // Fluid vaults with native ETH as borrow token send ETH, not WETH.
            // Wrap to WETH so flash loan repayment works (flash loans use WETH).
            if (address(this).balance > 0) {
                IWETH(params.flashLoanToken).deposit{value: address(this).balance}();
            }
        } else {
            // Step 4: Deposit collateral
            _supplyCollateral(
                params.lendingProtocol,
                params.collateralToken,
                depositAmount,
                params.lendingExtraData
            );

            // Step 5: Borrow exactly flashLoanAmount to repay flash loan (0% fee)
            _borrow(
                params.lendingProtocol,
                params.flashLoanToken,
                params.flashLoanAmount,
                params.lendingExtraData
            );
        }

        // Flash loan callback will transfer flashLoanAmount back to provider

        // Step 6: Sweep any remaining tokens back to owner
        // This catches dust from interest accrual (aTokens) or swap rounding
        _sweepRemainingTokens(params.flashLoanToken, params.collateralToken, params.flashLoanAmount);

        emit LeverageExecuted(
            owner,
            params.flashLoanToken,
            params.collateralToken,
            params.flashLoanAmount,
            params.debtContributionAmount,
            params.collateralContributionAmount,
            depositAmount,
            params.flashLoanAmount
        );
    }

    /**
     * @notice Core deleverage logic shared by _executeDeleverage and _executeDeleverageAndSupply
     * @return excess The excess debt tokens after repaying flash loan (to be sent to owner or deposited to supply)
     * @return actualRepaid The actual amount of debt repaid
     * @return collateralWithdrawn The amount of collateral withdrawn
     */
    function _executeDeleverageCore(LeverageParams memory params) internal returns (
        uint256 excess,
        uint256 actualRepaid,
        uint256 collateralWithdrawn
    ) {
        // Unpack deleverage-specific data
        (bool repayMaxDebt, bytes memory originalLendingExtraData) =
            abi.decode(params.lendingExtraData, (bool, bytes));

        uint256 balanceBeforeRepay = IERC20(params.flashLoanToken).balanceOf(address(this));
        uint256 balanceAfterRepay;
        uint256 withdrawAmount = params.borrowAmount; // Reused field for collateral amount

        // Fluid: single operate() call for repay + withdraw to avoid split-call issues
        if (params.lendingProtocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(originalLendingExtraData, (address, uint256));
            // Fluid uses type(int256).min as sentinel for "max repay/withdraw"
            int256 repayDebt = repayMaxDebt ? type(int256).min : -int256(params.flashLoanAmount);
            int256 withdrawCol = withdrawAmount == type(uint256).max ? type(int256).min : -int256(withdrawAmount);
            // Fluid vaults with native ETH borrow: unwrap WETH → ETH and send via msg.value
            // For ERC20 borrow tokens (USDC, etc.): use standard approve + transferFrom
            bool isNativeEthBorrow = _isWETH(params.flashLoanToken);
            if (isNativeEthBorrow) {
                uint256 ethForRepay = IERC20(params.flashLoanToken).balanceOf(address(this));
                IWETH(params.flashLoanToken).withdraw(ethForRepay);
                IFluidVault(fluidVault).operate{value: ethForRepay}(nftId, withdrawCol, repayDebt, address(this));
                if (address(this).balance > 0) {
                    IWETH(params.flashLoanToken).deposit{value: address(this).balance}();
                }
            } else {
                uint256 approveAmount = repayMaxDebt ? IERC20(params.flashLoanToken).balanceOf(address(this)) : params.flashLoanAmount;
                IERC20(params.flashLoanToken).forceApprove(fluidVault, approveAmount);
                IFluidVault(fluidVault).operate(nftId, withdrawCol, repayDebt, address(this));
            }
            balanceAfterRepay = IERC20(params.flashLoanToken).balanceOf(address(this));
            actualRepaid = balanceBeforeRepay - balanceAfterRepay;
            collateralWithdrawn = withdrawAmount == type(uint256).max
                ? IERC20(params.collateralToken).balanceOf(address(this))
                : withdrawAmount;
        } else {
            // Step 1: Repay debt
            _repayDebt(
                params.lendingProtocol,
                params.flashLoanToken,
                repayMaxDebt ? type(uint256).max : params.flashLoanAmount,
                originalLendingExtraData
            );

            // Calculate actual amount used for repayment
            balanceAfterRepay = IERC20(params.flashLoanToken).balanceOf(address(this));
            actualRepaid = balanceBeforeRepay - balanceAfterRepay;

            // Step 2: Withdraw collateral
            collateralWithdrawn = _withdrawCollateral(
                params.lendingProtocol,
                params.collateralToken,
                withdrawAmount,
                originalLendingExtraData
            );
        }

        // Step 3: Swap collateral to debt token
        // Note: swapCalldata encodes the exact input amount (collateral + any contribution)
        uint256 debtTokenReceived = _executeSwap(
            params.collateralToken,
            params.flashLoanToken,
            params.minSwapOutput,
            params.swapTarget,
            params.approvalTarget,
            params.swapCalldata
        );

        // Step 5: Calculate total debt tokens available for flash loan repayment
        // Note: For scenario D (debt token contribution), the contribution is ALREADY
        // included in balanceAfterRepay since it's the same token as flashLoanToken.
        // We do NOT add it again to avoid double-counting.
        uint256 totalDebtTokens = debtTokenReceived + balanceAfterRepay;

        // Verify we have enough to repay flash loan
        if (totalDebtTokens < params.flashLoanAmount) {
            revert InsufficientBorrowForRepayment(totalDebtTokens, params.flashLoanAmount);
        }

        // Calculate excess (to be handled by caller)
        excess = totalDebtTokens - params.flashLoanAmount;
    }

    /**
     * @notice Execute deleverage operation - sends excess to owner
     * Flow:
     *   1. Execute core deleverage logic
     *   2. Send excess to owner
     *
     * Contribution Scenarios (mapped from single contribution at entry point):
     *   D: debtContributionAmount > 0 → user has debt token → already in balance, used for repayment
     *   E: collateralContributionAmount > 0 → user has collateral → add to swap input
     *   F: both = 0 → no contribution
     *
     * Field usage for deleverage:
     *   - borrowAmount: collateral withdrawal amount
     *   - lendingExtraData: abi.encode(repayMaxDebt, originalLendingExtraData)
     */
    function _executeDeleverage(LeverageParams memory params) internal {
        (uint256 excess, uint256 actualRepaid, uint256 collateralWithdrawn) = _executeDeleverageCore(params);

        // Send excess to owner
        if (excess > 0) {
            IERC20(params.flashLoanToken).safeTransfer(owner, excess);
        }

        // Sweep any remaining collateral dust (from interest accrual between quote and execution)
        uint256 collateralBalance = IERC20(params.collateralToken).balanceOf(address(this));
        if (collateralBalance > 0) {
            IERC20(params.collateralToken).safeTransfer(owner, collateralBalance);
        }

        emit DeleverageExecuted(
            owner,
            params.flashLoanToken,
            params.collateralToken,
            params.flashLoanAmount,
            actualRepaid,
            collateralWithdrawn,
            excess
        );
    }

    /**
     * @notice Execute deleverage and supply operation - deposits excess to supply vault
     * Flow:
     *   1. Execute core deleverage logic
     *   2. Deposit excess to supply position (Morpho vault or Aave)
     */
    function _executeDeleverageAndSupply(LeverageParams memory params) internal {
        (uint256 excess, uint256 actualRepaid, uint256 collateralWithdrawn) = _executeDeleverageCore(params);

        // Deposit excess to supply position instead of returning to owner
        if (excess > 0 && params.supplyAddress != address(0)) {
            _depositToSupply(params.supplyProtocol, params.supplyAddress, excess);
        }

        // Sweep any remaining collateral dust (from interest accrual between quote and execution)
        uint256 collateralBalance = IERC20(params.collateralToken).balanceOf(address(this));
        if (collateralBalance > 0) {
            IERC20(params.collateralToken).safeTransfer(owner, collateralBalance);
        }

        emit DeleverageExecuted(
            owner,
            params.flashLoanToken,
            params.collateralToken,
            params.flashLoanAmount,
            actualRepaid,
            collateralWithdrawn,
            excess
        );
    }

    function _executeSwap(
        address fromToken,
        address toToken,
        uint256 minOutput,
        address swapTarget,
        address approvalTarget,
        bytes memory swapCalldata
    ) internal returns (uint256) {
        // Approve max to avoid rounding mismatches between withdrawn amounts and pre-computed swap calldata.
        // For example, Morpho withdrawals may return 1 wei less than expected due to interest accrual timing.
        // The approval is cleared to 0 after the swap, so max approval is safe.
        IERC20(fromToken).forceApprove(approvalTarget, type(uint256).max);

        uint256 balanceBefore = IERC20(toToken).balanceOf(address(this));

        (bool success,) = swapTarget.call(swapCalldata);
        if (!success) revert SwapFailed();

        uint256 balanceAfter = IERC20(toToken).balanceOf(address(this));
        uint256 received = balanceAfter - balanceBefore;

        if (received < minOutput) revert InsufficientOutput(received, minOutput);

        // Clear approval on approvalTarget
        IERC20(fromToken).forceApprove(approvalTarget, 0);

        return received;
    }

    /**
     * @notice Sweep remaining tokens back to owner after leverage operation
     * @dev Called at end of _executeLeverage to return dust from interest accrual or swap rounding
     * @param debtToken The debt token (flash loan token)
     * @param collateralToken The collateral token
     * @param reserveForFlashLoan Amount of debt token to reserve for flash loan repayment
     */
    /// @dev Check if a token is WETH (native ETH wrapper) by calling deposit()
    /// WETH contracts have deposit() payable; non-WETH tokens don't.
    function _isWETH(address token) internal view returns (bool) {
        // Known WETH addresses across chains
        if (token == 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2) return true; // Mainnet
        if (token == 0x4200000000000000000000000000000000000006) return true; // Base, Optimism
        if (token == 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1) return true; // Arbitrum
        return false;
    }

    function _sweepRemainingTokens(
        address debtToken,
        address collateralToken,
        uint256 reserveForFlashLoan
    ) internal {
        // Sweep debt token (excluding amount needed for flash loan repayment)
        uint256 debtBalance = IERC20(debtToken).balanceOf(address(this));
        if (debtBalance > reserveForFlashLoan) {
            uint256 excessDebt = debtBalance - reserveForFlashLoan;
            IERC20(debtToken).safeTransfer(owner, excessDebt);
        }

        // Sweep collateral token (should be 0 normally, but catches any dust)
        uint256 collateralBalance = IERC20(collateralToken).balanceOf(address(this));
        if (collateralBalance > 0) {
            IERC20(collateralToken).safeTransfer(owner, collateralBalance);
        }
    }

    // ============================================================
    // SUPPLY PROTOCOL INTERACTIONS (for combined operations)
    // ============================================================

    /**
     * @notice Withdraw from supply position (Morpho Vault or Aave)
     * @param protocol MORPHO_VAULT or AAVE
     * @param supplyAddress Vault address (Morpho) or underlying asset (Aave)
     * @return asset The underlying asset address
     * @return amount The amount withdrawn
     */
    function _withdrawFromSupply(
        SupplyProtocol protocol,
        address supplyAddress
    ) internal returns (address asset, uint256 amount) {
        if (protocol == SupplyProtocol.MORPHO_VAULT) {
            // Morpho: ERC4626 vault redeem
            IERC4626 vault = IERC4626(supplyAddress);
            uint256 shares = vault.balanceOf(owner);
            require(shares > 0, "No vault shares");
            asset = vault.asset();
            amount = vault.redeem(shares, address(this), owner);
        } else {
            // Aave: transfer aTokens, then withdraw
            // supplyAddress = underlying asset address
            asset = supplyAddress;
            (,,,,,,,, address aTokenAddress,,,,,, ) = aavePool.getReserveData(asset);
            uint256 aTokenBalance = IERC20(aTokenAddress).balanceOf(owner);
            require(aTokenBalance > 0, "No aToken balance");

            // Pull aTokens from owner (pre-approved at startup)
            IERC20(aTokenAddress).safeTransferFrom(owner, address(this), aTokenBalance);

            // Withdraw underlying (burns aTokens)
            amount = aavePool.withdraw(asset, aTokenBalance, address(this));
        }
    }

    /**
     * @notice Deposit to supply position (Morpho Vault or Aave)
     * @param protocol MORPHO_VAULT or AAVE
     * @param supplyAddress Vault address (Morpho) or underlying asset (Aave)
     * @param amount Amount to deposit
     */
    function _depositToSupply(
        SupplyProtocol protocol,
        address supplyAddress,
        uint256 amount
    ) internal {
        if (protocol == SupplyProtocol.MORPHO_VAULT) {
            // Morpho: ERC4626 vault deposit
            address asset = IERC4626(supplyAddress).asset();
            IERC20(asset).forceApprove(supplyAddress, amount);
            IERC4626(supplyAddress).deposit(amount, owner);
        } else {
            // Aave: direct supply
            // supplyAddress = underlying asset address
            IERC20(supplyAddress).forceApprove(address(aavePool), amount);
            aavePool.supply(supplyAddress, amount, owner, 0);
        }
    }

    // ============================================================
    // LENDING PROTOCOL INTERACTIONS
    // ============================================================

    function _supplyCollateral(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal {
        if (protocol == LendingProtocol.AAVE) {
            IERC20(token).forceApprove(address(aavePool), amount);
            aavePool.supply(token, amount, owner, 0);
        } else if (protocol == LendingProtocol.MORPHO) {
            IERC20(token).forceApprove(address(morphoBlue), amount);
            IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));
            morphoBlue.supplyCollateral(marketParams, amount, owner, "");
        } else if (protocol == LendingProtocol.COMPOUND_V3) {
            address cometAddress = abi.decode(extraData, (address));
            IERC20(token).forceApprove(cometAddress, amount);
            IComet(cometAddress).supplyTo(owner, token, amount);
        } else if (protocol == LendingProtocol.EULER) {
            // extraData = abi.encode(collateralVault, borrowVault)
            (address collateralVault, ) = abi.decode(extraData, (address, address));
            // Transfer tokens to vault, then skim to mint shares for owner.
            // skim() accounts for tokens already in the vault but not yet in cash.
            // This avoids the EVC deposit flow which pulls from onBehalfOfAccount (wallet).
            IERC20(token).safeTransfer(collateralVault, amount);
            bytes memory callData = abi.encodeCall(IEVault.skim, (amount, owner));
            IEVC(evc).call(collateralVault, owner, 0, callData);
        } else if (protocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(extraData, (address, uint256));
            IERC20(token).forceApprove(fluidVault, amount);
            IFluidVault(fluidVault).operate(nftId, int256(amount), 0, address(0));
        }
    }

    function _borrow(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal {
        if (protocol == LendingProtocol.AAVE) {
            // Interest rate mode 2 = variable
            aavePool.borrow(token, amount, 2, 0, owner);
        } else if (protocol == LendingProtocol.MORPHO) {
            IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));
            morphoBlue.borrow(marketParams, amount, 0, owner, address(this));
        } else if (protocol == LendingProtocol.COMPOUND_V3) {
            address cometAddress = abi.decode(extraData, (address));
            // Compound V3: borrowing = withdrawing the base token from comet on behalf of owner
            IComet(cometAddress).withdrawFrom(owner, address(this), token, amount);
        } else if (protocol == LendingProtocol.EULER) {
            // extraData = abi.encode(collateralVault, borrowVault)
            (, address borrowVault) = abi.decode(extraData, (address, address));
            // Borrow from vault on behalf of owner, receive to this contract
            bytes memory callData = abi.encodeCall(IEVault.borrow, (amount, address(this)));
            IEVC(evc).call(borrowVault, owner, 0, callData);
        } else if (protocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(extraData, (address, uint256));
            // Positive newDebt = borrow, receive to this contract
            IFluidVault(fluidVault).operate(nftId, 0, int256(amount), address(this));
        }
    }

    /**
     * @notice Repay debt to lending protocol
     * @param protocol AAVE or MORPHO
     * @param token Debt token to repay
     * @param amount Amount to repay (type(uint256).max for all debt)
     * @param extraData For AAVE: unused. For MORPHO: abi.encode(MarketParams, borrowShares)
     *                  If repaying max on Morpho, borrowShares must be provided
     * @return actualRepaid The actual amount repaid (from Aave's return value)
     */
    function _repayDebt(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal returns (uint256 actualRepaid) {
        if (protocol == LendingProtocol.AAVE) {
            // Aave V3 doesn't allow type(uint256).max when repaying on behalf of another user
            // We must query the actual debt balance and repay that exact amount
            uint256 repayAmount = amount;
            if (amount == type(uint256).max) {
                // Query the variable debt token address and get user's debt balance
                (,,,,,,,,, , address variableDebtTokenAddress,,,, ) = aavePool.getReserveData(token);
                repayAmount = IERC20(variableDebtTokenAddress).balanceOf(owner);
            }

            IERC20(token).forceApprove(address(aavePool), repayAmount);
            actualRepaid = aavePool.repay(token, repayAmount, 2, owner);
        } else if (protocol == LendingProtocol.MORPHO) {
            // For Morpho, extraData = abi.encode(MarketParams, borrowShares)
            // If repaying max, we use shares-based repayment
            // If repaying specific amount, we use assets-based repayment
            if (amount == type(uint256).max) {
                // Shares-based max repayment
                (IMorphoBlue.MarketParams memory marketParams, uint256 borrowShares) =
                    abi.decode(extraData, (IMorphoBlue.MarketParams, uint256));

                // Approve more than needed (actual usage determined by shares)
                uint256 balance = IERC20(token).balanceOf(address(this));
                IERC20(token).forceApprove(address(morphoBlue), balance);

                // Repay using shares (assets = 0, shares = borrowShares)
                (actualRepaid,) = morphoBlue.repay(marketParams, 0, borrowShares, owner, "");
            } else {
                // Assets-based specific amount repayment
                IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));
                IERC20(token).forceApprove(address(morphoBlue), amount);
                (actualRepaid,) = morphoBlue.repay(marketParams, amount, 0, owner, "");
            }
        } else if (protocol == LendingProtocol.COMPOUND_V3) {
            address cometAddress = abi.decode(extraData, (address));
            if (amount == type(uint256).max) {
                // Get actual borrow balance
                amount = IComet(cometAddress).borrowBalanceOf(owner);
            }
            IERC20(token).forceApprove(cometAddress, amount);
            // Compound V3: repaying = supplying the base token to comet on behalf of owner
            IComet(cometAddress).supplyTo(owner, token, amount);
            actualRepaid = amount;
        } else if (protocol == LendingProtocol.EULER) {
            // extraData = abi.encode(collateralVault, borrowVault)
            (, address borrowVault) = abi.decode(extraData, (address, address));
            bool isMaxRepay = (amount == type(uint256).max);
            if (isMaxRepay) {
                amount = IEVault(borrowVault).debtOf(owner);
            }
            // Transfer tokens to wallet — repay() via EVC pulls from onBehalfOfAccount (wallet).
            // Wallet must have pre-approved the borrow vault for this token.
            IERC20(token).safeTransfer(owner, amount);
            // Pass type(uint256).max to repay() for max-repay so the vault resolves exact debt
            // internally via updateVault(). debtOf() and internal owed can differ by 1 wei.
            uint256 repayArg = isMaxRepay ? type(uint256).max : amount;
            bytes memory callData = abi.encodeCall(IEVault.repay, (repayArg, owner));
            IEVC(evc).call(borrowVault, owner, 0, callData);
            actualRepaid = amount;
        } else if (protocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(extraData, (address, uint256));
            // NOTE: This standalone path is dead code — Fluid deleverage is handled inline
            // in _executeDeleverageCore. If revived, must use type(int256).min sentinel
            // and handle native ETH unwrap for WETH vaults (see _executeDeleverageCore).
            if (amount == type(uint256).max) {
                amount = uint256(type(int256).max);
            }
            IERC20(token).forceApprove(fluidVault, amount);
            IFluidVault(fluidVault).operate(nftId, 0, -int256(amount), address(0));
            actualRepaid = amount;
        }
    }

    function _withdrawCollateral(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal returns (uint256 collateralWithdrawn) {
        if (protocol == LendingProtocol.AAVE) {
            // Aave's withdraw only works on the caller's balance.
            // To withdraw from user's position:
            // 1. Get the aToken address from reserve data
            // 2. Pull aTokens from user to this contract (user pre-approved)
            // 3. Call withdraw which burns this contract's aTokens
            (,,,,,,,, address aTokenAddress,,,,,, ) = aavePool.getReserveData(token);

            // Handle max withdrawal - use actual aToken balance to avoid dust
            uint256 withdrawAmount = amount;
            if (amount == type(uint256).max) {
                withdrawAmount = IERC20(aTokenAddress).balanceOf(owner);
            }

            // Pull aTokens from owner
            IERC20(aTokenAddress).safeTransferFrom(owner, address(this), withdrawAmount);

            // Now withdraw (burns contract's aTokens, sends underlying to contract)
            collateralWithdrawn = aavePool.withdraw(token, withdrawAmount, address(this));
        } else if (protocol == LendingProtocol.MORPHO) {
            IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));

            // Handle max withdrawal - query actual collateral balance from Morpho position
            uint256 withdrawAmount = amount;
            if (amount == type(uint256).max) {
                bytes32 marketId = keccak256(abi.encode(marketParams));
                (,, uint128 collateral) = morphoBlue.position(marketId, owner);
                withdrawAmount = uint256(collateral);
            }

            // Use withdrawCollateral for withdrawing collateral as a borrower, not withdraw (which is for lenders)
            morphoBlue.withdrawCollateral(marketParams, withdrawAmount, owner, address(this));
            collateralWithdrawn = withdrawAmount;
        } else if (protocol == LendingProtocol.COMPOUND_V3) {
            address cometAddress = abi.decode(extraData, (address));
            if (amount == type(uint256).max) {
                (uint128 balance,) = IComet(cometAddress).userCollateral(owner, token);
                amount = uint256(balance);
            }
            IComet(cometAddress).withdrawFrom(owner, address(this), token, amount);
            collateralWithdrawn = amount;
        } else if (protocol == LendingProtocol.EULER) {
            // extraData = abi.encode(collateralVault, borrowVault)
            (address collateralVault, ) = abi.decode(extraData, (address, address));
            if (amount == type(uint256).max) {
                // maxWithdraw returns 0 when a controller is enabled (conservative ERC4626).
                // Pass type(uint256).max to redeem() — vault resolves balanceOf(owner) internally,
                // eliminating the view-call/execute gap.
                uint256 balBefore = IERC20(token).balanceOf(address(this));
                bytes memory callData = abi.encodeCall(IEVault.redeem, (type(uint256).max, address(this), owner));
                IEVC(evc).call(collateralVault, owner, 0, callData);
                collateralWithdrawn = IERC20(token).balanceOf(address(this)) - balBefore;
            } else {
                bytes memory callData = abi.encodeCall(IEVault.withdraw, (amount, address(this), owner));
                IEVC(evc).call(collateralVault, owner, 0, callData);
                collateralWithdrawn = amount;
            }
        } else if (protocol == LendingProtocol.FLUID) {
            (address fluidVault, uint256 nftId) = abi.decode(extraData, (address, uint256));
            // NOTE: This standalone path is dead code — Fluid deleverage is handled inline
            // in _executeDeleverageCore. If revived, must use type(int256).min sentinel.
            if (amount == type(uint256).max) {
                amount = uint256(type(int256).max);
            }
            IFluidVault(fluidVault).operate(nftId, -int256(amount), 0, address(this));
            collateralWithdrawn = amount;
        }
    }
}
