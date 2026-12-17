import { ARCHLIQUID_DEVNET_DEPLOYMENT } from "./deployment.js";
import { decodeOwnedTransactionEventCoverage } from "./owned-program-events.js";
import { deriveCurveAddress, derivePoolAddress, derivePoolLpMintAddress } from "./owned-program-pdas.js";

// The event decoder (program IDs and quote mints) and PDA seeds are deployment-specific.
// Register a new deployment only with its reviewed adapters, not just a new genesis hash.
export const DEVNET_GRADUATION_READER = Object.freeze({
  deployment: ARCHLIQUID_DEVNET_DEPLOYMENT,
  decode: decodeOwnedTransactionEventCoverage,
  deriveCurveAddress,
  derivePoolAddress,
  derivePoolLpMintAddress,
  maxSupportedTransactionVersion: 0 as const,
  // Kit's lossless response pipeline can represent the numeric version as bigint.
  acceptsVersion: (version: unknown) => version === "legacy" || version === 0 || version === 0n,
});

export function graduationReaderForCluster(cluster: string) {
  return cluster === DEVNET_GRADUATION_READER.deployment.cluster ? DEVNET_GRADUATION_READER : undefined;
}
