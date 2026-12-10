import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isObject, parseAccounts, parsePending } from "../core/accounts";
import { parseOperations } from "../core/operations";

export const MAILELF_DATA_FILE_ENV = "MAILELF_DATA_FILE";

export interface JsonStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
}

/**
 * Resolves the JSON data file path (`MAILELF_DATA_FILE`, or `~/.local/share/mailelf-mcp/data.json`).
 */
export function resolveDataFilePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const configured = env[MAILELF_DATA_FILE_ENV]?.trim();
  if (configured !== undefined && configured !== "") {
    return path.resolve(configured);
  }
  return path.join(home, ".local", "share", "mailelf-mcp", "data.json");
}

async function readJsonObject(filePath: string, missingAsEmpty: boolean): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (missingAsEmpty && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {};
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`数据文件 JSON 解析失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`);
  }

  if (!isObject(parsed)) {
    throw new Error(`数据文件格式错误（${filePath}）：顶层必须是 JSON 对象。`);
  }
  return parsed;
}

async function atomicWriteJsonObject(filePath: string, data: Record<string, unknown>): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Serialized, atomic JSON file implementation of `MailStorage`.
 */
export function createJsonFileStorage(filePath: string): JsonStorage {
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    get(key: string): Promise<unknown> {
      return enqueue(async () => {
        const data = await readJsonObject(filePath, true);
        return Object.hasOwn(data, key) ? structuredClone(data[key]) : null;
      });
    },

    set(key: string, value: unknown): Promise<unknown> {
      return enqueue(async () => {
        const data = await readJsonObject(filePath, true);
        const next: Record<string, unknown> = { ...data };
        if (value === undefined) {
          delete next[key];
        } else {
          next[key] = structuredClone(value);
        }
        await atomicWriteJsonObject(filePath, next);
        return value;
      });
    },
  };
}

export interface ImportJsonDataOptions {
  sourcePath: string;
  targetPath?: string;
  force?: boolean;
}

export interface ImportJsonDataResult {
  sourcePath: string;
  targetPath: string;
  accounts: number;
  pendingAccounts: number;
  operations: number;
}

/**
 * One-shot read-only import from an existing JSON data file (flat or `{ storage: { accounts, pending, operations } }`).
 * Never modifies the source file and drops unrecognized/transient fields.
 */
export async function importJsonData(
  options: ImportJsonDataOptions,
): Promise<ImportJsonDataResult> {
  const rawSource = options.sourcePath?.trim() ?? "";
  if (rawSource === "") {
    throw new Error("缺少源文件路径：请传入要导入的 JSON 文件路径。");
  }
  const sourcePath = path.resolve(rawSource);
  const targetPath = path.resolve(options.targetPath ?? resolveDataFilePath());

  let source: Record<string, unknown>;
  try {
    source = await readJsonObject(sourcePath, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`找不到源数据文件：${sourcePath}`);
    }
    throw error;
  }

  const payload = isObject(source.storage) ? source.storage : source;
  const accounts = parseAccounts(payload.accounts);
  const pending = parsePending(payload.pending);
  const operations = parseOperations(payload.operations);

  const existing = await readJsonObject(targetPath, true);
  const hasExistingData =
    parseAccounts(existing.accounts).length > 0 ||
    Object.keys(parsePending(existing.pending)).length > 0 ||
    parseOperations(existing.operations).length > 0;

  if (hasExistingData && options.force !== true) {
    throw new Error(
      `目标数据文件已有数据（${targetPath}）。为避免覆盖现有配置，请先备份或加 --force 参数重试。`,
    );
  }

  const imported: Record<string, unknown> = {
    accounts,
    pending,
    operations,
  };
  await atomicWriteJsonObject(targetPath, imported);

  return {
    sourcePath,
    targetPath,
    accounts: accounts.length,
    pendingAccounts: Object.keys(pending).length,
    operations: operations.length,
  };
}
