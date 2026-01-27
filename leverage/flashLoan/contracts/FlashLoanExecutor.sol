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
    enum LendingProtocol { AAVE, MORPHO }
    enum Operation { LEVERAGE, DELEVERAGE }

    // Immutable addresses
    address public immutable owner;
    IBalancerVault public immutable balancerVault;

    // Configurable addresses
    IAavePool public aavePool;
    IMorphoBlue public morphoBlue;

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
        address _morphoBlue
    ) {
        owner = msg.sender;
        balancerVault = IBalancerVault(_balancerVault);
        aavePool = IAavePool(_aavePool);
        morphoBlue = IMorphoBlue(_morphoBlue);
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

    function rescueTokens(address token, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(owner, amount);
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
            lendingExtraData: lendingExtraData
        });

        // Request flash loan from Balancer
        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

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
            lendingExtraData: lendingExtraData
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
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData)
        });

        address[] memory tokens = new address[](1);
        tokens[0] = flashLoanToken;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = flashLoanAmount;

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
            lendingExtraData: abi.encode(repayMaxDebt, lendingExtraData)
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

        LeverageParams memory params = abi.decode(userData, (LeverageParams));

        if (params.operation == Operation.LEVERAGE) {
            _executeLeverage(params);
        } else if (params.operation == Operation.DELEVERAGE) {
            _executeDeleverage(params);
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
        // Step 1: Calculate swap input (flash loan + debt token contribution)
        uint256 swapInputAmount = params.flashLoanAmount + params.debtContributionAmount;

        // Step 2: Execute swap
        uint256 swapOutput = _executeSwap(
            params.flashLoanToken,
            params.collateralToken,
            swapInputAmount,
            params.minSwapOutput,
            params.swapTarget,
            params.approvalTarget,
            params.swapCalldata
        );

        // Step 3: Calculate deposit amount (swap output + collateral contribution)
        uint256 depositAmount = swapOutput + params.collateralContributionAmount;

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

        // No excess expected since borrowAmount = flashLoanAmount (0% flash loan fee)
        // Flash loan callback will transfer flashLoanAmount back to provider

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
     * @notice Execute deleverage operation
     * Flow:
     *   1. Repay debt with flash loaned tokens (use max semantics if repayMaxDebt)
     *   2. Withdraw collateral
     *   3. Add collateral contribution to swap input if any (scenario E)
     *   4. Swap collateral to debt token
     *   5. Debt contribution is already included in balance (scenario D)
     *   6. (Caller repays flash loan)
     *   7. Send excess to owner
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
        // Unpack deleverage-specific data
        (bool repayMaxDebt, bytes memory originalLendingExtraData) =
            abi.decode(params.lendingExtraData, (bool, bytes));

        uint256 balanceBeforeRepay = IERC20(params.flashLoanToken).balanceOf(address(this));

        // Step 1: Repay debt
        _repayDebt(
            params.lendingProtocol,
            params.flashLoanToken,
            repayMaxDebt ? type(uint256).max : params.flashLoanAmount,
            originalLendingExtraData
        );

        // Calculate actual amount used for repayment
        uint256 balanceAfterRepay = IERC20(params.flashLoanToken).balanceOf(address(this));
        uint256 actualRepaid = balanceBeforeRepay - balanceAfterRepay;

        // Step 2: Withdraw collateral
        uint256 withdrawAmount = params.borrowAmount; // Reused field for collateral amount
        uint256 collateralWithdrawn = _withdrawCollateral(
            params.lendingProtocol,
            params.collateralToken,
            withdrawAmount,
            originalLendingExtraData
        );

        // Step 3: Calculate swap input (add collateral contribution if scenario E)
        uint256 swapInput = collateralWithdrawn + params.collateralContributionAmount;

        // Step 4: Swap collateral to debt token
        uint256 debtTokenReceived = _executeSwap(
            params.collateralToken,
            params.flashLoanToken,
            swapInput,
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

        // Step 6: Send excess to owner (excess = total - flash loan repayment)
        uint256 excess = totalDebtTokens - params.flashLoanAmount;
        if (excess > 0) {
            IERC20(params.flashLoanToken).safeTransfer(owner, excess);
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
        uint256 amount,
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

    // ============================================================
    // LENDING PROTOCOL INTERACTIONS
    // ============================================================

    function _supplyCollateral(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal {
        IERC20(token).forceApprove(
            protocol == LendingProtocol.AAVE ? address(aavePool) : address(morphoBlue),
            amount
        );

        if (protocol == LendingProtocol.AAVE) {
            aavePool.supply(token, amount, owner, 0);
        } else {
            IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));
            // Use supplyCollateral for depositing collateral as a borrower, not supply (which is for lenders)
            morphoBlue.supplyCollateral(marketParams, amount, owner, "");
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
        } else {
            IMorphoBlue.MarketParams memory marketParams = abi.decode(extraData, (IMorphoBlue.MarketParams));
            morphoBlue.borrow(marketParams, amount, 0, owner, address(this));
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
        } else {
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
        }
    }

    function _withdrawCollateral(
        LendingProtocol protocol,
        address token,
        uint256 amount,
        bytes memory extraData
    ) internal returns (uint256) {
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
            IERC20(aTokenAddress).transferFrom(owner, address(this), withdrawAmount);

            // Now withdraw (burns contract's aTokens, sends underlying to contract)
            return aavePool.withdraw(token, withdrawAmount, address(this));
        } else {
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
            return withdrawAmount;
        }
    }
}
