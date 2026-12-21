const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function crockford(value: bigint, width: number): string {
  let output = "";
  for (let i = 0; i < width; i++) {
    output = alphabet[Number(value & 31n)]! + output;
    value >>= 5n;
  }
  return output;
}

export function crockfordBytes(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return crockford(value, Math.ceil(bytes.length * 8 / 5));
}
