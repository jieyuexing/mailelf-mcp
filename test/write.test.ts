import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it } from "vitest";

import { MailError } from "../src/core/errors";
import { createImapBackend } from "../src/core/imap";
import type { Keychain } from "../src/core/keychain";
import { createMailService, type MailApi, type MailService, type MailStorage } from "../src/core/service";
import { PASSWORD, USER, startTestImap, type TestServer } from "./fixtures/imap-server";

interface Setup {
  server: TestServer;
  service: MailService;
  api: MailApi;
  storage: MailStorage;
  store: Map<string, unknown>;
  logs: string[];
  accountId: string;
  uidValidity(): Promise<string>;
}

const open: TestServer[] = [];

const setup = async (options?: Parameters<typeof startTestImap>[0]): Promise<Setup> => {
  const server = await startTestImap(options);
  open.push(server);
  const store = new Map<string, unknown>();
  const logs: string[] = [];
  const entries = new Map<string, string>();
  const keychain: Keychain = {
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
  const storage: MailStorage = {
    async get(key) {
      return store.has(key) ? structuredClone(store.get(key)) : null;
    },
    async set(key, value) {
      store.set(key, structuredClone(value));
      return value;
    },
  };
  const service = createMailService({
    storage,
    keychain,
    backend: createImapBackend,
    log: {
      debug: (...parts) => logs.push(parts.join(" ")),
      info: (...parts) => logs.push(parts.join(" ")),
      warn: (...parts) => logs.push(parts.join(" ")),
      error: (...parts) => logs.push(parts.join(" ")),
    },
  });
  const saved = await service.saveAccount({
    provider: "other",
    address: USER,
    host: "127.0.0.1",
    port: server.port,
    secure: false,
    password: PASSWORD,
  });
  const accountId = saved.account.id;
  return {
    server,
    service,
    api: service.api,
    storage,
    store,
    logs,
    accountId,
    uidValidity: async () => (await service.api.inbox({ account: accountId })).uidValidity!,
  };
};

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

/** What the guard refuses: a mailbox-wide EXPUNGE, a mailbox DELETE, or a CLOSE (which expunges \Deleted). */
const forbidden = (commands: ReadonlyArray<string>): string[] =>
  commands.filter((command) => /^(EXPUNGE|DELETE|CLOSE)\b/i.test(command));

const fail = async (work: () => Promise<unknown>): Promise<MailError> => {
  try {
    await work();
  } catch (error) {
    if (error instanceof MailError) return error;
    throw error;
  }
  throw new Error("Expected the call to fail");
};

const unreadUids = async (api: MailApi, account: string) =>
  (await api.inbox({ account, limit: 50, unreadOnly: true })).messages.map((message) => message.uid).sort();

describe("folders", () => {
  it("lists folders with their special-use marks", async () => {
    const { api, accountId } = await setup();
    const { folders } = await api.folders({ account: accountId });
    const byPath = new Map(folders.map((folder) => [folder.path, folder]));
    expect(byPath.get("INBOX")?.selectable).toBe(true);
    expect(byPath.get("Archive")?.specialUse).toBe("\\Archive");
    expect(byPath.get("Trash")?.specialUse).toBe("\\Trash");
    expect(byPath.get("Projects")?.specialUse).toBeNull();
  });
});

describe("folder versions", () => {
  it("gives every folder that can hold mail its own uidValidity and message count", async () => {
    const { api, accountId } = await setup();
    const { folders } = await api.folders({ account: accountId });
    const byPath = new Map(folders.map((folder) => [folder.path, folder]));
    expect(byPath.get("INBOX")).toMatchObject({ messages: 6 });
    expect(byPath.get("INBOX")!.uidValidity).toMatch(/^\d+$/);
    expect(byPath.get("Archive")).toMatchObject({ messages: 0, hasChildren: false });
    expect(byPath.get("Archive")!.uidValidity).toMatch(/^\d+$/);
    expect(byPath.get("Other")).toMatchObject({ hasChildren: true });
  });

  it("reports the version the folder has, not the one a COPYUID claims", async () => {
    let rewritten = 0;
    const { api, accountId, uidValidity } = await setup({
      rewrite: (text) =>
        text.replace(/COPYUID \d+/g, () => {
          rewritten += 1;
          return "COPYUID 999999";
        }),
    });
    const moved = await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Archive" });
    expect(rewritten).toBeGreaterThan(0);
    const real = (await api.folders({})).folders.find((folder) => folder.path === "Archive")!.uidValidity;
    expect(real).not.toBe("999999");
    expect(moved.operation!.targetUidValidity).toBe(real);
    expect((await api.operations({})).operations[0]!.targetUidValidity).toBe(real);
    expect(moved.note).toBeUndefined();
  });

  it("moves a message back using only what folders and list report", async () => {
    const { api, accountId, uidValidity } = await setup();
    await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Archive" });

    const archive = (await api.folders({})).folders.find((folder) => folder.path === "Archive")!;
    const listed = await api.list({ account: accountId, folder: "Archive" });
    expect(listed.uidValidity).toBe(archive.uidValidity);
    expect(listed.messages).toHaveLength(1);
    expect(listed.messages[0]).toMatchObject({ subject: "合同附件确认", needsReply: false });

    const back = await api.move({
      account: accountId,
      from: "Archive",
      uidValidity: listed.uidValidity!,
      uids: [listed.messages[0]!.uid],
      folder: "INBOX",
    });
    expect(back.moved).toBe(1);
    expect((await api.inbox({ account: accountId })).total).toBe(6);
  });
});

describe("list", () => {
  it("refuses a folder that does not exist or cannot be opened", async () => {
    const { api, accountId } = await setup({
      folders: { Real: {}, "[Mail]": { flags: ["\\Noselect"], folders: { Sub: {} } } },
    });
    for (const folder of ["Missing", "[Mail]"]) {
      const failure = await fail(() => api.list({ account: accountId, folder }));
      expect(failure.kind).toBe("refused");
      expect(failure.message).toContain("mail_folders");
    }
    await expect(api.list({ account: accountId })).rejects.toThrow(/folder/);
    const { folders } = await api.folders({});
    expect(folders.find((folder) => folder.path === "[Mail]")).toMatchObject({
      selectable: false,
      uidValidity: null,
    });
  });

  it("reads a folder without opening it for writing and leaves the inbox reply markers alone", async () => {
    const { service, api, accountId, uidValidity, server } = await setup();
    const validity = await uidValidity();
    await service.flag({ accountId, uid: 1, needsReply: true, uidValidity: validity });
    await api.move({ account: accountId, uidValidity: validity, uids: [4], folder: "Projects" });
    const before = server.commands.length;
    const listed = await api.list({ account: accountId, folder: "Projects", limit: 5 });
    expect(listed).toMatchObject({ folder: "Projects", total: 1, unread: 1, truncated: false });
    expect(server.commands.slice(before).some((command) => /^SELECT\b/i.test(command))).toBe(false);
    expect(server.commands.slice(before).some((command) => /^EXAMINE\b/i.test(command))).toBe(true);
    const accounts = await service.listAccountsView();
    expect(accounts[0]!.needsReplyCount).toBe(1);
    expect((await api.inbox({ account: accountId })).needsReply).toBe(1);
  });
});

describe("a folder that takes no mail", () => {
  it("reports the refusal per UID and points at the subfolders of a container", async () => {
    const { api, accountId, uidValidity } = await setup({ refuseInto: "Other" });
    const result = await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Other" });
    expect(result.moved).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.operation).toBeNull();
    expect(result.results[0]!.error).toContain("Other/Sub");
    expect(result.results[0]!.error).toContain("容器");
    expect((await api.inbox({ account: accountId })).total).toBe(6);
  });

  it("says plainly that the server refused when there is no subfolder to suggest", async () => {
    const { api, accountId, uidValidity } = await setup({ refuseInto: "Projects" });
    const result = await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Projects" });
    expect(result.results[0]!.error).toBe("服务器拒绝把邮件移到「Projects」");
  });

  it("refuses a folder the server marks \\Noselect before sending anything", async () => {
    const { api, accountId, uidValidity, server } = await setup({
      folders: { "[Mail]": { flags: ["\\Noselect"], folders: { Sub: {} } } },
    });
    const failure = await fail(async () =>
      api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "[Mail]" }),
    );
    expect(failure.message).toContain("不能存放邮件");
    expect(server.commands.some((command) => /MOVE|COPY/i.test(command))).toBe(false);
  });
});

describe("markRead", () => {
  it("marks read, reports per UID, and the log lets it be undone", async () => {
    const { api, accountId, uidValidity, store } = await setup();
    const validity = await uidValidity();
    expect(await unreadUids(api, accountId)).toEqual([1, 4, 5]);

    const done = await api.markRead({ account: accountId, uidValidity: validity, uids: [1, 4], read: true });
    expect(done.results).toEqual([
      { uid: 1, ok: true },
      { uid: 4, ok: true },
    ]);
    expect(done.changed).toBe(2);
    expect(await unreadUids(api, accountId)).toEqual([5]);

    const log = await api.operations({ account: accountId });
    expect(log.operations[0]).toMatchObject({ action: "markRead", uids: [1, 4], read: true, from: "INBOX" });

    const undone = await api.markRead({
      account: accountId,
      uidValidity: validity,
      uids: log.operations[0]!.uids,
      read: false,
    });
    expect(undone.changed).toBe(2);
    expect(await unreadUids(api, accountId)).toEqual([1, 4, 5]);
    expect(JSON.stringify([...store.entries()])).not.toContain("合同附件确认");
  });

  it("treats a message already in the requested state as unchanged and unlogged", async () => {
    const { api, accountId, uidValidity } = await setup();
    const result = await api.markRead({
      account: accountId,
      uidValidity: await uidValidity(),
      uids: [2],
      read: true,
    });
    expect(result.results).toEqual([{ uid: 2, ok: true, unchanged: true }]);
    expect(result.changed).toBe(0);
    expect(result.operation).toBeNull();
    expect((await api.operations({})).count).toBe(0);
  });

  it("reports a missing UID alone and still applies the others", async () => {
    const { api, accountId, uidValidity } = await setup();
    const result = await api.markRead({
      account: accountId,
      uidValidity: await uidValidity(),
      uids: [1, 999],
      read: true,
    });
    expect(result.results[0]).toEqual({ uid: 1, ok: true });
    expect(result.results[1]).toMatchObject({ uid: 999, ok: false });
    expect(result.failed).toBe(1);
    expect(await unreadUids(api, accountId)).toEqual([4, 5]);
  });

  it("refuses when uidValidity differs, before anything is written", async () => {
    const { api, accountId, server } = await setup();
    const failure = await fail(() =>
      api.markRead({ account: accountId, uidValidity: "424242", uids: [1], read: true }),
    );
    expect(failure.kind).toBe("refused");
    expect(server.commands.some((command) => /STORE/i.test(command))).toBe(false);
    expect(await unreadUids(api, accountId)).toEqual([1, 4, 5]);
  });

  it("refuses without uidValidity, with no UIDs, with too many, and without an explicit read", async () => {
    const { api, accountId, uidValidity } = await setup();
    const validity = await uidValidity();
    await expect(api.markRead({ account: accountId, uids: [1], read: true })).rejects.toThrow(/uidValidity/);
    await expect(api.markRead({ account: accountId, uidValidity: validity, uids: [], read: true })).rejects.toThrow(
      /uids/,
    );
    const many = Array.from({ length: 51 }, (_, index) => index + 1);
    await expect(
      api.markRead({ account: accountId, uidValidity: validity, uids: many, read: true }),
    ).rejects.toThrow(/最多操作 50/);
    await expect(api.markRead({ account: accountId, uidValidity: validity, uids: [1] })).rejects.toThrow(/read/);
    expect((await api.operations({})).count).toBe(0);
  });

  it("accepts exactly 50 UIDs", async () => {
    const { api, accountId, uidValidity } = await setup();
    const fifty = Array.from({ length: 50 }, (_, index) => index + 1);
    const result = await api.markRead({
      account: accountId,
      uidValidity: await uidValidity(),
      uids: fifty,
      read: true,
    });
    expect(result.results).toHaveLength(50);
    expect(result.results.filter((entry) => entry.ok)).toHaveLength(6);
  });

  it("opening a message never changes its unread state", async () => {
    const { api, accountId } = await setup();
    await api.read({ account: accountId, uid: 1 });
    expect(await unreadUids(api, accountId)).toEqual([1, 4, 5]);
  });
});

describe("move", () => {
  it("moves into a folder and back, using the logged new UID", async () => {
    const { api, accountId, uidValidity } = await setup();
    const validity = await uidValidity();
    const moved = await api.move({ account: accountId, uidValidity: validity, uids: [1, 4], folder: "Archive" });
    expect(moved.moved).toBe(2);
    expect(moved.results.every((entry) => entry.ok && typeof entry.newUid === "number")).toBe(true);
    expect((await api.inbox({ account: accountId })).total).toBe(4);

    const entry = (await api.operations({})).operations[0]!;
    expect(entry).toMatchObject({ action: "move", folder: "Archive", from: "INBOX", uids: [1, 4] });
    expect(entry.targetUidValidity).toMatch(/^\d+$/);
    expect(entry.newUids!.every((uid) => typeof uid === "number")).toBe(true);

    const back = await api.move({
      account: accountId,
      from: "Archive",
      uidValidity: entry.targetUidValidity!,
      uids: entry.newUids as number[],
      folder: "INBOX",
    });
    expect(back.moved).toBe(2);
    expect((await api.inbox({ account: accountId })).total).toBe(6);
  });

  it("reports a missing UID alone while the rest move", async () => {
    const { api, accountId, uidValidity } = await setup();
    const result = await api.move({
      account: accountId,
      uidValidity: await uidValidity(),
      uids: [1, 999, 4],
      folder: "Projects",
    });
    expect(result.results.map((entry) => [entry.uid, entry.ok])).toEqual([
      [1, true],
      [999, false],
      [4, true],
    ]);
    expect(result.failed).toBe(1);
    expect((await api.operations({})).operations[0]!.uids).toEqual([1, 4]);
  });

  it("refuses a trash target by attribute and by name, and moves nothing", async () => {
    const { api, accountId, uidValidity, server } = await setup();
    const validity = await uidValidity();
    for (const folder of ["Trash", "Deleted Items", "废纸篓", "[Gmail]/Bin"]) {
      const failure = await fail(() =>
        api.move({ account: accountId, uidValidity: validity, uids: [1], folder, createIfMissing: true }),
      );
      expect(failure.kind).toBe("refused");
    }
    expect((await api.inbox({ account: accountId })).total).toBe(6);
    expect(server.commands.some((command) => /MOVE|COPY|CREATE/i.test(command))).toBe(false);
  });

  it("refuses a missing folder unless asked to create it, and then creates it", async () => {
    const { api, accountId, uidValidity } = await setup();
    const validity = await uidValidity();
    const failure = await fail(() =>
      api.move({ account: accountId, uidValidity: validity, uids: [1], folder: "Receipts" }),
    );
    expect(failure.message).toContain("不存在");

    const created = await api.move({
      account: accountId,
      uidValidity: validity,
      uids: [1],
      folder: "Receipts",
      createIfMissing: true,
    });
    expect(created.moved).toBe(1);
    const paths = (await api.folders({})).folders.map((folder) => folder.path);
    expect(paths).toContain("Receipts");
  });

  it("refuses the same folder and a stale uidValidity", async () => {
    const { api, accountId, uidValidity, server } = await setup();
    const validity = await uidValidity();
    expect((await fail(() => api.move({ uidValidity: validity, uids: [1], folder: "INBOX" }))).kind).toBe(
      "refused",
    );
    const stale = await fail(() => api.move({ uidValidity: "424242", uids: [1], folder: "Archive" }));
    expect(stale.kind).toBe("refused");
    expect(server.commands.some((command) => /MOVE/i.test(command))).toBe(false);
    expect((await api.inbox({ account: accountId })).total).toBe(6);
  });

  it("drops the local reply markers of messages that left the inbox", async () => {
    const { service, api, accountId, uidValidity } = await setup();
    const validity = await uidValidity();
    await service.flag({ accountId, uid: 1, needsReply: true, uidValidity: validity });
    await service.flag({ accountId, uid: 4, needsReply: true, uidValidity: validity });
    await api.move({ account: accountId, uidValidity: validity, uids: [1], folder: "Archive" });
    const accounts = await service.listAccountsView();
    expect(accounts[0]!.needsReplyCount).toBe(1);
  });
});

describe("servers without MOVE", () => {
  it("refuses, and sends nothing that copies, flags or expunges, when UIDPLUS is missing too", async () => {
    const { api, accountId, uidValidity, server } = await setup({ plugins: ["IDLE", "SPECIAL-USE"] });
    const failure = await fail(async () =>
      api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Archive" }),
    );
    expect(failure.kind).toBe("refused");
    expect(failure.message).toContain("UIDPLUS");
    expect(server.commands.some((command) => /COPY|STORE|MOVE|EXPUNGE/i.test(command))).toBe(false);
    expect((await api.inbox({ account: accountId })).total).toBe(6);
  });

  it("with UIDPLUS, copies and clears only the named UIDs", async () => {
    const { api, accountId, uidValidity, server } = await setup({
      plugins: ["IDLE", "UIDPLUS", "SPECIAL-USE"],
    });
    const result = await api.move({
      account: accountId,
      uidValidity: await uidValidity(),
      uids: [1],
      folder: "Archive",
    });
    expect(result.moved).toBe(1);
    expect((await api.inbox({ account: accountId })).total).toBe(5);
    expect(server.commands.some((command) => /^UID EXPUNGE\b/i.test(command))).toBe(true);
    expect(forbidden(server.commands)).toEqual([]);
  });
});

describe("the IMAP command guard", () => {
  it("catches a bare EXPUNGE and a mailbox DELETE (known-bad samples)", async () => {
    const server = await startTestImap({ plugins: ["IDLE"] });
    open.push(server);
    const client = new ImapFlow({
      host: "127.0.0.1",
      port: server.port,
      secure: false,
      auth: { user: USER, pass: PASSWORD },
      logger: false,
      disableCompression: true,
    });
    await client.connect();
    await client.mailboxOpen("INBOX");
    await client.messageDelete("1", { uid: false });
    await client.mailboxClose();
    await client.mailboxDelete("Projects");
    await client.logout();
    const offending = forbidden(server.commands);
    expect(offending.some((command) => /^EXPUNGE\b/i.test(command))).toBe(true);
    expect(offending.some((command) => /^DELETE\b/i.test(command))).toBe(true);
    expect(offending.some((command) => /^CLOSE\b/i.test(command))).toBe(true);
  });

  it("finds nothing forbidden across every write path, and does see the writes", async () => {
    const { api, accountId, uidValidity, server } = await setup();
    const validity = await uidValidity();
    await api.folders({});
    await api.markRead({ account: accountId, uidValidity: validity, uids: [1, 4], read: true });
    await api.markRead({ account: accountId, uidValidity: validity, uids: [1, 4], read: false });
    await api.move({ uidValidity: validity, uids: [1], folder: "Archive" });
    await api.move({ uidValidity: validity, uids: [4], folder: "New folder", createIfMissing: true });
    await api.move({ uidValidity: validity, uids: [5], folder: "Trash" }).catch(() => undefined);
    await api.move({ uidValidity: "0", uids: [5], folder: "Archive" }).catch(() => undefined);

    expect(server.commands.some((command) => /^UID MOVE\b/i.test(command))).toBe(true);
    expect(server.commands.some((command) => /^UID STORE\b/i.test(command))).toBe(true);
    expect(forbidden(server.commands)).toEqual([]);
  });
});

describe("operation log", () => {
  it("keeps the newest 200 entries and stays under the storage cap", async () => {
    const { api, accountId, uidValidity, store } = await setup();
    const validity = await uidValidity();
    const uids = Array.from({ length: 50 }, (_, index) => 1000 + index);
    store.set(
      "operations",
      Array.from({ length: 200 }, (_, index) => ({
        at: new Date(index * 1000).toISOString(),
        action: "move",
        account: accountId,
        from: "INBOX",
        uidValidity: validity,
        uids,
        folder: "Archive/Projects/2026",
        targetUidValidity: "1234567890",
        newUids: uids.map((uid) => uid + 100000),
      })),
    );
    await api.markRead({ account: accountId, uidValidity: validity, uids: [1], read: true });
    const stored = store.get("operations") as unknown[];
    expect(stored.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(stored).length).toBeLessThan(256 * 1024);
    const newest = (await api.operations({ limit: 1 })).operations[0]!;
    expect(newest).toMatchObject({ action: "markRead", uids: [1] });
  });

  it("holds only UIDs and folder names, never a subject or body", async () => {
    const { api, accountId, uidValidity, store } = await setup();
    await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Archive" });
    const text = JSON.stringify(store.get("operations"));
    expect(text).not.toContain("合同");
    expect(text).not.toContain("盖章");
    expect(text).not.toContain("lin@example.com");
  });

  it("reports a log failure without hiding the completed change", async () => {
    const { api, accountId, uidValidity, storage } = await setup();
    const validity = await uidValidity();
    const real = storage.set.bind(storage);
    storage.set = ((key: string, value: unknown) => {
      if (key === "operations") throw new Error("disk full");
      return real(key, value);
    }) as typeof storage.set;
    const result = await api.markRead({ account: accountId, uidValidity: validity, uids: [1], read: true });
    expect(result.changed).toBe(1);
    expect(result.recordError).toContain("操作记录没有保存");
    expect(result.operation).toMatchObject({ uids: [1] });
  });

  it("never carries the password into results, the log or the service log", async () => {
    const { api, accountId, uidValidity, store, logs } = await setup();
    const result = await api.move({ account: accountId, uidValidity: await uidValidity(), uids: [1], folder: "Archive" });
    expect(JSON.stringify([result, [...store.entries()], logs])).not.toContain(PASSWORD);
  });
});
