import "dotenv/config";
import { ethers } from "ethers";
import { lidoImplAbi, lidoAddress, rpcUrlMainnet } from "../../config/rpcConfig.js";

async function main() {
  console.log(lidoAddress);
  console.log(rpcUrlMainnet);
  console.log(lidoImplAbi);
  const provider = new ethers.JsonRpcProvider(rpcUrlMainnet);
  const lido = new ethers.Contract(lidoAddress, lidoImplAbi, provider);

  try {
    const totalPooledEther = await lido.getTotalPooledEther();
    console.log("Total Pooled Ether:", totalPooledEther.toString());
  } catch (err) {
    console.error("Error calling getTotalPooledEther:", err);
  }
}

main();
