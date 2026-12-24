import { SELF, env, listDurableObjectIds } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base64, canonicalBytes, fromBase64url, generateIdentity, seal, signReceipt, signRotation } from "@openclaw/reef-protocol";
import { randomFriendCode, sha256Hex } from "../src/crypto.js";
import worker from "../src/index.js";
import { api, becomeFriends, bodyOf, createUser, deviceApi, friendshipResponseBody, makeDeviceRequest, mintCode, nextId, receiptFor } from "./helpers.js";

describe("relay migrations", () => {
  it("defaults both directions for a friendship created under the initial schema", async () => {
    const migratedFriendship = await env.DB.prepare(`SELECT a_inbound_allowed, b_inbound_allowed
      FROM friendships WHERE a_handle = ? AND b_handle = ?`)
      .bind("migration-alpha", "migration-zulu")
      .first<{ a_inbound_allowed: number; b_inbound_allowed: number }>();
    expect(migratedFriendship).toEqual({ a_inbound_allowed: 1, b_inbound_allowed: 1 });
    await env.DB.prepare("DELETE FROM friendships WHERE a_handle = ? AND b_handle = ?")
      .bind("migration-alpha", "migration-zulu")
      .run();
  });
});

describe("friend code generation", () => {
  it("uses the Crockford alphabet for every random index", () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, index) => index);
    expect(randomFriendCode(32, () => bytes)).toBe("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
  });
});

describe("relay integration", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM rate_limits").run();
  });

  it("distinguishes a taken handle from a registry write failure", async () => {
    const user = await createUser("claimed");
    const body = {
      handle: user.handle.toUpperCase(),
      ed25519_pub: user.identity.signing.publicKey,
      x25519_pub: user.identity.encryption.publicKey,
      request_policy: user.policy,
    };
    const duplicate = await api("/v1/handles", { method: "POST", session: user.session, body });
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toEqual({ error: "handle_unavailable" });

    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => {
          if (sql.includes("INSERT INTO handles")) throw new Error("registry unavailable");
          return target.prepare(sql);
        };
        return Reflect.get(target, key, target);
      },
    });
    const response = await worker.fetch(new Request("https://example.test/v1/handles", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.session}` },
      body: JSON.stringify({ ...body, handle: "available" }),
    }), { ...env, DB: db });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "internal_error" });
  });

  it("serves the site outside the API namespace", async () => {
    const response = await SELF.fetch("https://example.test/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    await expect(response.text()).resolves.toContain("guarded, end-to-end-encrypted side channel");
    await expect((await SELF.fetch("https://example.test/welcome")).text()).resolves.toContain("Email verified");
    expect((await SELF.fetch("https://example.test/v1/unknown")).status).toBe(404);
  });

  it("redirects alternate site hosts but leaves API requests host-agnostic", async () => {
    for (const host of [
      "reefwire.dev",
      "reefwire.io",
      "reef.openclaw.ai",
      "www.reefwire.ai",
      "reef-relay.services-91b.workers.dev",
    ]) {
      const response = await SELF.fetch(`https://${host}/docs/getting-started/?source=test`, { redirect: "manual" });
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe("https://reefwire.ai/docs/getting-started/?source=test");
    }
    const head = await SELF.fetch("https://reefwire.dev/welcome", { method: "HEAD", redirect: "manual" });
    expect(head.status).toBe(301);
    expect(head.headers.get("location")).toBe("https://reefwire.ai/welcome");
    expect((await SELF.fetch("https://reefwire.dev/v1/unknown", { redirect: "manual" })).status).toBe(404);
    expect((await SELF.fetch("https://reefwire.ai/", { redirect: "manual" })).status).toBe(200);
  });

  it("sends the production magic link through the EMAIL binding", async () => {
    const send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder): Promise<EmailSendResult> => ({ messageId: "test-message" }));
    const prodEnv = { ...env, DEV_MODE: "0", EMAIL: { send } } as Env;
    const email = `signup-${crypto.randomUUID()}@example.test`;
    const response = await worker.fetch(new Request("https://reefwire.ai/v1/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": `test-${crypto.randomUUID()}` },
      body: JSON.stringify({ email }),
    }), prodEnv);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]![0];
    expect(message).toMatchObject({
      to: email,
      from: { email: "hello@reefwire.ai", name: "Reef" },
      subject: "Your Reef sign-in link",
    });
    expect("html" in message && message.html).toMatch(/https:\/\/reefwire\.ai\/welcome#token=[A-Za-z0-9_-]+/);
    expect("text" in message && message.text).toMatch(/https:\/\/reefwire\.ai\/welcome#token=[A-Za-z0-9_-]+/);
  });

  it("shares one account across concurrent signup requests for the same email", async () => {
    const email = `concurrent-${crypto.randomUUID()}@example.test`;
    const responses = await Promise.all(Array.from({ length: 5 }, () => worker.fetch(new Request("https://example.test/v1/auth/start", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }),
    }), env)));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
    const accounts = await env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).all<{ id: string }>();
    expect(accounts.results).toHaveLength(1);
    const sessions: string[] = [];
    for (const response of responses) {
      const { magicLink } = await bodyOf<{ magicLink: string }>(response);
      const token = new URLSearchParams(new URL(magicLink).hash.slice(1)).get("token");
      const complete = await api("/v1/auth/complete", { method: "POST", body: { token } });
      expect(complete.status).toBe(200);
      sessions.push((await bodyOf<{ session: string }>(complete)).session);
    }
    expect(new Set(sessions).size).toBe(5);
    const linked = await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE account_id = ?")
      .bind(accounts.results[0]!.id).first<{ count: number }>();
    expect(linked?.count).toBe(5);
    const consumed = await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_tokens WHERE account_id = ? AND used = 1")
      .bind(accounts.results[0]!.id).first<{ count: number }>();
    expect(consumed?.count).toBe(5);
  });

  it("fails closed without logging sign-in links when production email is unavailable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const email = `missing-email-${crypto.randomUUID()}@example.test`;
    try {
      const response = await worker.fetch(new Request("https://reefwire.ai/v1/auth/start", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }),
      }), { ...env, DEV_MODE: "0", EMAIL: undefined } as unknown as Env);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: "email_unavailable" });
      expect(log).not.toHaveBeenCalled();
      const account = await env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).first();
      expect(account).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it("rejects blank mail cursors and allows an omitted cursor", async () => {
    const user = await createUser("poller");
    for (const query of ["?after", "?after=", "?after=%20%09"]) {
      const response = await deviceApi(user, `/v1/mail${query}`);
      expect.soft(response.status, query).toBe(400);
      expect.soft(await bodyOf(response), query).toEqual({ error: "invalid_after" });
    }
    expect((await deviceApi(user, "/v1/mail")).status).toBe(200);
    expect((await deviceApi(user, "/v1/mail?after=0")).status).toBe(200);
  });

  it("runs signup, code pairing, WS/poll delivery, ack, receipt passthrough, and deletion", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "code-only");
    const code = await mintCode(bob);
    await becomeFriends(alice, bob, code);

    const wsResponse = await deviceApi(bob, "/v1/mail/ws", { websocket: true });
    expect(wsResponse.status).toBe(101);
    const socket = wsResponse.webSocket;
    expect(socket).toBeTruthy();
    socket!.accept();
    const pushed = new Promise<string>((resolve) => socket!.addEventListener("message", (event) => resolve(String(event.data)), { once: true }));

    const id = nextId();
    const envelope = seal({
      id, from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "encrypted hello" },
      senderSigningSecretKey: alice.identity.signing.secretKey,
      recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
    });
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: envelope })).status).toBe(202);
    await expect(pushed).resolves.toContain(id);

    const polled = await deviceApi(bob, "/v1/mail?after=0");
    const inbox = await bodyOf<{ entries: Array<{ seq: number; peer: string; id: string; kind: string }>; cursor: number }>(polled);
    expect(inbox.entries).toMatchObject([{ peer: alice.handle, id, kind: "message" }]);
    const afterCursor = await bodyOf<{ entries: unknown[] }>(await deviceApi(bob, `/v1/mail?after=${inbox.cursor}`));
    expect(afterCursor.entries).toEqual([]);

    const receipt = receiptFor(bob, id);
    const ack = await deviceApi(bob, `/v1/mail/${alice.handle}/ack`, { method: "POST", body: { id, receipt } });
    expect(ack.status).toBe(200);
    const duplicateAck = await deviceApi(bob, `/v1/mail/${alice.handle}/ack`, { method: "POST", body: { id, receipt } });
    expect(await bodyOf<{ result: string }>(duplicateAck)).toMatchObject({ result: "cached" });

    const senderPoll = await deviceApi(alice, "/v1/mail?after=0");
    const senderInbox = await bodyOf<{ entries: Array<{ peer: string; id: string; kind: string }> }>(senderPoll);
    expect(senderInbox.entries).toMatchObject([{ peer: bob.handle, id, kind: "receipt" }]);
    const afterAck = await bodyOf<{ entries: unknown[] }>(await deviceApi(bob, "/v1/mail?after=0"));
    expect(afterAck.entries).toEqual([]);
    socket!.close();
  });

  it("enforces receiver-owned directions for both sorted-pair orientations", async () => {
    const higher = await createUser("zulu", "open");
    const lower = await createUser("alpha", "open");
    await becomeFriends(higher, lower);

    const lowerDefaults = await bodyOf<{ friendships: Array<{ peer: string; inbound_allowed: boolean; outbound_allowed: boolean }> }>(
      await deviceApi(lower, "/v1/friends"),
    );
    const higherDefaults = await bodyOf<{ friendships: Array<{ peer: string; inbound_allowed: boolean; outbound_allowed: boolean }> }>(
      await deviceApi(higher, "/v1/friends"),
    );
    expect(lowerDefaults.friendships).toContainEqual(expect.objectContaining({
      peer: higher.handle,
      inbound_allowed: true,
      outbound_allowed: true,
    }));
    expect(higherDefaults.friendships).toContainEqual(expect.objectContaining({
      peer: lower.handle,
      inbound_allowed: true,
      outbound_allowed: true,
    }));

    for (const body of [
      undefined,
      null,
      [],
      {},
      { inbound_allowed: 0 },
      { inbound_allowed: "false" },
      { inbound_allowed: false, extra: true },
    ]) {
      const invalid = await deviceApi(lower, `/v1/friends/${higher.handle}`, { method: "PATCH", body });
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toEqual({ error: "invalid_request" });
    }

    const disableLower = await deviceApi(lower, `/v1/friends/${higher.handle}`, {
      method: "PATCH",
      body: { inbound_allowed: false },
    });
    expect(disableLower.status).toBe(200);
    await expect(disableLower.json()).resolves.toEqual({ peer: higher.handle, inbound_allowed: false });
    const lowerSide = await env.DB.prepare(`SELECT a_handle, b_handle, a_inbound_allowed, b_inbound_allowed
      FROM friendships WHERE a_handle = ? AND b_handle = ?`).bind(lower.handle, higher.handle)
      .first<{ a_handle: string; b_handle: string; a_inbound_allowed: number; b_inbound_allowed: number }>();
    expect(lowerSide).toMatchObject({
      a_handle: lower.handle,
      b_handle: higher.handle,
      a_inbound_allowed: 0,
      b_inbound_allowed: 1,
    });

    const lowerView = await bodyOf<{ friendships: Array<{ peer: string; inbound_allowed: boolean; outbound_allowed: boolean }> }>(
      await deviceApi(lower, "/v1/friends"),
    );
    const higherView = await bodyOf<{ friendships: Array<{ peer: string; inbound_allowed: boolean; outbound_allowed: boolean }> }>(
      await deviceApi(higher, "/v1/friends"),
    );
    expect(lowerView.friendships).toContainEqual(expect.objectContaining({
      peer: higher.handle,
      inbound_allowed: false,
      outbound_allowed: true,
    }));
    expect(higherView.friendships).toContainEqual(expect.objectContaining({
      peer: lower.handle,
      inbound_allowed: true,
      outbound_allowed: false,
    }));

    const toLower = seal({
      id: nextId(), from: `${higher.handle}#1`, to: `${lower.handle}#1`, body: { text: "disabled direction" },
      senderSigningSecretKey: higher.identity.signing.secretKey,
      recipientEncryptionPublicKey: lower.identity.encryption.publicKey,
    });
    const denied = await deviceApi(higher, `/v1/mail/${lower.handle}`, { method: "POST", body: toLower });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toEqual({ error: "friendship_direction_disabled" });

    const toHigher = seal({
      id: nextId(), from: `${lower.handle}#1`, to: `${higher.handle}#1`, body: { text: "opposite direction" },
      senderSigningSecretKey: lower.identity.signing.secretKey,
      recipientEncryptionPublicKey: higher.identity.encryption.publicKey,
    });
    expect((await deviceApi(lower, `/v1/mail/${higher.handle}`, { method: "POST", body: toHigher })).status).toBe(202);

    expect((await deviceApi(lower, `/v1/friends/${higher.handle}`, {
      method: "PATCH",
      body: { inbound_allowed: true },
    })).status).toBe(200);
    const restored = seal({
      id: nextId(), from: `${higher.handle}#1`, to: `${lower.handle}#1`, body: { text: "restored direction" },
      senderSigningSecretKey: higher.identity.signing.secretKey,
      recipientEncryptionPublicKey: lower.identity.encryption.publicKey,
    });
    expect((await deviceApi(higher, `/v1/mail/${lower.handle}`, { method: "POST", body: restored })).status).toBe(202);

    const patch = await makeDeviceRequest(higher, `/v1/friends/${lower.handle}`, {
      method: "PATCH",
      body: { inbound_allowed: false },
    });
    const replay = patch.clone();
    const replayBody = await replay.text();
    expect((await SELF.fetch(patch)).status).toBe(200);
    expect((await SELF.fetch(replay.url, {
      method: replay.method,
      headers: replay.headers,
      body: replayBody,
    })).status).toBe(409);
    const higherSide = await env.DB.prepare(`SELECT a_handle, b_handle, a_inbound_allowed, b_inbound_allowed
      FROM friendships WHERE a_handle = ? AND b_handle = ?`).bind(lower.handle, higher.handle)
      .first<{ a_handle: string; b_handle: string; a_inbound_allowed: number; b_inbound_allowed: number }>();
    expect(higherSide).toMatchObject({ a_inbound_allowed: 1, b_inbound_allowed: 0 });

    const nowToHigher = seal({
      id: nextId(), from: `${lower.handle}#1`, to: `${higher.handle}#1`, body: { text: "other disabled direction" },
      senderSigningSecretKey: lower.identity.signing.secretKey,
      recipientEncryptionPublicKey: higher.identity.encryption.publicKey,
    });
    expect((await deviceApi(lower, `/v1/mail/${higher.handle}`, { method: "POST", body: nowToHigher })).status).toBe(403);
  });

  it("authenticates permission updates and cannot alter inactive friendships", async () => {
    const alice = await createUser("permissions-alice", "open");
    const bob = await createUser("permissions-bob", "open");
    const path = `/v1/friends/${bob.handle}`;
    const body = { inbound_allowed: false };
    expect((await api(path, { method: "PATCH", body, session: alice.session })).status).toBe(401);
    expect((await deviceApi(alice, path, { method: "PATCH", body, identity: bob.identity })).status).toBe(401);
    expect((await deviceApi(alice, path, { method: "PATCH", body })).status).toBe(403);
    await deviceApi(alice, "/v1/friends/request", { method: "POST", body: { to: bob.handle } });
    expect((await deviceApi(alice, path, { method: "PATCH", body })).status).toBe(403);
    await deviceApi(bob, "/v1/friends/respond", { method: "POST", body: friendshipResponseBody(alice, true) });
    const signed = await makeDeviceRequest(alice, path, { method: "PATCH", body });
    const tampered = new Request(signed.url, {
      method: signed.method, headers: signed.headers, body: JSON.stringify({ inbound_allowed: true }),
    });
    expect((await SELF.fetch(tampered)).status).toBe(401);
    expect((await SELF.fetch(signed)).status).toBe(200);
    expect((await deviceApi(alice, path, { method: "DELETE" })).status).toBe(204);
    const blocked = await deviceApi(alice, path, { method: "PATCH", body: { inbound_allowed: true } });
    expect(blocked.status).toBe(403);
    await expect(blocked.json()).resolves.toEqual({ error: "friendship_not_active" });
  });

  it("keeps accepted messages deliverable and receipts routable after inbound is disabled", async () => {
    const alice = await createUser("queued-alice", "open");
    const bob = await createUser("queued-bob", "open");
    await becomeFriends(alice, bob);

    const id = nextId();
    const queued = seal({
      id, from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "already accepted" },
      senderSigningSecretKey: alice.identity.signing.secretKey,
      recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
    });
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: queued })).status).toBe(202);
    expect((await deviceApi(bob, `/v1/friends/${alice.handle}`, {
      method: "PATCH",
      body: { inbound_allowed: false },
    })).status).toBe(200);

    const inbox = await bodyOf<{ entries: Array<{ peer: string; id: string; kind: string }> }>(
      await deviceApi(bob, "/v1/mail?after=0"),
    );
    expect(inbox.entries).toMatchObject([{ peer: alice.handle, id, kind: "message" }]);
    const receipt = receiptFor(bob, id);
    const ack = await deviceApi(bob, `/v1/mail/${alice.handle}/ack`, { method: "POST", body: { id, receipt } });
    expect(ack.status).toBe(200);
    const senderInbox = await bodyOf<{ entries: Array<{ peer: string; id: string; kind: string }> }>(
      await deviceApi(alice, "/v1/mail?after=0"),
    );
    expect(senderInbox.entries).toMatchObject([{ peer: bob.handle, id, kind: "receipt" }]);

    const newEnvelope = seal({
      id: nextId(), from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "newly denied" },
      senderSigningSecretKey: alice.identity.signing.secretKey,
      recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
    });
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: newEnvelope })).status).toBe(403);
  });

  it("uses one recipient inbox and socket for messages from distinct peers", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    const carol = await createUser("carol", "open");
    await becomeFriends(alice, bob);
    await becomeFriends(carol, bob);

    const wsResponse = await deviceApi(bob, "/v1/mail/ws", { websocket: true });
    const socket = wsResponse.webSocket!;
    socket.accept();
    const pushed = new Promise<Array<{ peer: string; kind: string }>>((resolve) => {
      const entries: Array<{ peer: string; kind: string }> = [];
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { entry: { peer: string; kind: string } };
        entries.push(frame.entry);
        if (entries.length === 2) resolve(entries);
      });
    });

    for (const sender of [alice, carol]) {
      const envelope = seal({
        id: nextId(), from: `${sender.handle}#1`, to: `${bob.handle}#1`, body: { text: `from ${sender.handle}` },
        senderSigningSecretKey: sender.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
      });
      expect((await deviceApi(sender, `/v1/mail/${bob.handle}`, { method: "POST", body: envelope })).status).toBe(202);
    }
    const frames = await pushed;
    expect(new Set(frames.map((entry) => entry.peer))).toEqual(new Set([alice.handle, carol.handle]));
    expect(frames.every((entry) => entry.kind === "message")).toBe(true);
    const inbox = await bodyOf<{ entries: Array<{ peer: string }> }>(await deviceApi(bob, "/v1/mail?after=0"));
    expect(new Set(inbox.entries.map((entry) => entry.peer))).toEqual(new Set([alice.handle, carol.handle]));
    const ids = await listDurableObjectIds(env.MAILBOX);
    expect(ids.some((id) => id.equals(env.MAILBOX.idFromName(bob.handle)))).toBe(true);
    expect(ids.some((id) => id.equals(env.MAILBOX.idFromName(alice.handle)))).toBe(false);
    expect(ids.some((id) => id.equals(env.MAILBOX.idFromName(carol.handle)))).toBe(false);

    expect((await deviceApi(bob, `/v1/friends/${alice.handle}`, { method: "DELETE" })).status).toBe(204);
    const afterRemoval = await bodyOf<{ entries: Array<{ peer: string }> }>(await deviceApi(bob, "/v1/mail?after=0"));
    expect(afterRemoval.entries.map((entry) => entry.peer)).toEqual([carol.handle]);
    socket.close();
  });

  it("returns identical anti-enumeration responses", async () => {
    const alice = await createUser("alice", "open");
    const closed = await createUser("closed", "code-only");
    const missing = await deviceApi(alice, "/v1/friends/request", { method: "POST", body: { to: "does-not-exist" } });
    const badCode = await deviceApi(alice, "/v1/friends/request", { method: "POST", body: { to: closed.handle, code: "WRONG" } });
    expect(missing.status).toBe(202);
    expect(badCode.status).toBe(202);
    expect(await missing.text()).toBe(await badCode.text());
  });

  it("only lets the named device request a friendship once, even on an open account", async () => {
    const leo = await createUser("leo");
    const mira = await createUser("mira");
    const other = await createUser("other");
    const mint = async () => bodyOf<{ invite: string }>(await deviceApi(leo, "/v1/friend-invites", {
      method: "POST", body: { to: mira.handle },
    }));
    const request = (user: typeof mira, invite: string) => deviceApi(user, "/v1/friends/request", {
      method: "POST", body: { to: leo.handle, invite },
    });
    const { invite: stale } = await mint();
    await env.DB.prepare("UPDATE handles SET key_epoch = key_epoch + 1 WHERE handle = ?").bind(mira.handle).run();
    expect((await request(mira, stale)).status).toBe(400);
    const { invite } = await mint();
    expect((await request(other, invite)).status).toBe(400);
    const attempts = await Promise.all([request(mira, invite), request(mira, invite)]);
    expect(attempts.map((response) => response.status).sort()).toEqual([202, 400]);
    const { friendships } = await bodyOf<{ friendships: Array<{ peer: string; status: string }> }>(await deviceApi(leo, "/v1/friends"));
    expect(friendships).toMatchObject([{ peer: mira.handle, status: "pending" }]);
    expect((await deviceApi(leo, "/v1/friends/respond", {
      method: "POST", body: friendshipResponseBody(mira, true, 2),
    })).status).toBe(200);
  });

  it("lets a named invite replace a mutual friend but still requires approval", async () => {
    const leo = await createUser("leo", "friends-of-friends");
    const mira = await createUser("mira");
    const { invite } = await bodyOf<{ invite: string }>(await deviceApi(leo, "/v1/friend-invites", {
      method: "POST", body: { to: mira.handle },
    }));
    const request = (user: typeof mira, link?: string) => deviceApi(user, "/v1/friends/request", {
      method: "POST", body: { to: leo.handle, invite: link },
    });
    await request(mira);
    expect((await request(mira, "0".repeat(64))).status).toBe(400);
    expect((await request(await createUser("other"), invite)).status).toBe(400);
    expect(await bodyOf(await deviceApi(leo, "/v1/friends"))).toMatchObject({ friendships: [] });

    expect((await request(mira, invite)).status).toBe(202);
    expect(await bodyOf(await deviceApi(leo, "/v1/friends"))).toMatchObject({
      friendships: [{ peer: mira.handle, status: "pending" }],
    });
  });

  it("enforces code-only, friends-of-friends, and open policies", async () => {
    const alice = await createUser("alice", "open");
    const open = await createUser("open-user", "open");
    await becomeFriends(alice, open);

    const codeOnly = await createUser("code-user", "code-only");
    const denied = await deviceApi(alice, "/v1/friends/request", { method: "POST", body: { to: codeOnly.handle } });
    expect((await bodyOf<{ status: string }>(denied)).status).toBe("pending");
    expect((await deviceApi(codeOnly, "/v1/friends/respond", { method: "POST", body: friendshipResponseBody(alice, true) })).status).toBe(404);
    await becomeFriends(alice, codeOnly, await mintCode(codeOnly));

    const mutual = await createUser("mutual", "open");
    const fof = await createUser("fof-user", "open");
    await becomeFriends(alice, mutual);
    await becomeFriends(mutual, fof);
    await env.DB.prepare("UPDATE handles SET request_policy = 'friends-of-friends' WHERE handle = ?").bind(fof.handle).run();
    const fofRequest = await deviceApi(alice, "/v1/friends/request", { method: "POST", body: { to: fof.handle } });
    expect(fofRequest.status).toBe(202);
    expect((await deviceApi(fof, "/v1/friends/respond", { method: "POST", body: friendshipResponseBody(alice, true) })).status).toBe(200);
    const friends = await bodyOf<{ friendships: Array<{ peer: string; vouching_mutual: string | null }> }>(await deviceApi(alice, "/v1/friends"));
    expect(friends.friendships.find((item) => item.peer === fof.handle)?.vouching_mutual).toBe(mutual.handle);
  });

  it("reports exact legacy friendship responses without changing the pending request", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    expect((await deviceApi(alice, "/v1/friends/request", {
      method: "POST",
      body: { to: bob.handle },
    })).status).toBe(202);
    const inactiveDirection = await deviceApi(bob, `/v1/friends/${alice.handle}`, {
      method: "PATCH",
      body: { inbound_allowed: false },
    });
    expect(inactiveDirection.status).toBe(403);
    await expect(inactiveDirection.json()).resolves.toEqual({ error: "friendship_not_active" });

    for (const accept of [true, false]) {
      const response = await deviceApi(bob, "/v1/friends/respond", {
        method: "POST",
        body: { peer: alice.handle, accept },
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: "client_upgrade_required" });
    }

    const nearMiss = await deviceApi(bob, "/v1/friends/respond", {
      method: "POST",
      body: { peer: alice.handle, accept: true, extra: true },
    });
    expect(nearMiss.status).toBe(400);
    await expect(nearMiss.json()).resolves.toEqual({ error: "invalid_request" });

    const pending = await bodyOf<{ friendships: Array<{ peer: string; status: string }> }>(
      await deviceApi(bob, "/v1/friends"),
    );
    expect(pending.friendships).toContainEqual(expect.objectContaining({
      peer: alice.handle,
      status: "pending",
    }));
  });

  it("activates a friendship only for the exact peer keys that were approved", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    expect((await deviceApi(alice, "/v1/friends/request", {
      method: "POST",
      body: { to: bob.handle },
    })).status).toBe(202);
    const approvedSnapshot = friendshipResponseBody(alice, true);

    const rotated = generateIdentity();
    const signedRotation = signRotation({
      newEd25519Pub: rotated.signing.publicKey,
      newX25519Pub: rotated.encryption.publicKey,
      newEpoch: 2,
    }, alice.identity.signing.secretKey);
    expect((await deviceApi(alice, `/v1/handles/${alice.handle}/rotate`, {
      method: "POST",
      body: { signedRotation },
    })).status).toBe(200);
    alice.identity = rotated;

    const staleAcceptance = await deviceApi(bob, "/v1/friends/respond", {
      method: "POST",
      body: approvedSnapshot,
    });
    expect(staleAcceptance.status).toBe(409);
    await expect(staleAcceptance.json()).resolves.toEqual({ error: "friendship_changed" });
    const pending = await bodyOf<{ friendships: Array<{ peer: string; status: string; key_epoch: number }> }>(
      await deviceApi(bob, "/v1/friends"),
    );
    expect(pending.friendships).toContainEqual(expect.objectContaining({
      peer: alice.handle,
      status: "pending",
      key_epoch: 2,
    }));

    expect((await deviceApi(bob, "/v1/friends/respond", {
      method: "POST",
      body: friendshipResponseBody(alice, true, 2),
    })).status).toBe(200);
  });

  it("supports planned rotation and blocks recovery mail until peer reapproval", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    await becomeFriends(alice, bob);
    const planned = generateIdentity();
    const signedRotation = signRotation({
      newEd25519Pub: planned.signing.publicKey, newX25519Pub: planned.encryption.publicKey, newEpoch: 2,
    }, alice.identity.signing.secretKey);
    const plannedResponse = await deviceApi(alice, `/v1/handles/${alice.handle}/rotate`, { method: "POST", body: { signedRotation } });
    expect(plannedResponse.status).toBe(200);
    alice.identity = planned;

    const recovered = generateIdentity();
    const recovery = await api(`/v1/handles/${alice.handle}/rotate`, {
      method: "POST", session: alice.session,
      body: { recovery: { newEd25519Pub: recovered.signing.publicKey, newX25519Pub: recovered.encryption.publicKey } },
    });
    expect(await bodyOf<{ key_epoch: number; reapproval_required: number }>(recovery)).toMatchObject({ key_epoch: 3, reapproval_required: 1 });
    alice.identity = recovered;
    const blockedEnvelope = seal({
      id: nextId(), from: `${alice.handle}#3`, to: `${bob.handle}#1`, body: { text: "blocked during recovery" },
      senderSigningSecretKey: alice.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
    });
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: blockedEnvelope })).status).toBe(403);
    expect((await deviceApi(alice, "/v1/friends/respond", { method: "POST", body: friendshipResponseBody(bob, true) })).status).toBe(403);
    expect((await deviceApi(bob, "/v1/friends/respond", { method: "POST", body: friendshipResponseBody(alice, true, 3) })).status).toBe(200);
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: blockedEnvelope })).status).toBe(202);
    expect((await deviceApi(bob, "/v1/mail?after=0")).status).toBe(200);
  });

  it("returns 429 at the per-pair burst limit", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    await becomeFriends(alice, bob);
    // Keep every request in one rate window, including when the wall clock crosses a minute.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const send = async (body: unknown) => worker.fetch(
      await makeDeviceRequest(alice, `/v1/mail/${bob.handle}`, { method: "POST", body }), env,
    );
    try {
      for (let index = 0; index < 20; index++) {
        const envelope = seal({
          id: nextId(), from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: `mail ${index}` },
          senderSigningSecretKey: alice.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
        });
        expect((await send(envelope)).status).toBe(202);
      }
      const overflow = seal({
        id: nextId(), from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "overflow" },
        senderSigningSecretKey: alice.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
      });
      expect((await send(overflow)).status).toBe(429);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects oversized envelopes before crypto verification", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    await becomeFriends(alice, bob);
    const envelope = seal({
      id: nextId(), from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "small" },
      senderSigningSecretKey: alice.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
    });
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: { ...envelope, ct: "A".repeat(50_000) } })).status).toBe(413);
  });

  it("forwards envelope v2 and undeliverable receipts without reading them", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    await becomeFriends(alice, bob);
    const resign = (version: number) => {
      const { sig: _sig, ...sealed } = seal({
        id: nextId(), from: `${alice.handle}#1`, to: `${bob.handle}#1`, body: { text: "sealed" },
        senderSigningSecretKey: alice.identity.signing.secretKey, recipientEncryptionPublicKey: bob.identity.encryption.publicKey,
      });
      const unsigned = { ...sealed, v: version };
      return { ...unsigned, sig: base64(ed25519.sign(canonicalBytes(unsigned), fromBase64url(alice.identity.signing.secretKey))) };
    };
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: resign(3) })).status).toBe(400);
    const envelope = resign(2);
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: envelope })).status).toBe(202);

    const receipt = signReceipt({
      id: envelope.id, bodyHash: await sha256Hex(canonicalBytes(envelope)), auditHead: "b".repeat(64), status: "rejected", category: "undeliverable",
    }, bob.identity.signing.secretKey);
    expect((await deviceApi(bob, `/v1/mail/${alice.handle}/ack`, { method: "POST", body: { id: envelope.id, receipt } })).status).toBe(200);
    const senderInbox = await bodyOf<{ entries: Array<{ id: string; kind: string; receipt: unknown }> }>(await deviceApi(alice, "/v1/mail?after=0"));
    expect(senderInbox.entries).toMatchObject([{ id: envelope.id, kind: "receipt", receipt }]);
  });

  it("rejects empty, null, and deeply nested mail bodies as validation errors", async () => {
    const alice = await createUser("alice", "open");
    const bob = await createUser("bob", "open");
    await becomeFriends(alice, bob);
    let nested: unknown = { leaf: true };
    for (let index = 0; index < 4000; index++) nested = { n: nested };
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST" })).status).toBe(400);
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: null })).status).toBe(400);
    expect((await deviceApi(alice, `/v1/mail/${bob.handle}`, { method: "POST", body: nested })).status).toBe(400);
  });

  it("rejects malformed path escapes without server errors", async () => {
    const alice = await createUser("path-input", "open");
    for (const path of ["/v1/handles/%ZZ/rotate", "/v1/mail/%ZZ", "/v1/mail/%ZZ/ack"]) {
      const response = await deviceApi(alice, path, { method: "POST", body: {} });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_path" });
    }
    const response = await deviceApi(alice, "/v1/friends/%ZZ", { method: "DELETE" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_path" });
    expect((await SELF.fetch("https://example.test/v1/friends/%ZZ", { method: "DELETE" })).status).toBe(401);
    const patch = await deviceApi(alice, "/v1/friends/%ZZ", { method: "PATCH", body: { inbound_allowed: false } });
    expect(patch.status).toBe(400);
    await expect(patch.json()).resolves.toEqual({ error: "invalid_path" });

    const rotation = await SELF.fetch("https://example.test/v1/handles/%ZZ/rotate", { method: "POST" });
    expect(rotation.status).toBe(400);
    await expect(rotation.json()).resolves.toEqual({ error: "invalid_path" });
  });

  it("rejects null signed rotations without changing the registered keys", async () => {
    const alice = await createUser("rotation-input", "open");
    const response = await deviceApi(alice, `/v1/handles/${alice.handle}/rotate`, {
      method: "POST", body: { signedRotation: null },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_rotation" });
    const row = await env.DB.prepare("SELECT ed25519_pub, x25519_pub, key_epoch FROM handles WHERE handle = ?")
      .bind(alice.handle).first();
    expect(row).toEqual({ ed25519_pub: alice.identity.signing.publicKey, x25519_pub: alice.identity.encryption.publicKey, key_epoch: 1 });
  });

  it("rejects unsigned, badly signed, and replayed device requests", async () => {
    const alice = await createUser("alice", "open");
    expect((await SELF.fetch("https://example.test/v1/friends")).status).toBe(401);
    expect((await SELF.fetch("https://example.test/v1/unknown")).status).toBe(404);
    const other = generateIdentity();
    expect((await deviceApi(alice, "/v1/friends", { identity: other })).status).toBe(401);
    const request = await makeDeviceRequest(alice, "/v1/friends");
    const replay = request.clone();
    expect((await SELF.fetch(request)).status).toBe(200);
    expect((await SELF.fetch(replay.url, { method: replay.method, headers: replay.headers })).status).toBe(409);
  });
});
