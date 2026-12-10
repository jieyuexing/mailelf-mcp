import { describe, expect, it } from "vitest";

import {
  dropPending,
  parseAccounts,
  parsePending,
  pendingUids,
  reconcilePending,
  removeAccount,
  resolveAccount,
  setPending,
  upsertAccount,
  validateAccountInput,
} from "../src/core/accounts";

const base = {
  id: "acc-1",
  provider: "gmail" as const,
  address: "you@gmail.com",
  username: "you@gmail.com",
  host: "imap.gmail.com",
  port: 993,
  secure: true,
  createdAt: "2026-11-12T00:00:00.000Z",
};

describe("validateAccountInput", () => {
  it("pins the host and port for the built-in providers", () => {
    const gmail = validateAccountInput({
      provider: "gmail",
      address: "you@gmail.com",
      password: "x",
      host: "evil.example",
      port: 1,
      secure: false,
    });
    expect([gmail.host, gmail.port, gmail.secure]).toEqual(["imap.gmail.com", 993, true]);

    const qq = validateAccountInput({ provider: "qq", address: "123@qq.com" });
    expect([qq.host, qq.port, qq.secure]).toEqual(["imap.qq.com", 993, true]);
  });

  it("requires a host and a real port for other IMAP", () => {
    expect(() =>
      validateAccountInput({ provider: "other", address: "you@example.com", port: 993 }),
    ).toThrow(/主机名/);
    expect(() =>
      validateAccountInput({
        provider: "other",
        address: "you@example.com",
        host: "imap.example.com",
        port: 0,
      }),
    ).toThrow(/端口/);
    const other = validateAccountInput({
      provider: "other",
      address: "you@example.com",
      host: "imap.example.com",
      port: "993" as unknown as number,
      secure: false,
    });
    expect([other.host, other.port, other.secure]).toEqual(["imap.example.com", 993, false]);
  });

  it("rejects bad addresses and provider ids", () => {
    expect(() => validateAccountInput({ provider: "gmail", address: "not-an-address" })).toThrow(
      /邮箱地址/,
    );
    expect(() => validateAccountInput({ provider: "outlook", address: "a@b.com" })).toThrow(
      /邮箱类型/,
    );
  });

  it("defaults the username to the address and keeps an id when editing", () => {
    const created = validateAccountInput({ provider: "gmail", address: "a@b.com" });
    expect(created.username).toBe("a@b.com");
    const edited = validateAccountInput(
      { provider: "gmail", address: "c@d.com" },
      { ...base, id: "kept" },
    );
    expect(edited.id).toBe("kept");
    expect(edited.address).toBe("c@d.com");
  });
});

describe("account storage", () => {
  it("never keeps a password field", () => {
    const input = validateAccountInput({
      provider: "qq",
      address: "123@qq.com",
      password: "authorization-code",
    });
    const [account] = upsertAccount([], input, base.createdAt);
    expect(account).toBeDefined();
    expect(Object.keys(account!)).not.toContain("password");
    expect(JSON.stringify(account)).not.toContain("authorization-code");
  });

  it("adds, replaces and removes by id", () => {
    const [account] = upsertAccount([], { ...base }, base.createdAt);
    const updated = upsertAccount(
      [account!],
      { ...base, address: "new@gmail.com", username: "new@gmail.com" },
      base.createdAt,
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]!.address).toBe("new@gmail.com");
    expect(updated[0]!.createdAt).toBe(base.createdAt);
    expect(removeAccount(updated, "acc-1")).toEqual([]);
  });

  it("drops corrupt rows instead of failing the whole list", () => {
    const parsed = parseAccounts([
      base,
      { ...base, id: "bad-port", port: 0 },
      { ...base, id: "bad-provider", provider: "unknown" },
      { ...base, id: "bad-address", address: "nope" },
      "not an object",
      { ...base, id: "acc-1" },
    ]);
    expect(parsed.map((account) => account.id)).toEqual(["acc-1"]);
  });

  it("resolves an id, an address or the first account", () => {
    const second = { ...base, id: "acc-2", address: "two@qq.com" };
    expect(resolveAccount([base, second], "acc-2").address).toBe("two@qq.com");
    expect(resolveAccount([base, second], "two@qq.com").id).toBe("acc-2");
    expect(resolveAccount([base, second], undefined).id).toBe("acc-1");
    expect(() => resolveAccount([], undefined)).toThrow(/还没有/);
    expect(() => resolveAccount([base], "missing")).toThrow(/找不到/);
  });
});

describe("pending markers", () => {
  it("adds and removes a uid, and keeps the uid validity", () => {
    let store = setPending({}, "acc-1", "7", 3, true);
    store = setPending(store, "acc-1", "7", 9, true);
    expect([...pendingUids(store, "acc-1")]).toEqual([3, 9]);
    store = setPending(store, "acc-1", "7", 3, false);
    expect([...pendingUids(store, "acc-1")]).toEqual([9]);
  });

  it("resets markers when the server's UIDVALIDITY changes", () => {
    const store = setPending({}, "acc-1", "7", 3, true);
    expect(reconcilePending(store, "acc-1", "7")).toBe(store);
    const reset = reconcilePending(store, "acc-1", "8");
    expect(pendingUids(reset, "acc-1").size).toBe(0);
    expect(reset["acc-1"]!.uidValidity).toBe("8");
  });

  it("leaves storage alone when there is nothing to reconcile", () => {
    const store = {};
    expect(reconcilePending(store, "acc-1", "7")).toBe(store);
    expect(reconcilePending(store, "acc-1", null)).toBe(store);
  });

  it("drops all markers when an account is removed", () => {
    const store = setPending(setPending({}, "acc-1", "7", 3, true), "acc-2", "7", 4, true);
    const next = dropPending(store, "acc-1");
    expect(next["acc-1"]).toBeUndefined();
    expect(next["acc-2"]).toBeDefined();
    expect(dropPending(next, "missing")).toBe(next);
  });

  it("parses stored markers defensively", () => {
    const store = parsePending({
      "acc-1": { uidValidity: "7", uids: [3, 3, -1, "x", 9] },
      "acc-2": { uidValidity: "", uids: [1] },
      junk: 4,
    });
    expect(store).toEqual({ "acc-1": { uidValidity: "7", uids: [3, 9] } });
  });
});
