// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "../contracts/FlashLoanExecutor.sol";

/**
 * @title Deploy FlashLoanExecutor
 * @notice Deployment script for FlashLoanExecutor contract
 *
 * Addresses are resolved from block.chainid — no env vars needed
 * beyond PRIVATE_KEY and the RPC URL.
 *
 *   source .env
 *   export PRIVATE_KEY=$(echo "$WALLETS_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['sk'])")  # wallet index 0
 *
 *   # Dry run
 *   forge script leverage/flashLoan/scripts/Deploy.s.sol --rpc-url $RPC_URL_MAINNET
 *
 *   # Broadcast
 *   forge script leverage/flashLoan/scripts/Deploy.s.sol --rpc-url $RPC_URL_MAINNET --broadcast
 */
contract DeployFlashLoanExecutor is Script {
    // Canonical across all supported chains
    address constant BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;
    address constant MORPHO_BLUE    = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address constant EVC            = 0x0C9a3dd6b8F28529d72d7f9cE918D493519EE383;  // Euler EVC

    function getAavePool() internal view returns (address) {
        if (block.chainid == 8453)  return 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5; // Base
        if (block.chainid == 1)     return 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2; // Ethereum
        if (block.chainid == 42161) return 0x794a61358D6845594F94dc1DB02A252b5b4814aD; // Arbitrum
        revert(string.concat("Unsupported chain ID: ", vm.toString(block.chainid)));
    }

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);
        address aavePool = getAavePool();

        console.log("Deploying FlashLoanExecutor...");
        console.log("Deployer:", deployer);
        console.log("Chain ID:", block.chainid);
        console.log("");
        console.log("Constructor args:");
        console.log("  Balancer Vault:", BALANCER_VAULT);
        console.log("  Aave Pool:", aavePool);
        console.log("  Morpho Blue:", MORPHO_BLUE);
        console.log("  EVC:", EVC);
        console.log("");

        vm.startBroadcast(deployerPrivateKey);

        FlashLoanExecutor executor = new FlashLoanExecutor(
            BALANCER_VAULT,
            aavePool,
            MORPHO_BLUE,
            EVC
        );

        vm.stopBroadcast();

        console.log("FlashLoanExecutor deployed at:", address(executor));
        console.log("");
        console.log("Add to .env:");
        console.log("  FLASH_LOAN_EXECUTOR_ADDRESS=%s", address(executor));
    }
}
