import { connect, createServer, type AddressInfo, type Server } from "node:net";
import hoodiecrow from "hoodiecrow-imap";

/** Synthetic messages only; no real address, subject or body is used anywhere in the tests. */
export const PASSWORD = "testpass";
export const USER = "you@example.com";

const raw = (lines: ReadonlyArray<string>) => `${lines.join("\r\n")}\r\n`;

export const MALFORMED_RAW = raw([
  "From: Broken Sender",
  "Subject: 没有结构的一封",
  "Date: Wed, 12 Nov 2026 10:00:00 +0800",
  "",
  "这一封没有 Message-ID、没有 Content-Type，正文仍是可读的。",
]);

export const HTML_ONLY_RAW = raw([
  "From: Newsletter <news@example.com>",
  "To: you@example.com",
  "Subject: HTML only",
  "Date: Tue, 11 Nov 2026 18:30:00 +0800",
  "Message-ID: <html@example.com>",
  "MIME-Version: 1.0",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<html><body><p>第一段 <b>加粗</b></p><script>alert(1)</script><p>第二段 &amp; 结束</p></body></html>",
]);

const attachment = "JVBERi0xLjQKJcTl8uXrp/Og0MTGCjEgMCBvYmoKPDwvVHlwZSAvQ2F0YWxvZz4+CmVuZG9iagp0cmFpbGVyCjw8L1Jvb3QgMSAwIFI+PgolJUVPRgo=";

export const ATTACHMENT_RAW = raw([
  "From: 林一 <lin@example.com>",
  "To: you@example.com",
  "Subject: =?UTF-8?B?5ZCI5ZCM6ZmE5Lu256Gu6K6k?=",
  "Date: Mon, 10 Nov 2026 08:40:00 +0800",
  "Message-ID: <contract@example.com>",
  "MIME-Version: 1.0",
  "Content-Type: multipart/mixed; boundary=boundary-1",
  "",
  "--boundary-1",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "附件是盖章版。第三页的交付日期写的是 11 月 28 日。",
  "",
  "--boundary-1",
  "Content-Type: application/pdf; name=contract.pdf",
  "Content-Disposition: attachment; filename=contract.pdf",
  "Content-Transfer-Encoding: base64",
  "",
  attachment,
  "--boundary-1--",
  "",
]);

export const HOSTING_RAW = raw([
  "From: Hosting <noreply@host.example>",
  "To: you@example.com",
  "Subject: Remote access for the VPS",
  "Date: Tue, 11 Nov 2026 09:12:00 +0800",
  "Message-ID: <hosting@example.com>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Your new SSH key has been added to the account.",
]);

export const BILLING_RAW = raw([
  "From: Cloud Billing <billing@example.net>",
  "To: you@example.com",
  "Subject: 十一月账单已就绪",
  "Date: Wed, 5 Nov 2026 12:00:00 +0800",
  "Message-ID: <billing@example.net>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "本期费用 12.40 美元，可在控制台查看明细。",
]);

export const LONG_RAW = raw([
  "From: Long Mail <long@example.com>",
  "To: you@example.com",
  "Subject: 很长的正文",
  "Date: Thu, 30 Oct 2026 09:00:00 +0800",
  "Message-ID: <long@example.com>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "长".repeat(70_000),
]);

export interface TestServer {
  port: number;
  /** Every IMAP command line the clients sent, without its tag; login lines are left out. */
  commands: string[];
  close(): Promise<void>;
}

/** Folders next to INBOX: plain, special-use, and a trash that only its name gives away. */
export const DEFAULT_FOLDERS: Record<string, unknown> = {
  Archive: { "special-use": "\\Archive" },
  Trash: { "special-use": "\\Trash" },
  Projects: {},
  "Deleted Items": {},
  // Selectable, yet the server will not take mail into it (see `refuseInto`), like a provider's container folder.
  Other: { folders: { Sub: {} } },
};

export const FULL_PLUGINS = ["IDLE", "MOVE", "UIDPLUS", "SPECIAL-USE"];

const listen = (server: Server) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

export async function startTestImap(options?: {
  messages?: ReadonlyArray<{ raw: string; flags?: string[] }>;
  plugins?: string[];
  folders?: Record<string, unknown>;
  /** The server answers NO to any message added to this mailbox. */
  refuseInto?: string;
  /** Rewrites what the server sends, e.g. to put a wrong UIDVALIDITY into a COPYUID. */
  rewrite?: (text: string) => string;
}): Promise<TestServer> {
  const messages = options?.messages ?? [
    { raw: ATTACHMENT_RAW },
    { raw: HOSTING_RAW, flags: ["\\Seen"] },
    { raw: BILLING_RAW, flags: ["\\Seen"] },
    { raw: HTML_ONLY_RAW },
    { raw: MALFORMED_RAW },
    { raw: LONG_RAW, flags: ["\\Seen"] },
  ];
  const upstream: Server = hoodiecrow({
    storage: {
      INBOX: { messages },
      "": { separator: "/", folders: options?.folders ?? DEFAULT_FOLDERS },
    },
    users: { [USER]: { password: PASSWORD } },
    plugins: [
      ...(options?.plugins ?? FULL_PLUGINS),
      (server: { appendChecks: Array<(connection: unknown, mailbox: { path: string }) => unknown> }) => {
        server.appendChecks.push((_connection, mailbox) =>
          mailbox.path === options?.refuseInto ? { code: "NOPERM", text: "Cannot hold messages" } : undefined,
        );
      },
    ],
  });
  const upstreamPort = await listen(upstream);

  // A pass-through proxy that notes each command line, so tests can see what reached the server.
  const commands: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const proxy = createServer((client) => {
    const toServer = connect(upstreamPort, "127.0.0.1");
    sockets.add(client).add(toServer);
    let buffered = "";
    client.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\r\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const command = line.replace(/^\S+\s+/, "");
        if (!/^(LOGIN|AUTHENTICATE)\b/i.test(command)) commands.push(command);
      }
      toServer.write(chunk);
    });
    toServer.on("data", (chunk) =>
      client.write(options?.rewrite === undefined ? chunk : Buffer.from(options.rewrite(chunk.toString("utf8")), "utf8")),
    );
    client.on("close", () => toServer.destroy());
    toServer.on("close", () => client.destroy());
    client.on("error", () => toServer.destroy());
    toServer.on("error", () => client.destroy());
  });
  const port = await listen(proxy);
  return {
    port,
    commands,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    },
  };
}
