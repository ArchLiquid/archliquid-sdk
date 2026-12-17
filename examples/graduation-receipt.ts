import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSolanaRpc } from "@solana/kit";
// In your application, import these from @archliquid/sdk instead.
import { OwnedSdkError, readOwnedGraduationReceipt } from "../src/index.js";

const usage = "Usage: node --import tsx examples/graduation-receipt.ts --devnet <transaction-signature> [expected-base-mint]";

// A demonstration with an opt-in public Devnet read. No account, API key, or signing.
export async function runGraduationReceiptExample(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return 0;
  }
  const [mode, transactionId, expectedBaseMint] = args;
  if (mode !== "--devnet" || !transactionId || args.length > 3) {
    console.error(usage);
    return 1;
  }
  try {
    const rpc = createSolanaRpc("https://api.devnet.solana.com");
    const result = await readOwnedGraduationReceipt(rpc, transactionId, {
      ...(expectedBaseMint === undefined ? {} : { expectedBaseMint }),
    });
    console.log(JSON.stringify(result, null, 2));
    return result.status === "observed" ? 0 : 2;
  } catch (error) {
    console.error(error instanceof OwnedSdkError && error.code === "invalid_input"
      ? error.message : "Could not inspect the Devnet graduation receipt");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runGraduationReceiptExample(process.argv.slice(2));
}
