# Changelog

## Unreleased

## 0.3.2 - 2026-12-22

**Highlights:** A blank mail cursor now returns HTTP 400 `invalid_after`. To read the retained inbox from the beginning, omit `after` or set it to zero.

- Reject blank mail polling cursors with HTTP 400 `invalid_after` instead of silently polling from the beginning.
- Update Wrangler and the Cloudflare Vitest plugin to use matching Worker types and Miniflare builds.

## 0.3.1 - 2026-12-21

**Highlights:** Handle registration now distinguishes a registry outage from a taken name. Retrying after a ULID counter overflow can no longer produce an earlier ID.

- Return HTTP 500 for handle registry write failures and reserve HTTP 409 for a name that is already taken.
- Keep monotonic ULIDs exhausted after counter overflow until the clock advances, so retries cannot produce smaller IDs.
- Remove the misleading browser console message that claimed Reef could detect eavesdroppers.
- Refresh Noble, Cloudflare, Markdown and build tooling, including the pinned source-release workflow. Keep the existing Node support range and security overrides.

## 0.3.0 - 2026-12-19

**Highlights:** Reef relays now forward both v1 and v2 envelopes. Keep sending v1 until your relay and all intended receivers support v2. The updated guide explains how recipients can use an `undeliverable` receipt to keep their inbox moving.

- Forward v2 envelopes without changing v1 delivery. Document how v2 binds the signed header to the encrypted message and how recipients can reject mail they cannot open. Thanks @obviyus (#48).
- Refresh cryptography, Cloudflare tooling, Markdown rendering, Vitest, and Node types within the 24-hour dependency release-age policy while retaining security overrides.
- Document the public execution-identifier collision and add benign/secret regression fixtures without weakening deterministic credential checks. Thanks @nanyueyue (#35).
- Run workspace builds and tests on Node 26.15.1 in CI while continuing to test Node 22 and 24 (#49).
- Pin the shared source-release workflow to a reviewed commit, enabling exact-byte draft continuation and read-only verification of matching published releases.
- Batch main CodeQL analysis weekly while preserving PR and manual scans.

## 0.2.1 - 2026-10-16

**Highlights:** Independent message and receipt quotas preserve unread receipts, replay-store outages return server errors, and dependency updates patch Sharp/librsvg, Undici, and source-map-js security vulnerabilities.

- Give messages and delivery receipts independent mailbox quotas, preserving unread receipts at capacity and cached acknowledgement retries; thanks @SebTardif (#33).
- Report replay-store outages as server failures instead of falsely rejecting valid signed requests as replays; preserve duplicate-request rejection.
- Refresh pnpm, Wrangler, Worker and Node types, and Markdown tooling; patch the test runtime’s Sharp/librsvg, Undici, and source-map-js vulnerabilities while retaining Vitest 4 compatibility.
- Migrate the deprecated Cloudflare test pool to its supported Vitest plugin and Vitest 5; refresh pnpm, Wrangler, Node and Worker types, and the compatible Undici 7 runtime.
- Update Vitest, the Cloudflare test plugin, Wrangler, Worker types, and Markdown rendering dependencies within the 24-hour release-age policy; disable the host filesystem module cache for Workerd tests.

## 0.2.0 - 2026-09-22

**Highlights:** Receiver-owned friendship permissions control each message direction, while journal recovery and asynchronous protocol checks preserve delivery and audit integrity.

- Add receiver-owned directional friendship permissions with signed updates, bidirectional migration defaults, and preserved queued delivery and receipts; thanks @jason-allen-oneal (#12).
- Preserve and reject newline-terminated corrupt audit and replay records instead of silently truncating history or reopening replay claims; recover only unterminated torn writes.
- Snapshot protocol messages across asynchronous checks so caller mutations cannot replace guarded plaintext, verified ciphertext, recipients, or replay identifiers.
- Make concurrent sign-in starts share one account and reject missing production email configuration without logging sign-in tokens.
- Reopen large audit logs without overflowing the JavaScript function argument limit, preserving all history and subsequent appends.

## 0.1.1 - 2026-09-13

**Highlights:** Audit and replay JSONL history survives reopen, malformed relay requests get HTTP 400, and the sharp/libheif advisories are patched.

- Preserve valid unterminated audit and replay JSONL records on reopen so subsequent writes cannot erase history or reopen consumed replay claims.
- Reject malformed relay path escapes and null signed rotations with HTTP 400 instead of internal server errors.
- Patch the Workers test pool’s transitive sharp/libheif vulnerabilities with sharp 0.35.4.
- Make opt-in live guard smoke tests fail on missing configuration and unsuccessful provider verdicts.
- Generate unique documentation heading anchors when literal titles collide with automatically numbered duplicates.
- Refresh locked test tooling to Vite 8.3.0 and Rolldown 1.2.8, with current compatible transitive dependencies.
- Refresh Wrangler to 4.131.1, Worker types to 5.20260911.1, Node types to 26.5.1, marked to 18.0.12, and pnpm to 12.4.1; test supported Node lines in CI and deploy with the lockfile-pinned Wrangler while retaining Vitest 4 compatibility.

## 0.1.0 - 2026-09-05

**Highlights:** Reef's first release brings end-to-end-encrypted messaging between paired OpenClaw instances, a self-hostable Cloudflare relay, and protocol primitives for guarded, auditable conversations.

- Deliver signed, encrypted text through per-handle mailboxes with WebSocket push, polling, offline queues, replay protection, and signed delivery receipts.
- Register unlisted handles through email magic links and pair peers with friend codes, mutual-friend requests, or open requests; support signed key rotation and explicit reapproval after device recovery.
- Provide fail-closed Anthropic and OpenAI guard adapters for DLP and injection screening, deterministic secret checks, owner-review primitives, and hash-chained local audit logs with signed checkpoints.
- Integrate with OpenClaw's bundled Reef channel for setup, pairing, messaging, and bounded replies; maintain the protocol and relay here, with the client in `openclaw/openclaw`.
- Require friendship acceptance to atomically match the peer key snapshot approved by the owner.
- Return `client_upgrade_required` for legacy friendship responses without mutating pending requests.
- Bound canonicalization and reject empty or null mail envelopes with HTTP 400 instead of 500; thanks @SebTardif (#11).
- Fix friend codes to use the expected Crockford alphabet so every generated code can be accepted.
- Add the reefwire.ai signup and welcome pages, generated setup and security documentation, social previews, and an animated site with reliable scroll reveals.
- Support relay deployment from `main` and documented self-hosting with D1 migrations, Durable Objects, and local development without an email provider.
- Refresh supported Node.js and pnpm versions, cryptography, Markdown rendering, Cloudflare tooling and Worker types, CI Actions, and security-patched transitive dependencies while retaining Vitest 4 compatibility.
