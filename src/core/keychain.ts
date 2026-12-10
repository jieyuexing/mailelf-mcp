import { spawn } from "node:child_process";

import { MailError, sanitize } from "./errors";

export const DEFAULT_KEYCHAIN_SERVICE = "mailelf-mcp";
export const MAILELF_KEYCHAIN_SERVICE_ENV = "MAILELF_KEYCHAIN_SERVICE";

export const defaultKeychainService = (
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const override = env[MAILELF_KEYCHAIN_SERVICE_ENV]?.trim();
  return override !== undefined && override !== "" ? override : DEFAULT_KEYCHAIN_SERVICE;
};

/**
 * Default keychain service name when no override is configured.
 * Supports `MAILELF_KEYCHAIN_SERVICE` to reuse an existing keychain service name if desired.
 */
export const KEYCHAIN_SERVICE = defaultKeychainService();

export const SECURITY_PATH = "/usr/bin/security";
export const DEFAULT_SECURITY_TIMEOUT_MS = 10_000;
const SECURITY_NOT_FOUND_CODE = 44;

export interface Keychain {
  get(key: string): Promise<string | null>;
  set(key: string, secret: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SecurityCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type SecurityRunner = (
  args: ReadonlyArray<string>,
  options?: { input?: string; timeoutMs?: number },
) => Promise<SecurityCommandResult>;

export interface CreateKeychainOptions {
  platform?: NodeJS.Platform;
  runSecurity?: SecurityRunner;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(secret: string): void;
  deletePassword(): boolean;
}

let keyring: Promise<{ Entry: new (service: string, account: string) => KeyringEntry }> | undefined;

const loadKeyring = () => {
  keyring ??= import("@napi-rs/keyring").then((module) => module as unknown as {
    Entry: new (service: string, account: string) => KeyringEntry;
  });
  return keyring;
};

const failure = (action: string, error: unknown, secrets: ReadonlyArray<string> = []) =>
  new MailError(
    "keychain",
    `${action}失败（${sanitize(error, secrets)}）。没有把密码写进本地存储；这台机器需要可用的系统钥匙串。`,
  );

/**
 * Escapes one argument for `/usr/bin/security -i` double-quoted tokenization.
 * Inside `"..."`, `security -i` treats `\` as an escape for the next character and splits commands on newlines.
 */
export const quoteSecurityArg = (value: string): string => {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("钥匙串条目不支持换行符或空字符");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};

/**
 * `find-generic-password -w` prints raw text for printable ASCII and lowercase hex when any byte
 * is `< 0x20` or `>= 0x7f` (such as UTF-8 Chinese). Decode hex only when bytes decode as valid UTF-8
 * containing at least one non-printable/non-ASCII byte, preserving ASCII hex passwords verbatim.
 */
export const decodeSecurityPassword = (stdout: string): string => {
  const raw = stdout.replace(/\r?\n$/, "");
  if (raw.length === 0 || raw.length % 2 !== 0 || !/^[0-9a-f]+$/.test(raw)) {
    return raw;
  }
  const bytes = Buffer.from(raw, "hex");
  if (!bytes.some((byte) => byte < 0x20 || byte >= 0x7f)) {
    return raw;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return raw;
  }
};

export const defaultSecurityRunner: SecurityRunner = (args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SECURITY_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY_PATH, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 500);
      killTimer.unref();
      finish(() => resolve({ code: null, stdout, stderr, timedOut: true }));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      finish(() => reject(error));
    });

    child.on("close", (code) => {
      finish(() => resolve({ code, stdout, stderr, timedOut }));
    });

    child.stdin.on("error", () => undefined);
    if (options.input !== undefined) {
      child.stdin.end(options.input, "utf8");
    } else {
      child.stdin.end();
    }
  });
};

const createDarwinKeychain = (
  service: string,
  runSecurity: SecurityRunner,
  timeoutMs: number,
): Keychain => {
  const exec = async (
    action: string,
    args: ReadonlyArray<string>,
    options: { input?: string; secrets?: ReadonlyArray<string> } = {},
  ): Promise<SecurityCommandResult> => {
    const secrets = options.secrets ?? [];
    let result: SecurityCommandResult;
    try {
      result = await runSecurity(args, { input: options.input, timeoutMs });
    } catch (error) {
      throw failure(action, error, secrets);
    }
    if (result.timedOut === true) {
      throw failure(action, new Error(`命令超时（${timeoutMs} ms）`), secrets);
    }
    return result;
  };

  return {
    async get(account) {
      const result = await exec("读取系统钥匙串", [
        "find-generic-password",
        "-s",
        service,
        "-a",
        account,
        "-w",
      ]);
      if (result.code === SECURITY_NOT_FOUND_CODE) return null;
      if (result.code !== 0) {
        throw failure(
          "读取系统钥匙串",
          result.stderr.trim() || `exit code ${result.code ?? "null"}`,
        );
      }
      return decodeSecurityPassword(result.stdout);
    },

    async set(account, secret) {
      const secrets = [secret, secret.replace(/\\/g, "\\\\").replace(/"/g, '\\"')].filter(
        (value) => value.length > 0,
      );
      let line: string;
      try {
        line = `add-generic-password -U -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(account)} -w ${quoteSecurityArg(secret)}\n`;
      } catch (error) {
        throw failure("写入系统钥匙串", error, secrets);
      }
      const result = await exec("写入系统钥匙串", ["-i"], { input: line, secrets });
      if (result.code !== 0) {
        throw failure(
          "写入系统钥匙串",
          result.stderr.trim() || `exit code ${result.code ?? "null"}`,
          secrets,
        );
      }
    },

    async delete(account) {
      const result = await exec("删除钥匙串条目", [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        account,
      ]);
      if (result.code === 0 || result.code === SECURITY_NOT_FOUND_CODE) return;
      throw failure(
        "删除钥匙串条目",
        result.stderr.trim() || `exit code ${result.code ?? "null"}`,
      );
    },
  };
};

/**
 * Passwords live only in the OS keychain, keyed by service and account id.
 * On macOS (`darwin`), `/usr/bin/security` owns entries under `mailelf-mcp` (or `MAILELF_KEYCHAIN_SERVICE`)
 * and secrets are passed over `security -i` stdin (never process arguments).
 * Other platforms use `@napi-rs/keyring` under the same service name.
 */
export function createKeychain(service?: string, options: CreateKeychainOptions = {}): Keychain {
  const platform = options.platform ?? process.platform;
  const trimmed = service?.trim();
  const resolvedService =
    trimmed !== undefined && trimmed !== "" ? trimmed : defaultKeychainService(options.env);

  if (platform === "darwin") {
    return createDarwinKeychain(
      resolvedService,
      options.runSecurity ?? defaultSecurityRunner,
      options.timeoutMs ?? DEFAULT_SECURITY_TIMEOUT_MS,
    );
  }

  const entry = async (account: string) => {
    try {
      const { Entry } = await loadKeyring();
      return new Entry(resolvedService, account);
    } catch (error) {
      throw failure("加载系统钥匙串", error);
    }
  };

  return {
    async get(account) {
      const item = await entry(account);
      try {
        return item.getPassword();
      } catch (error) {
        throw failure("读取系统钥匙串", error);
      }
    },
    async set(account, secret) {
      const item = await entry(account);
      try {
        item.setPassword(secret);
      } catch (error) {
        throw failure("写入系统钥匙串", error, [secret]);
      }
    },
    async delete(account) {
      const item = await entry(account);
      try {
        item.deletePassword();
      } catch (error) {
        throw failure("删除钥匙串条目", error);
      }
    },
  };
}
