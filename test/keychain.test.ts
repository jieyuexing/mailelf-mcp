import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { MailError } from "../src/core/errors";
import {
  DEFAULT_SECURITY_TIMEOUT_MS,
  createKeychain,
  defaultKeychainService,
  type SecurityCommandResult,
  type SecurityRunner,
} from "../src/core/keychain";

describe("darwin security keychain (unit)", () => {
  it("defaults to mailelf-mcp and honors MAILELF_KEYCHAIN_SERVICE override", () => {
    expect(defaultKeychainService({})).toBe("mailelf-mcp");
    expect(defaultKeychainService({ MAILELF_KEYCHAIN_SERVICE: "  " })).toBe("mailelf-mcp");
    expect(defaultKeychainService({ MAILELF_KEYCHAIN_SERVICE: "custom-service" })).toBe("custom-service");
  });

  it("reads entry, strips trailing newline, and decodes hex-encoded UTF-8 only when needed", async () => {
    const calls: Array<{ args: ReadonlyArray<string>; input?: string; timeoutMs?: number }> = [];
    const outputs = [
      { code: 0, stdout: "plain-pass\r\n", stderr: "" },
      { code: 0, stdout: "6120622022205c202720e4b8ade69687\n", stderr: "" },
      { code: 0, stdout: "abcdef0123456789\n", stderr: "" },
      { code: 0, stdout: "612062\n", stderr: "" },
    ];
    const runner: SecurityRunner = async (args, options) => {
      calls.push({ args, ...options });
      return outputs.shift()!;
    };

    const kc = createKeychain("mailelf-test-unit", {
      platform: "darwin",
      runSecurity: runner,
      timeoutMs: 9_500,
    });

    expect(await kc.get("acct-1")).toBe("plain-pass");
    expect(await kc.get("acct-2")).toBe('a b " \\ \' 中文');
    expect(await kc.get("acct-3")).toBe("abcdef0123456789");
    expect(await kc.get("acct-4")).toBe("612062");

    expect(calls[0]).toEqual({
      args: ["find-generic-password", "-s", "mailelf-test-unit", "-a", "acct-1", "-w"],
      input: undefined,
      timeoutMs: 9_500,
    });
  });

  it("returns null when exit code is 44", async () => {
    const runner: SecurityRunner = async () => ({
      code: 44,
      stdout: "",
      stderr: "SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
    });
    const kc = createKeychain("mailelf-test-unit", { platform: "darwin", runSecurity: runner });
    expect(await kc.get("missing")).toBeNull();
  });

  it("writes via security -i stdin with proper escaping and never puts secret in args", async () => {
    const calls: Array<{ args: ReadonlyArray<string>; input?: string; timeoutMs?: number }> = [];
    const runner: SecurityRunner = async (args, options) => {
      calls.push({ args, ...options });
      return { code: 0, stdout: "", stderr: "" };
    };
    const kc = createKeychain("mailelf-test-unit", { platform: "darwin", runSecurity: runner });
    const secret = 'a b " \\ \' 中文';

    await kc.set('acct "1" \\', secret);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["-i"]);
    expect(calls[0]!.args.join(" ")).not.toContain(secret);
    expect(calls[0]!.timeoutMs).toBe(DEFAULT_SECURITY_TIMEOUT_MS);
    expect(calls[0]!.input).toBe(
      'add-generic-password -U -s "mailelf-test-unit" -a "acct \\"1\\" \\\\" -w "a b \\" \\\\ \' 中文"\n',
    );
  });

  it("throws MailError(keychain) without leaking secret on failure, timeout, or newline", async () => {
    const secret = "super-secret-value-42";
    const failRunner: SecurityRunner = async () => ({
      code: 1,
      stdout: "",
      stderr: `failed near ${secret}`,
    });
    const kcFail = createKeychain("mailelf-test-unit", {
      platform: "darwin",
      runSecurity: failRunner,
    });

    await expect(kcFail.set("acct", secret)).rejects.toMatchObject({
      name: "Error",
      kind: "keychain",
      code: "mail.keychain",
    });
    try {
      await kcFail.set("acct", secret);
    } catch (error) {
      expect(error).toBeInstanceOf(MailError);
      expect((error as Error).message).not.toContain(secret);
    }

    const timeoutRunner: SecurityRunner = async (): Promise<SecurityCommandResult> => ({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
    const kcTimeout = createKeychain("mailelf-test-unit", {
      platform: "darwin",
      runSecurity: timeoutRunner,
      timeoutMs: 1234,
    });
    await expect(kcTimeout.get("acct")).rejects.toMatchObject({
      kind: "keychain",
      code: "mail.keychain",
    });

    try {
      await kcTimeout.set("acct", `bad\n${secret}`);
      expect.unreachable("expected set with newline to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(MailError);
      expect((error as MailError).kind).toBe("keychain");
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("treats deleting missing entry (exit code 44) as success and throws on other failures", async () => {
    const calls: ReadonlyArray<string>[] = [];
    const runner: SecurityRunner = async (args) => {
      calls.push(args);
      if (calls.length === 1) return { code: 44, stdout: "", stderr: "not found" };
      return { code: 36, stdout: "", stderr: "i/o error" };
    };
    const kc = createKeychain("mailelf-test-unit", { platform: "darwin", runSecurity: runner });

    await expect(kc.delete("missing")).resolves.toBeUndefined();
    expect(calls[0]).toEqual([
      "delete-generic-password",
      "-s",
      "mailelf-test-unit",
      "-a",
      "missing",
    ]);

    await expect(kc.delete("broken")).rejects.toMatchObject({
      kind: "keychain",
      code: "mail.keychain",
    });
  });
});

/**
 * A real round-trip against the OS keychain, under a test-only service name (`mailelf-test-…`).
 * It never reads production entries and removes every entry it creates.
 */
const service = `mailelf-test-${randomUUID()}`;
const keychain = createKeychain(service);
const created: Array<{ client: ReturnType<typeof createKeychain>; key: string }> = [];

afterAll(async () => {
  await Promise.all(
    created.map(({ client, key }) => client.delete(key).catch(() => undefined)),
  );
});

describe("system keychain (real round-trip)", () => {
  it("writes, reads and deletes a password with spaces, quotes, backslash, apostrophe, and Chinese within timeout", async () => {
    const key = `account-${randomUUID()}`;
    const secret = 'pass word "quote" \\backslash \'single\' 中文';
    created.push({ client: keychain, key });

    const started = Date.now();
    expect(await keychain.get(key)).toBeNull();

    await keychain.set(key, secret);
    expect(await keychain.get(key)).toBe(secret);

    await keychain.delete(key);
    expect(await keychain.get(key)).toBeNull();
    expect(Date.now() - started).toBeLessThan(DEFAULT_SECURITY_TIMEOUT_MS);
  });

  it("keeps entries under one service name apart", async () => {
    const other = createKeychain(`${service}-other`);
    const key = "shared-key";
    created.push({ client: keychain, key }, { client: other, key });

    await keychain.set(key, "first");
    await other.set(key, "second");
    expect(await keychain.get(key)).toBe("first");
    expect(await other.get(key)).toBe("second");
    await keychain.delete(key);
    await other.delete(key);
  });

  it("treats deleting a missing entry as success", async () => {
    await expect(keychain.delete("never-written")).resolves.toBeUndefined();
  });
});
