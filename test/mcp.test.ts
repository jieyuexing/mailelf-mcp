import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { createKeychain } from "../src/core/keychain";
import {
  createJsonFileStorage,
  importJsonData,
  resolveDataFilePath,
} from "../src/mcp/storage";
import { MAIL_TOOLS } from "../src/mcp/tools";
import { PASSWORD, USER, startTestImap, type TestServer } from "./fixtures/imap-server";

const ROOT = path.resolve(import.meta.dirname, "..");
const MCP_BIN = path.join(ROOT, "dist", "mcp.mjs");

const tempDirs: string[] = [];
const openImapServers: TestServer[] = [];
const keychainEntriesToCleanup: Array<{ service: string; account: string }> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(openImapServers.splice(0).map((server) => server.close()));
});

afterAll(async () => {
  await Promise.all(
    keychainEntriesToCleanup.splice(0).map(({ service, account }) =>
      createKeychain(service)
        .delete(account)
        .catch(() => undefined),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

async function runMcpCli(
  args: string[],
  options: {
    env?: Record<string, string>;
    stdin?: string;
  } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (!existsSync(MCP_BIN)) {
    throw new Error(`找不到构建产物 ${MCP_BIN}，请先运行 pnpm run build。`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN, ...args], {
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private stdoutBuffer = "";
  readonly stderrLines: string[] = [];

  constructor(env: Record<string, string>) {
    if (!existsSync(MCP_BIN)) {
      throw new Error(`找不到构建产物 ${MCP_BIN}，请先运行 pnpm run build。`);
    }
    this.child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      let idx = this.stdoutBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, "");
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (line.trim() !== "") {
          this.handleStdoutLine(line);
        }
        idx = this.stdoutBuffer.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim() !== "") this.stderrLines.push(line);
      }
    });
    this.child.on("exit", (code) => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`MCP server exited unexpectedly with code ${code}`));
      }
      this.pending.clear();
    });
  }

  private handleStdoutLine(line: string) {
    let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(line);
    } catch (error) {
      throw new Error(`MCP stdout emitted non-JSON line: ${line} (${String(error)})`);
    }
    if (typeof msg.id === "number") {
      const handler = this.pending.get(msg.id);
      if (handler !== undefined) {
        this.pending.delete(msg.id);
        if (msg.error !== undefined) {
          handler.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          handler.resolve(msg.result);
        }
      }
    }
  }

  request<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${payload}\n`, "utf8");
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
    this.child.stdin.write(`${payload}\n`, "utf8");
  }

  async callTool<T = any>(name: string, args: Record<string, unknown> = {}): Promise<{
    isError?: boolean;
    rawText: string;
    json: T | null;
  }> {
    const result = await this.request<{
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    }>("tools/call", { name, arguments: args });
    const rawText = result.content.map((item) => item.text).join("\n");
    let json: T | null = null;
    if (result.isError !== true) {
      json = JSON.parse(rawText) as T;
    }
    return { isError: result.isError, rawText, json };
  }

  async close(): Promise<void> {
    if (this.child.killed || this.child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
      this.child.kill("SIGTERM");
    });
  }
}

describe("MCP JSON file storage", () => {
  it("resolves MAILELF_DATA_FILE first, otherwise ~/.local/share/mailelf-mcp/data.json", () => {
    const fakeHome = "/tmp/fake-home";
    expect(resolveDataFilePath({}, fakeHome)).toBe(
      path.join(fakeHome, ".local", "share", "mailelf-mcp", "data.json"),
    );
    expect(resolveDataFilePath({ MAILELF_DATA_FILE: "  /var/tmp/custom-mail.json  " }, fakeHome)).toBe(
      path.resolve("/var/tmp/custom-mail.json"),
    );
  });

  it("writes atomically, serializes concurrent updates, and rejects corrupted JSON", async () => {
    const dir = await makeTempDir("mailelf-storage-");
    const filePath = path.join(dir, "nested", "data.json");
    const storage = createJsonFileStorage(filePath);

    expect(await storage.get("accounts")).toBeNull();
    await Promise.all([
      storage.set("accounts", [{ id: "a1" }]),
      storage.set("pending", { a1: { uidValidity: "10", uids: [1, 2] } }),
      storage.set("operations", []),
    ]);

    expect(await storage.get("accounts")).toEqual([{ id: "a1" }]);
    expect(await storage.get("pending")).toEqual({ a1: { uidValidity: "10", uids: [1, 2] } });
    expect(await storage.get("operations")).toEqual([]);

    const entries = await fs.readdir(path.dirname(filePath));
    expect(entries).toEqual(["data.json"]);

    await fs.writeFile(filePath, "{broken json", "utf8");
    await expect(storage.get("accounts")).rejects.toThrow(/JSON 解析失败/);
  });

  it("imports flat and nested JSON data read-only without copying transient keys or overwriting blindly", async () => {
    const dir = await makeTempDir("mailelf-import-");
    const sourcePath = path.join(dir, "flat-source.json");
    const targetPath = path.join(dir, "mcp-data.json");

    const sourcePayload = {
      accounts: [
        {
          id: "acc-1",
          provider: "gmail",
          address: "you@example.com",
          username: "you@example.com",
          host: "imap.gmail.com",
          port: 993,
          secure: true,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      pending: { "acc-1": { uidValidity: "99", uids: [5] } },
      operations: [
        {
          at: "2026-12-01T01:00:00.000Z",
          action: "markRead",
          account: "acc-1",
          from: "INBOX",
          uidValidity: "99",
          uids: [5],
          read: true,
        },
      ],
      reading: { uid: 5, subject: "should not migrate" },
    };
    const sourceRaw = JSON.stringify(sourcePayload, null, 2);
    await fs.writeFile(sourcePath, sourceRaw, "utf8");

    const summary = await importJsonData({ sourcePath, targetPath });
    expect(summary).toEqual({
      sourcePath,
      targetPath,
      accounts: 1,
      pendingAccounts: 1,
      operations: 1,
    });

    // Source remains untouched.
    expect(await fs.readFile(sourcePath, "utf8")).toBe(sourceRaw);

    const targetData = JSON.parse(await fs.readFile(targetPath, "utf8")) as Record<string, unknown>;
    expect(targetData.reading).toBeUndefined();
    expect(targetData.accounts).toHaveLength(1);

    // Refuses overwrite unless force is true.
    await expect(importJsonData({ sourcePath, targetPath })).rejects.toThrow(/--force/);
    await expect(importJsonData({ sourcePath, targetPath, force: true })).resolves.toMatchObject({
      accounts: 1,
    });

    // Also supports nested `{ storage: { accounts, pending, operations } }` shape.
    const nestedSourcePath = path.join(dir, "nested-source.json");
    const nestedTargetPath = path.join(dir, "nested-mcp-data.json");
    await fs.writeFile(
      nestedSourcePath,
      JSON.stringify({ settings: {}, storage: sourcePayload }, null, 2),
      "utf8",
    );
    const nestedSummary = await importJsonData({
      sourcePath: nestedSourcePath,
      targetPath: nestedTargetPath,
    });
    expect(nestedSummary).toEqual({
      sourcePath: nestedSourcePath,
      targetPath: nestedTargetPath,
      accounts: 1,
      pendingAccounts: 1,
      operations: 1,
    });
    const nestedData = JSON.parse(await fs.readFile(nestedTargetPath, "utf8")) as Record<string, unknown>;
    expect(nestedData.reading).toBeUndefined();
    expect(nestedData.accounts).toHaveLength(1);
    expect(nestedData.operations).toHaveLength(1);
  });
});

describe("MCP tool definitions", () => {
  it("exposes the 9 non-destructive mail tools with accurate readOnly/destructive annotations", () => {
    expect(MAIL_TOOLS.map((tool) => tool.name)).toEqual([
      "mail_accounts_list",
      "mail_folders",
      "mail_inbox",
      "mail_list",
      "mail_search",
      "mail_read",
      "mail_mark_read",
      "mail_move",
      "mail_operations",
    ]);

    const writeTools = new Set(["mail_mark_read", "mail_move"]);
    for (const tool of MAIL_TOOLS) {
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.readOnlyHint).toBe(!writeTools.has(tool.name));
      expect(tool.inputSchema.type).toBe("object");
    }
  });
});

describe("dist/mcp.mjs CLI & end-to-end stdio MCP protocol", () => {
  it("supports --help, --version, --import-json, and rejects --password / -p flags on CLI", async () => {
    const help = await runMcpCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("MAILELF_DATA_FILE");
    expect(help.stdout).toContain("--import-json");

    const ver = await runMcpCli(["--version"]);
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe("0.1.0");

    for (const flag of ["--password", "-p"]) {
      const bad = await runMcpCli([
        "accounts",
        "add",
        "--provider",
        "other",
        "--address",
        USER,
        flag,
        "should-fail",
      ]);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("禁止通过命令行参数");
    }

    const missingImport = await runMcpCli(["--import-json"]);
    expect(missingImport.code).toBe(2);

    const dir = await makeTempDir("mailelf-cli-import-");
    const source = path.join(dir, "source.json");
    const target = path.join(dir, "data.json");
    await fs.writeFile(
      source,
      JSON.stringify({
        accounts: [
          {
            id: "cli-acc-1",
            provider: "qq",
            address: "cli@example.com",
            username: "cli@example.com",
            host: "imap.qq.com",
            port: 993,
            secure: true,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        pending: {},
        operations: [],
      }),
      "utf8",
    );
    const imported = await runMcpCli(["--import-json", source], {
      env: { MAILELF_DATA_FILE: target },
    });
    expect(imported.code).toBe(0);
    expect(imported.stdout).toContain("账号数: 1");

    const list = await runMcpCli(["accounts", "list", "--json"], {
      env: { MAILELF_DATA_FILE: target },
    });
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout)).toMatchObject({
      count: 1,
      accounts: [{ id: "cli-acc-1", address: "cli@example.com", provider: "qq" }],
    });
  });

  it("supports MAILELF_PASSWORD for accounts add and removes accounts cleanly", async () => {
    const server = await startTestImap();
    openImapServers.push(server);

    const dir = await makeTempDir("mailelf-env-pass-");
    const dataFile = path.join(dir, "data.json");
    const keychainService = `mailelf-test-env-${randomUUID()}`;
    const env = {
      MAILELF_DATA_FILE: dataFile,
      MAILELF_KEYCHAIN_SERVICE: keychainService,
      MAILELF_PASSWORD: PASSWORD,
    };

    const added = await runMcpCli(
      [
        "accounts",
        "add",
        "--provider",
        "other",
        "--address",
        USER,
        "--host",
        "127.0.0.1",
        "--port",
        String(server.port),
        "--plain",
      ],
      { env },
    );
    expect(added.code).toBe(0);
    expect(added.stdout).not.toContain(PASSWORD);

    const parsedData = JSON.parse(await fs.readFile(dataFile, "utf8")) as {
      accounts: Array<{ id: string }>;
    };
    const accountId = parsedData.accounts[0]!.id;
    keychainEntriesToCleanup.push({ service: keychainService, account: accountId });

    const removed = await runMcpCli(["accounts", "remove", USER], { env });
    expect(removed.code).toBe(0);
    const afterRemove = JSON.parse(await fs.readFile(dataFile, "utf8")) as {
      accounts: unknown[];
    };
    expect(afterRemove.accounts).toEqual([]);
  });

  it("runs full stdio MCP lifecycle against hoodiecrow-imap without touching real mail or real keychain", async () => {
    const server = await startTestImap();
    openImapServers.push(server);

    const dir = await makeTempDir("mailelf-mcp-e2e-");
    const dataFile = path.join(dir, "data.json");
    const keychainService = `mailelf-test-mcp-${randomUUID()}`;
    const env = {
      MAILELF_DATA_FILE: dataFile,
      MAILELF_KEYCHAIN_SERVICE: keychainService,
    };

    // Add synthetic account via CLI stdin (never exposing password in argv or data file).
    const added = await runMcpCli(
      [
        "accounts",
        "add",
        "--provider",
        "other",
        "--address",
        USER,
        "--host",
        "127.0.0.1",
        "--port",
        String(server.port),
        "--plain",
        "--password-stdin",
      ],
      { env, stdin: `${PASSWORD}\n` },
    );
    expect(added.code).toBe(0);
    expect(added.stdout).not.toContain(PASSWORD);
    expect(added.stderr).not.toContain(PASSWORD);

    const rawData = await fs.readFile(dataFile, "utf8");
    expect(rawData).not.toContain(PASSWORD);
    const parsedData = JSON.parse(rawData) as { accounts: Array<{ id: string }> };
    expect(parsedData.accounts).toHaveLength(1);
    const accountId = parsedData.accounts[0]!.id;
    keychainEntriesToCleanup.push({ service: keychainService, account: accountId });

    const client = new StdioMcpClient(env);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
      });
      expect(init.serverInfo.name).toBe("mailelf-mcp");
      expect(init.capabilities.tools).toBeDefined();

      client.notify("notifications/initialized");
      expect(await client.request("ping")).toEqual({});

      const listedTools = await client.request<{
        tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
      }>("tools/list");
      expect(listedTools.tools).toHaveLength(9);
      expect(listedTools.tools.map((t) => t.name)).toEqual([
        "mail_accounts_list",
        "mail_folders",
        "mail_inbox",
        "mail_list",
        "mail_search",
        "mail_read",
        "mail_mark_read",
        "mail_move",
        "mail_operations",
      ]);

      // 1. mail_accounts_list
      const accountsRes = await client.callTool<{ count: number; accounts: Array<{ id: string; address: string }> }>(
        "mail_accounts_list",
      );
      expect(accountsRes.isError).toBeUndefined();
      expect(accountsRes.json).toEqual({
        count: 1,
        accounts: [{ id: accountId, address: USER, provider: "other" }],
      });

      // 2. mail_folders
      const foldersRes = await client.callTool<{ folders: Array<{ path: string; specialUse: string | null }> }>(
        "mail_folders",
      );
      expect(foldersRes.json!.folders.map((f) => f.path)).toContain("Archive");

      // 3. mail_inbox
      const inboxRes = await client.callTool<{
        uidValidity: string;
        total: number;
        unread: number;
        messages: Array<{ uid: number; subject: string; unread: boolean }>;
      }>("mail_inbox", { limit: 20 });
      expect(inboxRes.json!.total).toBe(6);
      expect(inboxRes.json!.unread).toBe(3);
      const uidValidity = inboxRes.json!.uidValidity;
      expect(uidValidity).toMatch(/^\d+$/);

      // 4. mail_read (BODY.PEEK must leave message unread)
      const readRes = await client.callTool<{
        uid: number;
        headers: { subject: string };
        text: string;
        attachments: Array<{ filename: string }>;
      }>("mail_read", { uid: 1 });
      expect(readRes.json!.headers.subject).toBe("合同附件确认");
      expect(readRes.json!.text).toContain("第三页的交付日期");
      expect(readRes.json!.attachments[0]!.filename).toBe("contract.pdf");

      const unreadAfterRead = await client.callTool<{ unread: number }>("mail_inbox", { unreadOnly: true });
      expect(unreadAfterRead.json!.unread).toBe(3);

      // 5. mail_search
      const searchRes = await client.callTool<{ messages: Array<{ uid: number; subject: string }> }>(
        "mail_search",
        { query: "VPS" },
      );
      expect(searchRes.json!.messages.map((m) => m.uid)).toContain(2);

      // 6. mail_mark_read (valid + stale uidValidity refusal)
      const markRes = await client.callTool<{ changed: number; failed: number }>("mail_mark_read", {
        uidValidity,
        uids: [1],
        read: true,
      });
      expect(markRes.json).toMatchObject({ changed: 1, failed: 0 });

      const staleMark = await client.callTool("mail_mark_read", {
        uidValidity: "9999999",
        uids: [4],
        read: true,
      });
      expect(staleMark.isError).toBe(true);
      expect(staleMark.rawText).toContain("版本号已变化");

      // 7. mail_move -> Archive & mail_list
      const moveRes = await client.callTool<{
        moved: number;
        failed: number;
        folder: string;
        operation: { targetUidValidity: string | null };
      }>("mail_move", {
        uidValidity,
        uids: [1],
        folder: "Archive",
      });
      expect(moveRes.json).toMatchObject({ moved: 1, failed: 0, folder: "Archive" });

      const archiveList = await client.callTool<{ folder: string; total: number }>("mail_list", {
        folder: "Archive",
      });
      expect(archiveList.json).toMatchObject({ folder: "Archive", total: 1 });

      // 8. Trash refusal
      for (const trashFolder of ["Trash", "废纸篓"]) {
        const trashRefusal = await client.callTool("mail_move", {
          uidValidity,
          uids: [4],
          folder: trashFolder,
          createIfMissing: true,
        });
        expect(trashRefusal.isError).toBe(true);
        expect(trashRefusal.rawText).toContain("废纸篓");
      }

      // 9. mail_operations (must never leak subject, body, or password)
      const opsRes = await client.callTool<{
        count: number;
        operations: Array<{ action: string; uids: number[]; folder?: string }>;
      }>("mail_operations", { limit: 10 });
      expect(opsRes.json!.count).toBe(2);
      expect(opsRes.json!.operations[0]).toMatchObject({ action: "move", uids: [1], folder: "Archive" });
      expect(opsRes.json!.operations[1]).toMatchObject({ action: "markRead", uids: [1] });
      expect(opsRes.rawText).not.toContain("合同");
      expect(opsRes.rawText).not.toContain("交付日期");
      expect(opsRes.rawText).not.toContain(PASSWORD);

      // 10. IMAP safety guard: no bare EXPUNGE, DELETE, or CLOSE
      const forbidden = server.commands.filter((cmd) => /^(EXPUNGE|DELETE|CLOSE)\b/i.test(cmd));
      expect(forbidden).toEqual([]);

      // Verify persisted data file also never contains subjects, bodies, or password
      const finalData = await fs.readFile(dataFile, "utf8");
      expect(finalData).not.toContain("合同");
      expect(finalData).not.toContain("交付日期");
      expect(finalData).not.toContain(PASSWORD);
    } finally {
      await client.close();
    }
  });
});
