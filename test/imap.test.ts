import { createServer, type AddressInfo, type Server } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MailError } from "../src/core/errors";
import { createImapBackend } from "../src/core/imap";
import type { Backend, ImapCredentials } from "../src/core/types";
import { PASSWORD, USER, startTestImap, type TestServer } from "./fixtures/imap-server";

let server: TestServer;
let backend: Backend;

const credentials = (overrides: Partial<ImapCredentials> = {}): ImapCredentials => ({
  host: "127.0.0.1",
  port: server.port,
  secure: false,
  username: USER,
  password: PASSWORD,
  ...overrides,
});

beforeAll(async () => {
  server = await startTestImap();
  backend = createImapBackend(credentials());
});

afterAll(async () => {
  await server.close();
});

const catchError = async (work: () => Promise<unknown>): Promise<MailError> => {
  try {
    await work();
  } catch (error) {
    if (error instanceof MailError) return error;
    throw error;
  }
  throw new Error("Expected the call to fail");
};

const silentServer = async (): Promise<{ server: Server; port: number }> => {
  const socketServer = createServer(() => {
    // Accepts the connection and never sends a greeting.
  });
  await new Promise<void>((resolve) => socketServer.listen(0, "127.0.0.1", () => resolve()));
  return { server: socketServer, port: (socketServer.address() as AddressInfo).port };
};

describe("inbox", () => {
  it("lists the newest first with unread, snippets and attachment flags", async () => {
    const result = await backend.inbox({ limit: 10, unreadOnly: false }, 10000);
    expect(result.total).toBe(6);
    expect(result.unread).toBe(3);
    expect(result.uidValidity).not.toBeNull();
    expect(result.messages).toHaveLength(6);
    expect(result.messages[0]!.subject).toBe("没有结构的一封");

    const contract = result.messages.find((message) => message.uid === 1)!;
    expect(contract.from.name).toBe("林一");
    expect(contract.subject).toBe("合同附件确认");
    expect(contract.unread).toBe(true);
    expect(contract.hasAttachments).toBe(true);
    expect(contract.snippet).toContain("盖章版");

    const hosting = result.messages.find((message) => message.uid === 2)!;
    expect(hosting.unread).toBe(false);
    expect(hosting.snippet).toContain("SSH key");
  });

  it("honors the limit and the unread-only filter", async () => {
    const two = await backend.inbox({ limit: 2, unreadOnly: false }, 10000);
    expect(two.messages).toHaveLength(2);
    expect(two.total).toBe(6);

    const unread = await backend.inbox({ limit: 10, unreadOnly: true }, 10000);
    expect(unread.messages).toHaveLength(3);
    expect(unread.messages.every((message) => message.unread)).toBe(true);
  });
});

describe("read", () => {
  it("returns plain text and attachment metadata", async () => {
    const detail = await backend.read(1, 10000);
    expect(detail.headers.subject).toBe("合同附件确认");
    expect(detail.headers.from.address).toBe("lin@example.com");
    expect(detail.headers.to[0]!.address).toBe(USER);
    expect(detail.text).toContain("盖章版");
    expect(detail.truncated).toBe(false);
    expect(detail.attachments).toHaveLength(1);
    expect(detail.attachments[0]).toMatchObject({ filename: "contract.pdf" });
    expect(detail.attachments[0]!.size).toBeGreaterThan(0);
  });

  it("never changes the server's seen flag", async () => {
    const before = await backend.inbox({ limit: 10, unreadOnly: false }, 10000);
    expect(before.messages.find((message) => message.uid === 1)!.unread).toBe(true);
    await backend.read(1, 10000);
    const after = await backend.inbox({ limit: 10, unreadOnly: false }, 10000);
    expect(after.messages.find((message) => message.uid === 1)!.unread).toBe(true);
  });

  it("converts an HTML-only message to text without scripts", async () => {
    const detail = await backend.read(4, 10000);
    expect(detail.text).toContain("第一段");
    expect(detail.text).toContain("第二段 & 结束");
    expect(detail.text).not.toContain("alert");
  });

  it("parses a malformed message instead of failing", async () => {
    const detail = await backend.read(5, 10000);
    expect(detail.headers.subject).toBe("没有结构的一封");
    expect(detail.text).toContain("没有 Message-ID");
  });

  it("truncates a body at 60000 characters", async () => {
    const detail = await backend.read(6, 10000);
    expect(detail.truncated).toBe(true);
    expect(detail.text).toHaveLength(60000);
  });

  it("reports a missing uid as not-found", async () => {
    const error = await catchError(() => backend.read(9999, 10000));
    expect(error.kind).toBe("not-found");
  });
});

describe("search", () => {
  it("finds by body text", async () => {
    const result = await backend.search("SSH", 10, 10000);
    expect(result.messages.map((message) => message.uid)).toEqual([2]);
  });

  it("finds a Chinese body term", async () => {
    const result = await backend.search("盖章", 10, 10000);
    expect(result.messages.map((message) => message.uid)).toEqual([1]);
  });
});

describe("failures", () => {
  it("separates authentication failures", async () => {
    const wrong = createImapBackend(credentials({ password: "wrong-password" }));
    const error = await catchError(() => wrong.inbox({ limit: 5, unreadOnly: false }, 10000));
    expect(error.kind).toBe("auth");
    expect(error.message).not.toContain("wrong-password");
  });

  it("separates connection failures", async () => {
    const probe = await startTestImap();
    await probe.close();
    const refused = createImapBackend(
      credentials({ port: probe.port, password: PASSWORD }),
    );
    const error = await catchError(() => refused.inbox({ limit: 5, unreadOnly: false }, 5000));
    expect(error.kind).toBe("connect");
  });

  it("separates timeouts from the other two", async () => {
    const silent = await silentServer();
    try {
      const stalled = createImapBackend(credentials({ port: silent.port }));
      const error = await catchError(() => stalled.inbox({ limit: 5, unreadOnly: false }, 300));
      expect(error.kind).toBe("timeout");
    } finally {
      silent.server.close();
    }
  });
});
