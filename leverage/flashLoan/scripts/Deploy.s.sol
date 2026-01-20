// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "../contracts/FlashLoanExecutor.sol";

/**
 * @title Deploy FlashLoanExecutor
 * @notice Deployment script for FlashLoanExecutor contract
 *
 * Usage:
 *   # Dry run (simulation)
 *   forge script scripts/Deploy.s.sol --rpc-url $RPC_URL
 *
 *   # Deploy to Base mainnet
 *   forge script scripts/Deploy.s.sol --rpc-url $RPC_URL --broadcast --verify
 *
 *   # Deploy with specific private key
 *   forge script scripts/Deploy.s.sol --rpc-url $RPC_URL --private-key $PRIVATE_KEY --broadcast
 */
contract DeployFlashLoanExecutor is Script {
    // Base mainnet addresses
    address constant BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8;
    address constant AAVE_POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;
    address constant MORPHO_BLUE = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;

    function run() external {
        // Get deployer private key from environment
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);

        console.log("Deploying FlashLoanExecutor...");
        console.log("Deployer:", deployer);
        console.log("Chain ID:", block.chainid);
        console.log("");
        console.log("Constructor args:");
        console.log("  Balancer Vault:", BALANCER_VAULT);
        console.log("  Aave Pool:", AAVE_POOL);
        console.log("  Morpho Blue:", MORPHO_BLUE);
        console.log("");

        vm.startBroadcast(deployerPrivateKey);

        FlashLoanExecutor executor = new FlashLoanExecutor(
            BALANCER_VAULT,
            AAVE_POOL,
            MORPHO_BLUE
        );

        vm.stopBroadcast();

        console.log("FlashLoanExecutor deployed at:", address(executor));
        console.log("");
        console.log("Add to .env:");
        console.log("  FLASH_LOAN_EXECUTOR_ADDRESS=%s", address(executor));
    }
}
