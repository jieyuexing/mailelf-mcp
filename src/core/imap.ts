import { ImapFlow, type FetchMessageObject, type ListResponse, type MailboxObject } from "imapflow";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";

import { MailError, classify, sanitize, withDeadline } from "./errors";
import { cleanText, snippet, textFromHtml, truncateBody } from "./text";
import type {
  Address,
  Backend,
  BackendFactory,
  FolderInfo,
  ImapCredentials,
  InboxQuery,
  MailDetail,
  MailHeaders,
  MailSummary,
  MarkReadOutcome,
  MarkReadRequest,
  MoveOutcome,
  MoveRequest,
  UidResult,
} from "./types";

export const CONNECT_TIMEOUT_MS = 8000;
export const GREETING_TIMEOUT_MS = 8000;
export const SOCKET_TIMEOUT_MS = 20000;
/** Hard deadline per IMAP operation so stalled sockets fail predictably. */
export const CALL_DEADLINE_MS = 20000;
/** Envelope listings read only this much of each message, for the snippet and attachment names. */
export const LIST_SOURCE_BYTES = 32 * 1024;
/** A read never buffers more than this, so a huge attachment cannot exhaust the process. */
export const READ_SOURCE_BYTES = 4 * 1024 * 1024;

const toAddress = (value?: { name?: string; address?: string }): Address => ({
  name: value?.name?.trim() || null,
  address: value?.address?.trim() ?? "",
});

const flatten = (value?: AddressObject | AddressObject[]): Address[] => {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.flatMap((entry) =>
    entry.value
      .filter((member) => member.group === undefined)
      .map((member) => toAddress(member)),
  );
};

const first = (value?: AddressObject): Address => {
  const list = flatten(value);
  return list[0] ?? { name: null, address: "" };
};

const isoDate = (...values: Array<Date | string | undefined>): string | null => {
  for (const value of values) {
    if (value === undefined) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
};

const parseSource = async (source: Buffer | undefined): Promise<ParsedMail | null> => {
  if (source === undefined || source.length === 0) return null;
  try {
    return await simpleParser(source);
  } catch {
    return null;
  }
};

const bodyFrom = (parsed: ParsedMail | null): string => {
  if (parsed === null) return "";
  if (parsed.text !== undefined && parsed.text !== "") return parsed.text;
  if (parsed.html !== undefined && parsed.html !== false) return textFromHtml(parsed.html);
  return "";
};

const attachmentsFrom = (parsed: ParsedMail | null) =>
  (parsed?.attachments ?? [])
    .filter((attachment) => attachment.related !== true)
    .map((attachment) => ({
      filename: attachment.filename?.trim() || "(未命名附件)",
      size: attachment.size,
      contentType: attachment.contentType || null,
    }));

const subjectOf = (parsed: ParsedMail | null, message: FetchMessageObject): string => {
  const raw = message.envelope?.subject ?? parsed?.subject ?? "";
  const text = cleanText(raw).replace(/\s+/g, " ");
  return text === "" ? "(无主题)" : text;
};

const dateOf = (parsed: ParsedMail | null, message: FetchMessageObject): string | null =>
  isoDate(parsed?.date, message.internalDate, message.envelope?.date);

const fromOf = (parsed: ParsedMail | null, message: FetchMessageObject): Address => {
  const parsedFrom = first(parsed?.from);
  if (parsedFrom.address !== "") return parsedFrom;
  return toAddress(message.envelope?.from?.[0]);
};

const unreadOf = (message: FetchMessageObject): boolean => {
  const flags = message.flags;
  if (flags === undefined) return true;
  for (const flag of flags) if (String(flag).toLowerCase() === "\\seen") return false;
  return true;
};

const summarize = async (message: FetchMessageObject): Promise<MailSummary> => {
  const parsed = await parseSource(message.source);
  const attachments = attachmentsFrom(parsed);
  return {
    uid: message.uid,
    from: fromOf(parsed, message),
    subject: subjectOf(parsed, message),
    date: dateOf(parsed, message),
    unread: unreadOf(message),
    hasAttachments: attachments.length > 0,
    snippet: snippet(bodyFrom(parsed)),
    needsReply: false,
  };
};

const byNewest = (a: MailSummary, b: MailSummary): number => {
  const left = a.date === null ? 0 : Date.parse(a.date);
  const right = b.date === null ? 0 : Date.parse(b.date);
  if (left !== right) return right - left;
  return b.uid - a.uid;
};

const uidValidityOf = (mailbox: MailboxObject): string | null =>
  mailbox.uidValidity === undefined ? null : String(mailbox.uidValidity);

const toDetail = (
  message: FetchMessageObject,
  parsed: ParsedMail | null,
  body: { text: string; truncated: boolean },
): MailDetail => {
  const headers: MailHeaders = {
    from: fromOf(parsed, message),
    to: flatten(parsed?.to).length > 0 ? flatten(parsed?.to) : (message.envelope?.to ?? []).map(toAddress),
    cc: flatten(parsed?.cc).length > 0 ? flatten(parsed?.cc) : (message.envelope?.cc ?? []).map(toAddress),
    subject: subjectOf(parsed, message),
    date: dateOf(parsed, message),
    messageId: parsed?.messageId ?? message.envelope?.messageId ?? null,
    inReplyTo: parsed?.inReplyTo ?? message.envelope?.inReplyTo ?? null,
  };
  return {
    uid: message.uid,
    headers,
    text: body.text,
    truncated: body.truncated || (message.source?.length ?? 0) >= READ_SOURCE_BYTES,
    attachments: attachmentsFrom(parsed),
    unread: unreadOf(message),
    needsReply: false,
  };
};

const closeClient = async (client: ImapFlow) => {
  try {
    await client.logout();
  } catch {
    try {
      client.close();
    } catch {
      // The socket is already gone; nothing left to release.
    }
  }
};

const createClient = (credentials: ImapCredentials) =>
  new ImapFlow({
    host: credentials.host,
    port: credentials.port,
    secure: credentials.secure,
    auth: { user: credentials.username, pass: credentials.password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    clientInfo: { name: "mailelf-mcp", version: "0.1.0" },
  });

/** One connection per call, always closed cleanly in finally. */
const run = async <T>(
  credentials: ImapCredentials,
  deadlineMs: number,
  work: (client: ImapFlow) => Promise<T>,
): Promise<T> => {
  const client = createClient(credentials);
  try {
    return await withDeadline(async (signal) => {
      const abort = () => {
        try {
          client.close();
        } catch {
          // close() before connect() is harmless.
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        await client.connect();
        return await work(client);
      } finally {
        signal.removeEventListener("abort", abort);
        await closeClient(client);
      }
    }, deadlineMs);
  } catch (error) {
    throw classify(error, [credentials.password]);
  }
};

/** Folder names that mean "deleted mail" when the server gives no SPECIAL-USE attribute. */
const TRASH_NAMES = new Set([
  "trash",
  "bin",
  "deleted",
  "deleted items",
  "deleted messages",
  "已删除",
  "已删除邮件",
  "废纸篓",
  "回收站",
]);

const isTrash = (path: string, specialUse: string | null | undefined): boolean => {
  if (specialUse?.toLowerCase() === "\\trash") return true;
  const leaf = path.split(/[/.]/).pop() ?? path;
  return TRASH_NAMES.has(leaf.trim().toLowerCase());
};

const isSelectable = (entry: ListResponse): boolean =>
  !entry.flags.has("\\Noselect") && !entry.flags.has("\\NonExistent");

/**
 * The folder's own UIDVALIDITY and message count as opening it read-only reports them, which is
 * what a write checks `uidValidity` against; null when the server will not open it.
 */
const statusOf = async (
  client: ImapFlow,
  path: string,
): Promise<{ uidValidity: string | null; messages: number | null }> => {
  try {
    const mailbox = await client.mailboxOpen(path, { readOnly: true });
    return { uidValidity: uidValidityOf(mailbox), messages: mailbox.exists };
  } catch {
    return { uidValidity: null, messages: null };
  }
};

const folderInfo = async (client: ImapFlow, entry: ListResponse): Promise<FolderInfo> => {
  const selectable = isSelectable(entry);
  const status = selectable ? await statusOf(client, entry.path) : { uidValidity: null, messages: null };
  return {
    path: entry.path,
    name: entry.name,
    specialUse: entry.specialUse ?? null,
    selectable,
    hasChildren: entry.flags.has("\\HasChildren"),
    ...status,
  };
};

const uidSet = (uids: ReadonlyArray<number>): string => uids.join(",");

/** Which of `uids` still exist in the selected mailbox, with whether each is read. */
const presentIn = async (
  client: ImapFlow,
  uids: ReadonlyArray<number>,
): Promise<Map<number, boolean>> => {
  const found = new Map<number, boolean>();
  if (uids.length === 0) return found;
  for await (const message of client.fetch(uidSet(uids), { uid: true, flags: true }, { uid: true })) {
    found.set(message.uid, !unreadOf(message));
  }
  return found;
};

/** The only place a mailbox is opened for writing; refuses when the UIDs may point at other mail. */
const openForWrite = async (client: ImapFlow, path: string, uidValidity: string): Promise<void> => {
  const mailbox = await client.mailboxOpen(path);
  if (uidValidityOf(mailbox) !== uidValidity)
    throw new MailError("refused", "邮箱的版本号已变化，邮件编号可能指向别的邮件。请刷新收件箱后再操作。");
  if (mailbox.readOnly === true)
    throw new MailError("refused", "服务器只允许只读打开这个文件夹。");
};

const findFolder = (folders: ReadonlyArray<ListResponse>, path: string): ListResponse | undefined =>
  folders.find((entry) => entry.path === path) ??
  (path.toUpperCase() === "INBOX" ? folders.find((entry) => entry.path.toUpperCase() === "INBOX") : undefined);

const MISSING = "邮件已不在原文件夹";

/** The listed path of a folder that can be opened, or a refusal that points at `mail_folders`. */
const readablePath = async (client: ImapFlow, folder: string): Promise<string> => {
  const entry = findFolder(await client.list(), folder);
  if (entry === undefined || !isSelectable(entry))
    throw new MailError("refused", `找不到可以打开的文件夹「${folder}」，请用 mail_folders 查看有哪些。`);
  return entry.path;
};

/** Said when the server refuses a move into a folder; a folder with subfolders is often just their container. */
const refusedMove = (folders: ReadonlyArray<ListResponse>, target: string): string => {
  const entry = findFolder(folders, target);
  const children = folders
    .filter((candidate) => entry !== undefined && candidate.parentPath === entry.path && isSelectable(candidate))
    .map((candidate) => candidate.path);
  return children.length === 0
    ? `服务器拒绝把邮件移到「${target}」`
    : `服务器拒绝把邮件移到「${target}」；它下面有子文件夹（${children.slice(0, 5).join("、")}），它可能只是文件夹的容器，请改用其中一个`;
};

const listing = async (
  client: ImapFlow,
  uids: ReadonlyArray<number>,
  uidValidity: string | null,
  total: number,
  unread: number,
): Promise<{ uidValidity: string | null; messages: MailSummary[]; total: number; unread: number }> => {
  const messages: MailSummary[] = [];
  if (uids.length > 0) {
    for await (const message of client.fetch(
      uids.join(","),
      {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        source: { start: 0, maxLength: LIST_SOURCE_BYTES },
      },
      { uid: true },
    )) {
      messages.push(await summarize(message));
    }
  }
  messages.sort(byNewest);
  return { uidValidity, messages, total, unread };
};

export const createImapBackend: BackendFactory = (credentials): Backend => ({
  async verify(deadlineMs) {
    await run(credentials, deadlineMs, async (client) => {
      await client.mailboxOpen("INBOX", { readOnly: true });
    });
  },

  async inbox(query: InboxQuery, deadlineMs) {
    return run(credentials, deadlineMs, async (client) => {
      const path = query.folder === undefined ? "INBOX" : await readablePath(client, query.folder);
      const status = await client.status(path, { messages: true, unseen: true });
      const total = status === false ? 0 : (status.messages ?? 0);
      const unread = status === false ? 0 : (status.unseen ?? 0);
      const mailbox = await client.mailboxOpen(path, { readOnly: true });
      if (query.unreadOnly) {
        const found = (await client.search({ seen: false }, { uid: true })) || [];
        const uids = found
          .filter((uid) => typeof uid === "number")
          .sort((a, b) => a - b)
          .slice(-query.limit);
        return listing(client, uids, uidValidityOf(mailbox), total, unread);
      }
      const start = Math.max(1, mailbox.exists - query.limit + 1);
      if (mailbox.exists === 0) return listing(client, [], uidValidityOf(mailbox), total, unread);
      const seqs = `${start}:*`;
      const messages: MailSummary[] = [];
      for await (const message of client.fetch(seqs, {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        source: { start: 0, maxLength: LIST_SOURCE_BYTES },
      })) {
        messages.push(await summarize(message));
      }
      messages.sort(byNewest);
      return {
        uidValidity: uidValidityOf(mailbox),
        messages,
        total,
        unread,
      };
    });
  },

  async folders(deadlineMs) {
    return run(credentials, deadlineMs, async (client) => {
      const infos: FolderInfo[] = [];
      for (const entry of await client.list()) infos.push(await folderInfo(client, entry));
      return infos;
    });
  },

  async markRead(request: MarkReadRequest, deadlineMs): Promise<MarkReadOutcome> {
    return run(credentials, deadlineMs, async (client) => {
      await openForWrite(client, "INBOX", request.uidValidity);
      const before = await presentIn(client, request.uids);
      const change = request.uids.filter((uid) => before.has(uid) && before.get(uid) !== request.read);
      if (change.length > 0) {
        const range = uidSet(change);
        if (request.read) await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
        else await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
      }
      const after = await presentIn(client, change);
      const results = request.uids.map((uid): UidResult => {
        if (!before.has(uid)) return { uid, ok: false, error: MISSING };
        if (before.get(uid) === request.read) return { uid, ok: true, unchanged: true };
        return after.get(uid) === request.read
          ? { uid, ok: true }
          : { uid, ok: false, error: "服务器没有应用这次改动" };
      });
      return { results };
    });
  },

  async move(request: MoveRequest, deadlineMs): Promise<MoveOutcome> {
    return run(credentials, deadlineMs, async (client) => {
      // MOVE, or UIDPLUS so the copy fallback can clear just these UIDs; without either,
      // imapflow would fall back to a bare EXPUNGE that removes every message flagged \\Deleted.
      if (!client.capabilities.has("MOVE") && !client.capabilities.has("UIDPLUS"))
        throw new MailError(
          "refused",
          "这台服务器既不支持 MOVE 也不支持 UIDPLUS，无法只移动指定的邮件而不波及其他邮件，所以不执行。",
        );
      const folders = await client.list();
      const source = findFolder(folders, request.from);
      if (source === undefined) throw new MailError("refused", `找不到源文件夹「${request.from}」。`);
      const known = findFolder(folders, request.folder);
      const targetPath = known?.path ?? request.folder;
      if (isTrash(targetPath, known?.specialUse))
        throw new MailError("refused", "目标是废纸篓，mailelf-mcp 不删除邮件；请在邮箱里自己处理。");
      if (known === undefined && !request.createIfMissing)
        throw new MailError("refused", `目标文件夹「${request.folder}」不存在。`);
      if (known !== undefined && !isSelectable(known))
        throw new MailError("refused", `「${request.folder}」不能存放邮件。`);
      if (targetPath === source.path)
        throw new MailError("refused", "目标文件夹与原文件夹相同。");

      await openForWrite(client, source.path, request.uidValidity);
      const before = await presentIn(client, request.uids);
      const moving = request.uids.filter((uid) => before.has(uid));
      let map: { uidMap?: Map<number, number> } | false = false;
      if (moving.length > 0) {
        if (known === undefined) {
          try {
            await client.mailboxCreate(targetPath);
          } catch (error) {
            throw new MailError(
              "write",
              `无法创建文件夹「${targetPath}」（${sanitize(error, [credentials.password])}）。`,
            );
          }
        }
        map = await client.messageMove(uidSet(moving), targetPath, { uid: true });
      }
      const left = await presentIn(client, moving);
      const refused = map === false ? refusedMove(folders, targetPath) : "";
      const results = request.uids.map((uid): UidResult => {
        if (!before.has(uid)) return { uid, ok: false, error: MISSING };
        if (map === false) return { uid, ok: false, error: refused };
        if (left.has(uid))
          return { uid, ok: false, error: "服务器没有完成移动，请到邮箱里确认这封邮件的位置" };
        return { uid, ok: true, newUid: map.uidMap?.get(uid) ?? null };
      });
      // The version of the folder the messages now sit in is the one opening the folder reports (what
      // a later write is checked against), not the COPYUID one: a real provider gave the two differently.
      const moved = results.some((result) => result.ok);
      return {
        folder: targetPath,
        targetUidValidity: moved ? (await statusOf(client, targetPath)).uidValidity : null,
        results,
      };
    });
  },

  async search(query, limit, deadlineMs) {
    return run(credentials, deadlineMs, async (client) => {
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      const found = (await client.search({ text: query }, { uid: true })) || [];
      const uids = found
        .filter((uid) => typeof uid === "number")
        .sort((a, b) => a - b)
        .slice(-limit);
      const result = await listing(client, uids, uidValidityOf(mailbox), uids.length, 0);
      return {
        ...result,
        unread: result.messages.filter((message) => message.unread).length,
      };
    });
  },

  async read(uid, deadlineMs) {
    return run(credentials, deadlineMs, async (client) => {
      await client.mailboxOpen("INBOX", { readOnly: true });
      const message = await client.fetchOne(
        String(uid),
        {
          uid: true,
          envelope: true,
          flags: true,
          internalDate: true,
          source: { start: 0, maxLength: READ_SOURCE_BYTES },
        },
        { uid: true },
      );
      if (message === false) throw new MailError("not-found");
      const parsed = await parseSource(message.source);
      return toDetail(message, parsed, truncateBody(bodyFrom(parsed)));
    });
  },
});
