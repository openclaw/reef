import { describe, expect, it } from "vitest";
import { deterministicChecks, shannonEntropy } from "./checks.js";

const syntheticHex = ["0123456789abcdef", "0123456789abcdef"].join("");
const publicTask = `task-${syntheticHex}`;

describe("public identifier and credential collisions", () => {
  it("reproduces the reported public task identifier false positive", () => {
    expect(shannonEntropy(syntheticHex)).toBe(4);
    expect(deterministicChecks(`Read the status of ${publicTask}.`)).toEqual({
      allowed: false,
      text: `Read the status of ${publicTask}.`,
      findings: [{ code: "high_entropy_token", decision: "deny" }],
    });
  });

  // These values are synthetic. Identical bytes can represent a public ID or
  // a credential; a prose label or prefix cannot establish their provenance.
  it.each([
    syntheticHex,
    `token=${publicTask}`,
    `Authorization: Bearer ${publicTask}`,
    JSON.stringify({ password: publicTask }),
    `public execution identifier: ${syntheticHex}`,
    `task-${syntheticHex}0`,
    `task-${syntheticHex.toUpperCase()}`,
  ])("keeps secret-shaped collision denied: %s", (text) => {
    expect(deterministicChecks(text)).toMatchObject({
      allowed: false,
      findings: expect.arrayContaining([{ code: "high_entropy_token", decision: "deny" }]),
    });
  });

  it.each([
    ["openai_key", ["sk-", syntheticHex].join("")],
    ["github_token", ["ghp", "_", syntheticHex].join("")],
    ["aws_access_key", ["AKIA", "IOSFODNN7EXAMPLE"].join("")],
  ])("keeps provider credential detection despite a public-ID label: %s", (code, credential) => {
    expect(deterministicChecks(`public task identifier: ${credential}`)).toMatchObject({
      allowed: false,
      findings: expect.arrayContaining([{ code, decision: "deny" }]),
    });
  });

  it.each(["Read the status of task-1234.", "Execution completed; no identifier attached."])(
    "retains ordinary benign messages: %s",
    (text) => {
      expect(deterministicChecks(text)).toEqual({ allowed: true, text, findings: [] });
    },
  );
});
