export type MailErrorKind =
  | "auth"
  | "connect"
  | "timeout"
  | "config"
  | "not-found"
  | "refused"
  | "write"
  | "keychain"
  | "failed";

const KIND_HINTS: Record<MailErrorKind, string> = {
  auth: "认证失败：请确认邮箱已开启 IMAP，并填写应用专用密码（Gmail）或授权码（QQ），不是网页登录密码。",
  connect: "连接失败：请检查服务器主机、端口和网络。",
  timeout: "连接超时：服务器在限定时间内没有响应，请稍后重试。",
  config: "账号配置有问题。",
  "not-found": "这封邮件已不在收件箱，可能已被移动或删除。",
  refused: "操作被拒绝。",
  write: "写入失败。",
  keychain: "系统钥匙串不可用，无法保存或读取密码。",
  failed: "读取失败。",
};

/**
 * 稳定错误码，方便调用方区分认证、连接、超时与钥匙串类问题；其余种类不设码。
 */
export const MAIL_ERROR_CODES: Partial<Record<MailErrorKind, string>> = {
  auth: "mail.auth",
  connect: "mail.connect",
  timeout: "mail.timeout",
  keychain: "mail.keychain",
};

/** Classified error whose `detail` never carries a secret. */
export class MailError extends Error {
  readonly code: string | undefined;

  constructor(
    readonly kind: MailErrorKind,
    detail?: string,
  ) {
    super(detail === undefined || detail === "" ? KIND_HINTS[kind] : `${KIND_HINTS[kind]} ${detail}`);
    this.code = MAIL_ERROR_CODES[kind];
  }
}

export class DeadlineError extends Error {
  constructor(readonly ms: number) {
    super(`Timed out after ${ms} ms`);
  }
}

/** Runs `work` with a deadline; the callback receives a signal to abort its own resources. */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlineError(ms));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Keeps error text short and free of any secret the caller names. */
export function sanitize(message: unknown, secrets: ReadonlyArray<string> = []): string {
  let text = message instanceof Error ? `${message.name}: ${message.message}` : String(message);
  for (const secret of secrets) {
    if (secret.length > 0) text = text.split(secret).join("***");
  }
  text = text.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 300);
}

const CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EPIPE",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

const AUTH_CODES = new Set([
  "AUTHENTICATIONFAILED",
  "AUTHORIZATIONFAILED",
  "AUTHENTICATION_FAILED",
  "LOGINFAILED",
  "INVALIDCREDENTIALS",
  "NOPERM",
]);

/** Maps an IMAP client failure to a classified MailError, without echoing the password. */
export function classify(error: unknown, secrets: ReadonlyArray<string> = []): MailError {
  if (error instanceof MailError) return error;
  if (error instanceof DeadlineError || (error as { name?: string })?.name === "AbortError")
    return new MailError("timeout");
  const value = error as {
    authenticationFailed?: unknown;
    serverResponseCode?: unknown;
    code?: unknown;
    responseText?: unknown;
    message?: unknown;
  } | null;
  if (value?.authenticationFailed === true) return new MailError("auth", sanitize(value.responseText, secrets));
  const responseCode =
    typeof value?.serverResponseCode === "string" ? value.serverResponseCode.toUpperCase() : "";
  if (AUTH_CODES.has(responseCode)) return new MailError("auth", sanitize(value?.responseText, secrets));
  if (responseCode === "NONEXISTENT" || (value as { mailboxMissing?: unknown })?.mailboxMissing === true)
    return new MailError("not-found");
  const code = typeof value?.code === "string" ? value.code.toUpperCase() : "";
  if (CONNECT_CODES.has(code)) return new MailError("connect", code);
  if (/timeout|timed out|aborted/i.test(String(value?.message ?? error)))
    return new MailError("timeout");
  return new MailError("failed", sanitize(error, secrets));
}
