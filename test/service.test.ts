import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MailError } from "../src/core/errors";
import type { Keychain } from "../src/core/keychain";
import { createMailService, type MailService } from "../src/core/service";
import type {
  Backend,
  BackendFactory,
  ImapCredentials,
  InboxResult,
  MailDetail,
} from "../src/core/types";

interface Harness {
  service: MailService;
  store: Map<string, unknown>;
  keychain: Keychain & { entries: Map<string, string> };
  logs: string[];
  credentialsUsed: ImapCredentials[];
  dump(): string;
}

const makeHarness = (options: {
  verifyError?: unknown;
  inbox?: InboxResult | ((query: { limit: number; unreadOnly: boolean }) => InboxResult);
  read?: MailDetail;
}): Harness => {
  const store = new Map<string, unknown>();
  const logs: string[] = [];
  const entries = new Map<string, string>();
  const credentialsUsed: ImapCredentials[] = [];

  const backendFactory: BackendFactory = (credentials): Backend => {
    credentialsUsed.push(credentials);
    const inboxResult = (query: { limit: number; unreadOnly: boolean }): InboxResult =>
      typeof options.inbox === "function"
        ? options.inbox(query)
        : (options.inbox ?? {
            account: { id: "x", address: credentials.username, provider: "gmail" },
            uidValidity: "1",
            messages: [],
            total: 0,
            unread: 0,
            needsReply: 0,
            truncated: false,
          });
    return {
      async verify() {
        if (options.verifyError !== undefined) throw options.verifyError;
      },
      async inbox(query) {
        const result = inboxResult(query);
        return {
          uidValidity: result.uidValidity,
          messages: result.messages,
          total: result.total,
          unread: result.unread,
        };
      },
      async search(_query, _limit) {
        const result = inboxResult({ limit: 20, unreadOnly: false });
        return {
          uidValidity: result.uidValidity,
          messages: result.messages,
          total: result.total,
          unread: result.unread,
        };
      },
      async read(uid) {
        if (options.read === undefined) throw new MailError("not-found");
        return { ...options.read, uid };
      },
      async folders() {
        return [];
      },
      async markRead({ uids }) {
        return { results: uids.map((uid) => ({ uid, ok: true })) };
      },
      async move({ uids, folder }) {
        return { folder, targetUidValidity: null, results: uids.map((uid) => ({ uid, ok: true })) };
      },
    };
  };

  const keychain: Harness["keychain"] = {
    entries,
    async get(key) {
      return entries.get(key) ?? null;
    },
    async set(key, secret) {
      entries.set(key, secret);
    },
    async delete(key) {
      entries.delete(key);
    },
  };

  const service = createMailService({
    storage: {
      async get(key) {
        return store.has(key) ? structuredClone(store.get(key)) : null;
      },
      async set(key, value) {
        store.set(key, structuredClone(value));
        return value;
      },
    },
    keychain,
    backend: backendFactory,
    log: {
      debug: (...parts) => logs.push(parts.join(" ")),
      info: (...parts) => logs.push(parts.join(" ")),
      warn: (...parts) => logs.push(parts.join(" ")),
      error: (...parts) => logs.push(parts.join(" ")),
    },
  });

  return {
    service,
    store,
    keychain,
    logs,
    credentialsUsed,
    dump: () => JSON.stringify([...store.entries()]),
  };
};

const summary = (uid: number, unread = false) => ({
  uid,
  from: { name: "Sender", address: "sender@example.com" },
  subject: `Subject ${uid}`,
  date: "2026-11-12T00:00:00.000Z",
  unread,
  hasAttachments: false,
  snippet: `Body ${uid}`,
  needsReply: false,
});

const account = {
  provider: "gmail" as const,
  address: "you@gmail.com",
  password: "app-specific-secret",
};

describe("account flow", () => {
  it("verifies first, then stores the account without the password", async () => {
    const harness = makeHarness({});
    const result = await harness.service.saveAccount(account);

    expect(harness.credentialsUsed[0]!.password).toBe(account.password);
    expect(harness.keychain.entries.get(result.account.id)).toBe(account.password);
    expect(harness.dump()).not.toContain(account.password);
    expect(JSON.stringify(result)).not.toContain(account.password);
    expect(result.accounts).toHaveLength(1);
    expect(harness.logs.join("\n")).not.toContain(account.password);
  });

  it("leaves no trace when the password is rejected", async () => {
    const harness = makeHarness({
      verifyError: { authenticationFailed: true, responseText: `rejected ${account.password}` },
    });
    let failure: MailError | null = null;
    try {
      await harness.service.saveAccount(account);
    } catch (error) {
      failure = error as MailError;
    }
    expect(failure).toMatchObject({ kind: "auth" });
    expect(failure!.message).not.toContain(account.password);
    expect(harness.keychain.entries.size).toBe(0);
    expect(harness.store.size).toBe(0);
  });

  it("reuses the saved password when an edit leaves it blank", async () => {
    const harness = makeHarness({});
    const first = await harness.service.saveAccount(account);
    const edited = await harness.service.saveAccount({
      ...account,
      id: first.account.id,
      address: "other@gmail.com",
      password: "",
    });

    expect(edited.account.id).toBe(first.account.id);
    expect(edited.account.address).toBe("other@gmail.com");
    expect(harness.keychain.entries.get(first.account.id)).toBe(account.password);
    expect(harness.credentialsUsed.at(-1)!.password).toBe(account.password);
  });

  it("deletes the account, its password and its markers together", async () => {
    const harness = makeHarness({
      inbox: {
        account: { id: "x", address: account.address, provider: "gmail" },
        uidValidity: "3",
        messages: [summary(1)],
        total: 1,
        unread: 0,
        needsReply: 0,
        truncated: false,
      },
    });
    const saved = await harness.service.saveAccount(account);
    await harness.service.api.inbox({ account: saved.account.id });
    await harness.service.flag({
      accountId: saved.account.id,
      uid: 1,
      uidValidity: "3",
      needsReply: true,
    });

    await harness.service.deleteAccount({ id: saved.account.id });
    expect(harness.keychain.entries.size).toBe(0);
    expect(harness.dump()).not.toContain(saved.account.id);
    expect(harness.store.get("accounts")).toEqual([]);

    const list = await harness.service.listAccountsView();
    expect(list).toEqual([]);
  });
});

describe("inbox and markers", () => {
  const inboxResult = (uidValidity: string): InboxResult => ({
    account: { id: "x", address: account.address, provider: "gmail" },
    uidValidity,
    messages: [summary(1, true), summary(2)],
    total: 2,
    unread: 1,
    needsReply: 0,
    truncated: false,
  });

  const seeded = async (inbox: InboxResult) => {
    const harness = makeHarness({ inbox });
    const saved = await harness.service.saveAccount(account);
    return { harness, id: saved.account.id };
  };

  it("annotates messages with local needs-reply markers", async () => {
    const { harness, id } = await seeded(inboxResult("3"));
    const first = await harness.service.api.inbox({ account: id });
    expect(first.messages.every((message) => !message.needsReply)).toBe(true);
    expect(first.needsReply).toBe(0);

    await harness.service.flag({
      accountId: id,
      uid: 1,
      uidValidity: "3",
      needsReply: true,
    });
    const second = await harness.service.api.inbox({ account: id });
    expect(second.messages.find((message) => message.uid === 1)!.needsReply).toBe(true);
    expect(second.needsReply).toBe(1);

    const list = await harness.service.listAccountsView();
    expect(list[0]!.needsReplyCount).toBe(1);
  });

  it("drops markers when UIDVALIDITY changes", async () => {
    const { harness, id } = await seeded(inboxResult("3"));
    await harness.service.flag({
      accountId: id,
      uid: 1,
      uidValidity: "3",
      needsReply: true,
    });

    const changed = makeHarness({ inbox: inboxResult("4") });
    // Reuse the same storage and keychain, as a restarted process would.
    const accountRecord = (harness.store.get("accounts") as Array<{ id: string }>)[0]!;
    changed.store.set("accounts", harness.store.get("accounts"));
    changed.store.set("pending", harness.store.get("pending"));
    changed.keychain.entries.set(accountRecord.id, account.password);

    const result = await changed.service.api.inbox({ account: accountRecord.id });
    expect(result.messages.every((message) => !message.needsReply)).toBe(true);
    expect(result.needsReply).toBe(0);
    const stored = changed.store.get("pending") as Record<string, { uids: number[] }>;
    expect(stored[accountRecord.id]!.uids).toEqual([]);
  });

  it("does not call a complete unread list truncated", async () => {
    const harness = makeHarness({ inbox: inboxResult("3") });
    const saved = await harness.service.saveAccount(account);
    const result = await harness.service.api.inbox({
      account: saved.account.id,
      limit: 20,
      unreadOnly: true,
    });
    expect(result.truncated).toBe(false);
  });

  it("refuses to delete without an account id", async () => {
    const harness = makeHarness({});
    await expect(harness.service.deleteAccount({})).rejects.toMatchObject({
      kind: "config",
    });
  });

  it("clamps the limit and passes the unread filter", async () => {
    const seen: Array<{ limit: number; unreadOnly: boolean }> = [];
    const harness = makeHarness({
      inbox: (query) => {
        seen.push(query);
        return inboxResult("3");
      },
    });
    const saved = await harness.service.saveAccount(account);
    await harness.service.api.inbox({ account: saved.account.id, limit: 999 });
    await harness.service.api.inbox({
      account: saved.account.id,
      limit: 0,
      unreadOnly: true,
    });
    expect(seen).toEqual([
      { limit: 50, unreadOnly: false },
      { limit: 1, unreadOnly: true },
    ]);
  });
});

describe("move without a reported folder version", () => {
  it("says what to do before undoing, and logs null rather than a guess", async () => {
    const harness = makeHarness({});
    await harness.service.saveAccount(account);
    const moved = await harness.service.api.move({
      uidValidity: "1",
      uids: [3],
      folder: "Archive",
    });
    expect(moved.moved).toBe(1);
    expect(moved.operation!.targetUidValidity).toBeNull();
    expect(moved.note).toContain("mail_folders");
  });
});

describe("service surface", () => {
  it("provides the 9 non-destructive read and write methods", async () => {
    const harness = makeHarness({});
    expect(Object.keys(harness.service.api).sort()).toEqual([
      "accountsList",
      "folders",
      "inbox",
      "list",
      "markRead",
      "move",
      "operations",
      "read",
      "search",
    ]);
    const list = await harness.service.api.accountsList({});
    expect(list).toEqual({ count: 0, accounts: [] });
  });

  it("returns headers and plain text from read, never the password", async () => {
    const harness = makeHarness({
      read: {
        uid: 1,
        headers: {
          from: { name: "Sender", address: "sender@example.com" },
          to: [{ name: null, address: account.address }],
          cc: [],
          subject: "Hello",
          date: "2026-11-12T00:00:00.000Z",
          messageId: "<x@example.com>",
          inReplyTo: null,
        },
        text: "plain body",
        truncated: false,
        attachments: [],
        unread: true,
        needsReply: false,
      },
    });
    const saved = await harness.service.saveAccount(account);
    const read = await harness.service.api.read({ account: saved.account.id, uid: 1 });
    expect(read).toMatchObject({
      uid: 1,
      text: "plain body",
      headers: { subject: "Hello" },
    });
    expect(JSON.stringify(read)).not.toContain(account.password);
  });

  it("requires a search query", async () => {
    const harness = makeHarness({});
    await expect(harness.service.api.search({ query: "  " })).rejects.toMatchObject({
      kind: "config",
    });
  });

  it("fails clearly when no account exists", async () => {
    const harness = makeHarness({});
    await expect(harness.service.api.inbox({})).rejects.toMatchObject({
      kind: "config",
    });
  });

  it("wraps a missing keychain entry as a config problem", async () => {
    const harness = makeHarness({});
    harness.store.set("accounts", [
      {
        id: randomUUID(),
        provider: "gmail",
        address: "you@gmail.com",
        username: "you@gmail.com",
        host: "imap.gmail.com",
        port: 993,
        secure: true,
        createdAt: "2026-11-12T00:00:00.000Z",
      },
    ]);
    await expect(harness.service.api.inbox({})).rejects.toMatchObject({
      kind: "config",
    });
  });

  it("reads the keychain once per account while the service runs", async () => {
    const harness = makeHarness({});
    const id = randomUUID();
    harness.store.set("accounts", [
      {
        id,
        provider: "gmail",
        address: "you@gmail.com",
        username: "you@gmail.com",
        host: "imap.gmail.com",
        port: 993,
        secure: true,
        createdAt: "2026-11-12T00:00:00.000Z",
      },
    ]);
    harness.keychain.entries.set(id, "app-password");
    const reads: string[] = [];
    const get = harness.keychain.get;
    harness.keychain.get = async (key) => {
      reads.push(key);
      return get(key);
    };

    await harness.service.api.inbox({ account: id });
    await harness.service.api.inbox({ account: id });
    expect(reads).toEqual([id]);
    expect(harness.credentialsUsed.map((used) => used.password)).toEqual([
      "app-password",
      "app-password",
    ]);
  });
});
