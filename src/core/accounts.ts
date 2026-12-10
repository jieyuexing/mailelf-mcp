import { randomUUID } from "node:crypto";

import { MailError } from "./errors";
import { providerPreset } from "./providers";
import type { AccountRecord, PendingFlags, PendingStore, ProviderId } from "./types";

const PROVIDERS = new Set<ProviderId>(["gmail", "qq", "other"]);
const HOST =
  /^(?:(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?|\[[0-9a-fA-F:.]+\])$/;
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Reads the account list defensively; a hand-edited or corrupt value drops the bad rows, not the service. */
export function parseAccounts(raw: unknown): AccountRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const accounts: AccountRecord[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const id = text(item.id);
    const address = text(item.address);
    const provider = text(item.provider) as ProviderId;
    const port = Number(item.port);
    if (id === "" || seen.has(id) || !ADDRESS.test(address) || !PROVIDERS.has(provider)) continue;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const host = text(item.host);
    if (host === "") continue;
    seen.add(id);
    accounts.push({
      id,
      provider,
      address,
      username: text(item.username) || address,
      host,
      port,
      secure: item.secure !== false,
      createdAt: text(item.createdAt) || new Date(0).toISOString(),
    });
  }
  return accounts;
}

export interface AccountInput {
  id?: string;
  provider: ProviderId;
  address: string;
  username?: string;
  host?: string;
  port?: number;
  secure?: boolean;
}

export interface ValidatedAccountInput {
  id: string;
  provider: ProviderId;
  address: string;
  username: string;
  host: string;
  port: number;
  secure: boolean;
}

/** Validates a new or edited account, filling hosts for the built-in providers. */
export function validateAccountInput(input: unknown, existing?: AccountRecord): ValidatedAccountInput {
  if (!isObject(input)) throw new MailError("config", "缺少账号信息。");
  const provider = text(input.provider) as ProviderId;
  if (!PROVIDERS.has(provider)) throw new MailError("config", "请选择邮箱类型。");
  const address = text(input.address);
  if (!ADDRESS.test(address)) throw new MailError("config", "邮箱地址格式不对。");
  const username = text(input.username) || address;
  const preset = providerPreset(provider);
  let host: string;
  let port: number;
  let secure: boolean;
  if (provider === "other") {
    host = text(input.host);
    port = Number(input.port);
    secure = input.secure !== false;
    if (!HOST.test(host)) throw new MailError("config", "IMAP 主机名格式不对。");
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new MailError("config", "IMAP 端口要在 1 到 65535 之间。");
  } else {
    host = preset.host;
    port = preset.port;
    secure = preset.secure;
  }
  return {
    id: existing?.id ?? (text(input.id) || randomUUID()),
    provider,
    address,
    username,
    host,
    port,
    secure,
  };
}

/** Returns a new list with the account added or replaced; no password ever enters this record. */
export function upsertAccount(
  accounts: ReadonlyArray<AccountRecord>,
  account: ValidatedAccountInput,
  createdAt: string,
): AccountRecord[] {
  const record: AccountRecord = {
    id: account.id,
    provider: account.provider,
    address: account.address,
    username: account.username,
    host: account.host,
    port: account.port,
    secure: account.secure,
    createdAt,
  };
  const index = accounts.findIndex((candidate) => candidate.id === account.id);
  if (index === -1) return [...accounts, record];
  return accounts.map((candidate, i) => (i === index ? record : candidate));
}

export function removeAccount(
  accounts: ReadonlyArray<AccountRecord>,
  id: string,
): AccountRecord[] {
  return accounts.filter((account) => account.id !== id);
}

/** Resolves an id, an address, or nothing (the first account). */
export function resolveAccount(
  accounts: ReadonlyArray<AccountRecord>,
  reference: unknown,
): AccountRecord {
  if (accounts.length === 0) throw new MailError("config", "还没有添加邮箱账号。");
  const key = text(reference);
  if (key === "") return accounts[0]!;
  const account = accounts.find(
    (candidate) => candidate.id === key || candidate.address === key,
  );
  if (account === undefined) throw new MailError("config", `找不到账号「${key}」。`);
  return account;
}

export const listOfUids = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.filter((uid): uid is number => Number.isInteger(uid) && (uid as number) > 0)
    : [];

export function parsePending(raw: unknown): PendingStore {
  if (!isObject(raw)) return {};
  const store: PendingStore = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isObject(value)) continue;
    const uidValidity = text(value.uidValidity);
    if (uidValidity === "") continue;
    store[id] = { uidValidity, uids: [...new Set(listOfUids(value.uids))] };
  }
  return store;
}

/** Drops local markers when the server's UIDVALIDITY changed, because UIDs now point elsewhere. */
export function reconcilePending(
  store: PendingStore,
  accountId: string,
  uidValidity: string | null,
): PendingStore {
  const current = store[accountId];
  if (uidValidity === null || current === undefined) return store;
  if (current.uidValidity === uidValidity) return store;
  return { ...store, [accountId]: { uidValidity, uids: [] } };
}

export function pendingUids(store: PendingStore, accountId: string): Set<number> {
  return new Set(store[accountId]?.uids ?? []);
}

export function setPending(
  store: PendingStore,
  accountId: string,
  uidValidity: string,
  uid: number,
  needsReply: boolean,
): PendingStore {
  const current = store[accountId];
  const uids = new Set(current?.uidValidity === uidValidity ? (current?.uids ?? []) : []);
  if (needsReply) uids.add(uid);
  else uids.delete(uid);
  return { ...store, [accountId]: { uidValidity, uids: [...uids].sort((a, b) => a - b) } };
}

export function dropPending(store: PendingStore, accountId: string): PendingStore {
  if (store[accountId] === undefined) return store;
  const next = { ...store };
  delete next[accountId];
  return next;
}

/** Forgets markers for UIDs that left the inbox; a no-op when UIDVALIDITY has since changed. */
export function removePending(
  store: PendingStore,
  accountId: string,
  uidValidity: string,
  uids: ReadonlyArray<number>,
): PendingStore {
  const current = store[accountId];
  if (current === undefined || current.uidValidity !== uidValidity) return store;
  const gone = new Set(uids);
  const kept = current.uids.filter((uid) => !gone.has(uid));
  if (kept.length === current.uids.length) return store;
  return { ...store, [accountId]: { uidValidity, uids: kept } };
}
