import { randomBytes } from "@noble/hashes/utils.js";
import { crockford, crockfordBytes } from "./crockford.js";

export interface UlidFactoryOptions {
  clock?: () => number;
  rng?: (length: number) => Uint8Array;
}

export function createMonotonicUlidFactory(options: UlidFactoryOptions = {}): () => string {
  const clock = options.clock ?? Date.now;
  const rng = options.rng ?? randomBytes;
  let lastTime = -1;
  let randomness = new Uint8Array(10);
  return () => {
    const now = Math.floor(clock());
    if (!Number.isSafeInteger(now) || now < 0 || now > 0xffffffffffff) throw new Error("invalid ULID clock");
    if (now > lastTime) {
      const generated = rng(10);
      if (generated.length !== 10) throw new Error("invalid ULID rng");
      randomness = generated.slice();
      lastTime = now;
    } else {
      increment(randomness);
    }
    return crockford(BigInt(lastTime), 10) + crockfordBytes(randomness);
  };
}

function increment(value: Uint8Array): void {
  // Leave the exhausted counter intact until the clock advances.
  const index = value.findLastIndex((byte) => byte !== 255);
  if (index < 0) throw new Error("ULID monotonic overflow");
  value[index] = value[index]! + 1;
  value.fill(0, index + 1);
}
