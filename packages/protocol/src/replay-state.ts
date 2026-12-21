import type { MessageBody } from "./envelope.js";
import type { CompletedReplay, ReplayClaim } from "./replay.js";
import type { SignedReceipt } from "./receipts.js";

export interface ReplayRecord {
  envelopeHash: string;
  state: "available" | "in_flight" | "completed" | "consumed";
  receipt?: SignedReceipt;
  body?: MessageBody;
}

export function replayKey(peer: string, id: string): string {
  return `${peer}\n${id}`;
}

export function validateCompletion(receipt: SignedReceipt, body: MessageBody | undefined): void {
  if ((receipt.status === "accepted") !== (body !== undefined)) {
    throw new Error("accepted replay completion requires body; rejected completion forbids body");
  }
}

export function classifyClaim(existing: ReplayRecord | undefined, hash: string): ReplayClaim {
  if (!existing) return "new";
  if (existing.envelopeHash !== hash) return "mismatch";
  if (existing.state === "completed" || existing.state === "consumed") return "duplicate";
  return existing.state === "in_flight" ? "in_flight" : "new";
}

export function copyCompletion(record: ReplayRecord | undefined): CompletedReplay | undefined {
  if (record?.state !== "completed" || record.receipt === undefined) return undefined;
  const result: CompletedReplay = { receipt: structuredClone(record.receipt) };
  if (record.body !== undefined) result.body = structuredClone(record.body);
  return result;
}
