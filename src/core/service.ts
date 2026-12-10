import {
  dropPending,
  parseAccounts,
  parsePending,
  pendingUids,
  reconcilePending,
  removeAccount,
  removePending,
  resolveAccount,
  setPending,
  upsertAccount,
  validateAccountInput,
} from "./accounts";
import { MailError, classify, sanitize } from "./errors";
import { CALL_DEADLINE_MS } from "./imap";
import type { Keychain } from "./keychain";
import { MAX_OPERATIONS, appendOperation, parseOperations } from "./operations";
import type {
  AccountRecord,
  AccountView,
  Backend,
  BackendFactory,
  FolderInfo,
  ImapCredentials,
  InboxResult,
  MailHeaders,
  OperationRecord,
  ProviderId,
  UidResult,
} from "./types";

export interface MailStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
}

export interface MailLogger {
  debug(...parts: Array<unknown>): void;
  info(...parts: Array<unknown>): void;
  warn(...parts: Array<unknown>): void;
  error(...parts: Array<unknown>): void;
}

export interface MailServiceDeps {
  storage: MailStorage;
  keychain: Keychain;
  backend: BackendFactory;
  log?: MailLogger;
  /** Tests pin the clock; production uses the real one. */
  now?: () => Date;
}

const ACCOUNTS_KEY = "accounts";
const PENDING_KEY = "pending";
const OPERATIONS_KEY = "operations";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** One write call touches at most this many messages. */
export const MAX_WRITE_UIDS = 50;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const readAccounts = async (storage: MailStorage): Promise<AccountRecord[]> =>
  parseAccounts(await storage.get(ACCOUNTS_KEY));

const writeAccounts = async (storage: MailStorage, accounts: AccountRecord[]) => {
  try {
    await storage.set(ACCOUNTS_KEY, accounts);
  } catch (error) {
    throw new MailError("failed", `保存账号失败（${sanitize(error)}）。`);
  }
};

const readPending = async (storage: MailStorage) =>
  parsePending(await storage.get(PENDING_KEY));

const writePending = async (storage: MailStorage, store: unknown) => {
  try {
    await storage.set(PENDING_KEY, store);
  } catch (error) {
    throw new MailError("failed", `保存待回复标记失败（${sanitize(error)}）。`);
  }
};

const readOperations = async (storage: MailStorage) =>
  parseOperations(await storage.get(OPERATIONS_KEY));

const refuse = (detail: string) => new MailError("refused", detail);

/** The UIDs of a write: 1–50 distinct positive integers. */
const writeUidsOf = (value: unknown): number[] => {
  if (!Array.isArray(value) || value.length === 0)
    throw refuse("uids 要给出至少一个邮件编号。");
  const uids = [...new Set(value)];
  if (!uids.every((uid) => Number.isInteger(uid) && uid > 0))
    throw refuse("uids 里只能是正整数的邮件编号。");
  if (uids.length > MAX_WRITE_UIDS) throw refuse(`一次最多操作 ${MAX_WRITE_UIDS} 封邮件。`);
  return uids as number[];
};

const uidValidityOfInput = (value: unknown): string => {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (text === "") throw refuse("缺少 uidValidity；请先用 mail_inbox 取得收件箱当前的值。");
  return text;
};

const limitOf = (value: unknown): number => {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(number)));
};

const credentialsOf = (
  account: Pick<AccountRecord, "host" | "port" | "secure" | "username">,
  password: string,
): ImapCredentials => ({
  host: account.host,
  port: account.port,
  secure: account.secure,
  username: account.username,
  password,
});

const accountView = (account: AccountRecord) => ({
  id: account.id,
  address: account.address,
  provider: account.provider,
});

const backendFor = (
  deps: MailServiceDeps,
  account: Pick<AccountRecord, "host" | "port" | "secure" | "username">,
  password: string,
): Backend => deps.backend(credentialsOf(account, password));

export interface WriteOutcome {
  account: { id: string; address: string; provider: ProviderId };
  results: UidResult[];
  /** The log entry written for the messages that changed; null when nothing changed. */
  operation: OperationRecord | null;
  /** Set when the mailbox changed but the log entry could not be saved. */
  recordError?: string;
}

export interface MailApi {
  accountsList(input?: unknown): Promise<{
    count: number;
    accounts: Array<{ id: string; address: string; provider: string }>;
  }>;
  folders(input?: unknown): Promise<{ account: WriteOutcome["account"]; folders: FolderInfo[] }>;
  markRead(input?: unknown): Promise<WriteOutcome & { read: boolean; changed: number; failed: number }>;
  move(
    input?: unknown,
  ): Promise<WriteOutcome & { folder: string; moved: number; failed: number; note?: string }>;
  operations(input?: unknown): Promise<{ count: number; operations: OperationRecord[] }>;
  inbox(input?: unknown): Promise<InboxResult>;
  list(input?: unknown): Promise<{
    account: WriteOutcome["account"];
    folder: string;
    uidValidity: string | null;
    messages: InboxResult["messages"];
    total: number;
    unread: number;
    truncated: boolean;
  }>;
  search(input?: unknown): Promise<InboxResult & { query: string }>;
  read(input?: unknown): Promise<{
    account: { id: string; address: string; provider: ProviderId };
    uid: number;
    headers: MailHeaders;
    text: string;
    truncated: boolean;
    attachments: Array<{ filename: string; size: number; contentType: string | null }>;
  }>;
}

export interface MailService {
  api: MailApi;
  listAccountsView(): Promise<AccountView[]>;
  saveAccount(input: unknown): Promise<{
    account: { id: string; address: string; provider: ProviderId };
    accounts: Array<{ id: string; address: string; provider: ProviderId }>;
  }>;
  deleteAccount(input: unknown): Promise<{
    accounts: Array<{ id: string; address: string; provider: ProviderId }>;
  }>;
  flag(input: unknown): Promise<{ needsReply: boolean; uids: number[] }>;
}

export function createMailService(deps: MailServiceDeps): MailService {
  const { storage } = deps;
  const clock = deps.now ?? (() => new Date());

  // 进程运行期间每个账号只读一次钥匙串，减少重复外部调用。
  const passwords = new Map<string, string>();

  const passwordOf = async (accountId: string): Promise<string> => {
    const cached = passwords.get(accountId);
    if (cached !== undefined) return cached;
    const password = await deps.keychain.get(accountId);
    if (password === null || password === "")
      throw new MailError(
        "config",
        "这个账号没有保存密码（钥匙串条目不存在）。请通过 accounts add 重新录入一次密码。",
      );
    passwords.set(accountId, password);
    return password;
  };

  const annotate = (messages: InboxResult["messages"], pending: Set<number>) =>
    messages.map((message) => ({ ...message, needsReply: pending.has(message.uid) }));

  const inboxFor = async (
    input: unknown,
    query: { text?: string },
  ): Promise<InboxResult & { query?: string }> => {
    const body = asRecord(input);
    const accounts = await readAccounts(storage);
    const account = resolveAccount(accounts, body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    const backend = backendFor(deps, account, password);
    const limit = limitOf(body.limit);

    let result;
    try {
      result =
        query.text === undefined
          ? await backend.inbox({ limit, unreadOnly: body.unreadOnly === true }, CALL_DEADLINE_MS)
          : await backend.search(query.text, limit, CALL_DEADLINE_MS);
    } catch (error) {
      throw classify(error, [password]);
    }

    let pendingStore = await readPending(storage);
    const reconciled = reconcilePending(pendingStore, account.id, result.uidValidity);
    if (reconciled !== pendingStore) {
      pendingStore = reconciled;
      await writePending(storage, pendingStore);
    }
    const pending = pendingUids(pendingStore, account.id);
    const messages = annotate(result.messages, pending);
    const truncated =
      body.unreadOnly === true && query.text === undefined
        ? result.unread > messages.length
        : result.total > messages.length;
    return {
      account: accountView(account),
      uidValidity: result.uidValidity,
      messages,
      total: result.total,
      unread: result.unread,
      needsReply: messages.filter((message) => message.needsReply).length,
      truncated,
    };
  };

  const inbox = async (input?: unknown) => inboxFor(input, {});

  /** Envelopes of a folder other than the inbox; reply markers belong to the inbox, so none apply. */
  const list = async (input?: unknown) => {
    const body = asRecord(input);
    const folder = typeof body.folder === "string" ? body.folder.trim() : "";
    if (folder === "") throw refuse("folder 要给出文件夹路径（用 mail_folders 看有哪些）。");
    const account = resolveAccount(await readAccounts(storage), body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    const unreadOnly = body.unreadOnly === true;
    let result;
    try {
      result = await backendFor(deps, account, password).inbox(
        { limit: limitOf(body.limit), unreadOnly, folder },
        CALL_DEADLINE_MS,
      );
    } catch (error) {
      throw classify(error, [password]);
    }
    return {
      account: accountView(account),
      folder,
      uidValidity: result.uidValidity,
      messages: result.messages,
      total: result.total,
      unread: result.unread,
      truncated: (unreadOnly ? result.unread : result.total) > result.messages.length,
    };
  };

  const search = async (input?: unknown) => {
    const body = asRecord(input);
    const text = typeof body.query === "string" ? body.query.trim() : "";
    if (text === "") throw new MailError("config", "搜索词是空的。");
    return { ...(await inboxFor(input, { text })), query: text };
  };

  const read = async (input?: unknown) => {
    const body = asRecord(input);
    const uid = Number(body.uid);
    if (!Number.isInteger(uid) || uid <= 0) throw new MailError("config", "邮件编号不对。");
    const accounts = await readAccounts(storage);
    const account = resolveAccount(accounts, body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    let detail;
    try {
      detail = await backendFor(deps, account, password).read(uid, CALL_DEADLINE_MS);
    } catch (error) {
      throw classify(error, [password]);
    }
    return {
      account: accountView(account),
      uid: detail.uid,
      headers: detail.headers,
      text: detail.text,
      truncated: detail.truncated,
      attachments: detail.attachments,
    };
  };

  /** Log writes one at a time so two calls cannot overwrite each other's entry. */
  let logTail: Promise<unknown> = Promise.resolve();

  const logOperation = (record: OperationRecord): Promise<string | undefined> => {
    const run = async () => {
      try {
        const next = appendOperation(await readOperations(storage), record);
        await storage.set(OPERATIONS_KEY, next);
        return undefined;
      } catch (error) {
        return `邮箱里的改动已完成，但操作记录没有保存（${sanitize(error)}）。请自行记下这些邮件编号。`;
      }
    };
    const result = logTail.then(run, run);
    logTail = result;
    return result;
  };

  const dropMovedMarkers = async (accountId: string, uidValidity: string, uids: number[]) => {
    const store = await readPending(storage);
    const next = removePending(store, accountId, uidValidity, uids);
    if (next !== store) await writePending(storage, next);
  };

  const folders = async (input?: unknown) => {
    const body = asRecord(input);
    const account = resolveAccount(await readAccounts(storage), body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    try {
      return {
        account: accountView(account),
        folders: await backendFor(deps, account, password).folders(CALL_DEADLINE_MS),
      };
    } catch (error) {
      throw classify(error, [password]);
    }
  };

  const markRead = async (input?: unknown) => {
    const body = asRecord(input);
    const uids = writeUidsOf(body.uids);
    const uidValidity = uidValidityOfInput(body.uidValidity);
    if (typeof body.read !== "boolean") throw refuse("read 要明确给 true（标已读）或 false（标未读）。");
    const read = body.read;
    const account = resolveAccount(await readAccounts(storage), body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    let outcome;
    try {
      outcome = await backendFor(deps, account, password).markRead(
        { uidValidity, uids, read },
        CALL_DEADLINE_MS,
      );
    } catch (error) {
      throw classify(error, [password]);
    }
    const changed = outcome.results.filter((result) => result.ok && result.unchanged !== true);
    const operation: OperationRecord | null =
      changed.length === 0
        ? null
        : {
            at: clock().toISOString(),
            action: "markRead",
            account: account.id,
            from: "INBOX",
            uidValidity,
            uids: changed.map((result) => result.uid),
            read,
          };
    const recordError = operation === null ? undefined : await logOperation(operation);
    return {
      account: accountView(account),
      read,
      results: outcome.results,
      changed: changed.length,
      failed: outcome.results.filter((result) => !result.ok).length,
      operation,
      ...(recordError === undefined ? {} : { recordError }),
    };
  };

  const move = async (input?: unknown) => {
    const body = asRecord(input);
    const uids = writeUidsOf(body.uids);
    const uidValidity = uidValidityOfInput(body.uidValidity);
    const folder = typeof body.folder === "string" ? body.folder.trim() : "";
    if (folder === "") throw refuse("folder 要给出目标文件夹（用 mail_folders 看有哪些）。");
    const from = typeof body.from === "string" && body.from.trim() !== "" ? body.from.trim() : "INBOX";
    const account = resolveAccount(await readAccounts(storage), body.account ?? body.accountId);
    const password = await passwordOf(account.id);
    let outcome;
    try {
      outcome = await backendFor(deps, account, password).move(
        { uidValidity, uids, from, folder, createIfMissing: body.createIfMissing === true },
        CALL_DEADLINE_MS,
      );
    } catch (error) {
      throw classify(error, [password]);
    }
    const moved = outcome.results.filter((result) => result.ok);
    const operation: OperationRecord | null =
      moved.length === 0
        ? null
        : {
            at: clock().toISOString(),
            action: "move",
            account: account.id,
            from,
            uidValidity,
            uids: moved.map((result) => result.uid),
            folder: outcome.folder,
            targetUidValidity: outcome.targetUidValidity,
            newUids: moved.map((result) => result.newUid ?? null),
          };
    const recordError = operation === null ? undefined : await logOperation(operation);
    // The local pending markers belong to INBOX UIDs; moving out of another folder never touches them.
    if (moved.length > 0 && from.toUpperCase() === "INBOX")
      await dropMovedMarkers(account.id, uidValidity, moved.map((result) => result.uid));
    return {
      account: accountView(account),
      folder: outcome.folder,
      results: outcome.results,
      moved: moved.length,
      failed: outcome.results.filter((result) => !result.ok).length,
      operation,
      ...(moved.length > 0 && outcome.targetUidValidity === null
        ? { note: "服务器没有报告目标文件夹的版本号；撤回前先用 mail_folders 取它的 uidValidity，用 mail_list 确认邮件现在的 uid。" }
        : {}),
      ...(recordError === undefined ? {} : { recordError }),
    };
  };

  const operations = async (input?: unknown) => {
    const body = asRecord(input);
    const limit = Math.min(MAX_OPERATIONS, Math.max(1, Math.trunc(Number(body.limit)) || DEFAULT_LIMIT));
    const accounts = await readAccounts(storage);
    const reference = body.account ?? body.accountId;
    const only = reference === undefined ? undefined : resolveAccount(accounts, reference).id;
    const records = (await readOperations(storage))
      .filter((record) => only === undefined || record.account === only)
      .slice(-limit)
      .reverse();
    return { count: records.length, operations: records };
  };

  const accountsList = async () => {
    const accounts = await readAccounts(storage);
    return { count: accounts.length, accounts: accounts.map(accountView) };
  };

  const listAccountsView = async (): Promise<AccountView[]> => {
    const accounts = await readAccounts(storage);
    const store = await readPending(storage);
    return accounts.map((account) => ({
      ...account,
      needsReplyCount: pendingUids(store, account.id).size,
    }));
  };

  const saveAccount = async (input: unknown) => {
    const body = asRecord(input);
    const accounts = await readAccounts(storage);
    const existing =
      typeof body.id === "string"
        ? accounts.find((account) => account.id === body.id)
        : undefined;
    const validated = validateAccountInput(body, existing);
    const typed = typeof body.password === "string" ? body.password : "";
    if (typed === "" && existing === undefined)
      throw new MailError("config", "请填写密码（Gmail 应用专用密码或 QQ 授权码）。");
    const password = typed === "" ? await passwordOf(validated.id) : typed;

    // Verify against the server before anything is written, so a bad password leaves no trace.
    try {
      await backendFor(deps, validated, password).verify(CALL_DEADLINE_MS);
    } catch (error) {
      throw classify(error, [password]);
    }

    await deps.keychain.set(validated.id, password);
    passwords.set(validated.id, password);
    const next = upsertAccount(accounts, validated, existing?.createdAt ?? clock().toISOString());
    try {
      await writeAccounts(storage, next);
    } catch (error) {
      passwords.delete(validated.id);
      await deps.keychain.delete(validated.id).catch(() => undefined);
      throw error;
    }
    const saved = next.find((account) => account.id === validated.id)!;
    return { account: accountView(saved), accounts: next.map(accountView) };
  };

  const deleteAccount = async (input: unknown) => {
    const body = asRecord(input);
    const reference = body.id ?? body.accountId;
    if (typeof reference !== "string" || reference.trim() === "")
      throw new MailError("config", "删除账号需要账号 id。");
    const accounts = await readAccounts(storage);
    const account = resolveAccount(accounts, reference);
    passwords.delete(account.id);
    await deps.keychain.delete(account.id);
    const next = removeAccount(accounts, account.id);
    await writeAccounts(storage, next);
    const pending = dropPending(await readPending(storage), account.id);
    await writePending(storage, pending);
    return { accounts: next.map(accountView) };
  };

  const flag = async (input: unknown) => {
    const body = asRecord(input);
    const uid = Number(body.uid);
    if (!Number.isInteger(uid) || uid <= 0) throw new MailError("config", "邮件编号不对。");
    const uidValidity = typeof body.uidValidity === "string" ? body.uidValidity : "";
    if (uidValidity === "")
      throw new MailError("config", "缺少邮件箱版本号，请刷新收件箱再试。");
    const accounts = await readAccounts(storage);
    const account = resolveAccount(accounts, body.accountId ?? body.account);
    const store = await readPending(storage);
    const next = setPending(store, account.id, uidValidity, uid, body.needsReply === true);
    await writePending(storage, next);
    return { needsReply: body.needsReply === true, uids: next[account.id]?.uids ?? [] };
  };

  const api: MailApi = {
    accountsList,
    inbox,
    list,
    search,
    read,
    folders,
    markRead,
    move,
    operations,
  };

  return { api, listAccountsView, saveAccount, deleteAccount, flag };
}
