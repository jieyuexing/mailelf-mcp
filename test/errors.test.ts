import { describe, expect, it } from "vitest";

import {
  DeadlineError,
  MailError,
  classify,
  sanitize,
  withDeadline,
} from "../src/core/errors";

describe("classify", () => {
  it("recognizes authentication failures and gives actionable text", () => {
    const error = classify({ authenticationFailed: true, responseText: "Login failed" });
    expect(error.kind).toBe("auth");
    expect(error.message.startsWith("认证失败")).toBe(true);
    expect(error.message).toContain("应用专用密码");
  });

  it("recognizes server NO codes", () => {
    expect(classify({ serverResponseCode: "AUTHENTICATIONFAILED" }).kind).toBe("auth");
    expect(classify({ serverResponseCode: "NOPERM" }).kind).toBe("auth");
    expect(classify({ mailboxMissing: true }).kind).toBe("not-found");
  });

  it("recognizes connection errors", () => {
    const error = classify({ code: "ECONNREFUSED", message: "connect failed" });
    expect(error.kind).toBe("connect");
    expect(error.message.startsWith("连接失败")).toBe(true);
    expect(classify({ code: "ENOTFOUND" }).kind).toBe("connect");
  });

  it("recognizes timeouts", () => {
    expect(classify(new DeadlineError(100)).kind).toBe("timeout");
    expect(classify({ name: "AbortError" }).kind).toBe("timeout");
    expect(classify({ message: "socket timed out" }).kind).toBe("timeout");
    expect(classify(new DeadlineError(100)).message.startsWith("连接超时")).toBe(true);
  });

  it("passes an existing MailError through unchanged", () => {
    const error = new MailError("config", "缺少邮箱地址。");
    expect(classify(error)).toBe(error);
  });
});

describe("MailError error codes", () => {
  it("assigns stable codes for auth/connect/timeout/keychain and leaves others undefined", () => {
    expect(new MailError("auth").code).toBe("mail.auth");
    expect(new MailError("connect").code).toBe("mail.connect");
    expect(new MailError("timeout").code).toBe("mail.timeout");
    expect(new MailError("keychain").code).toBe("mail.keychain");
    for (const kind of ["config", "not-found", "refused", "write", "failed"] as const)
      expect(new MailError(kind).code).toBeUndefined();
  });

  it("keeps classified codes matching [A-Za-z0-9_.-]{1,64}", () => {
    expect(classify({ authenticationFailed: true }).code).toBe("mail.auth");
    expect(classify({ code: "ECONNREFUSED" }).code).toBe("mail.connect");
    expect(classify(new DeadlineError(1)).code).toBe("mail.timeout");
    for (const code of ["mail.auth", "mail.connect", "mail.timeout", "mail.keychain"])
      expect(code).toMatch(/^[A-Za-z0-9_.-]{1,64}$/);
  });
});

describe("sanitize", () => {
  it("removes every named secret and control characters", () => {
    const text = sanitize(new Error("bad \u0000password hunter2 here"), ["hunter2"]);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("\u0000");
  });

  it("caps the text at 300 characters", () => {
    expect(sanitize("x".repeat(1000)).length).toBe(300);
  });

  it("keeps a password out of classified failures", () => {
    const secret = "app-specific-password";
    const error = classify(new Error(`Login failed for ${secret}`), [secret]);
    expect(error.message).not.toContain(secret);
  });
});

describe("withDeadline", () => {
  it("rejects with a DeadlineError and aborts the signal", async () => {
    let aborted = false;
    const work = (signal: AbortSignal) =>
      new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve("late");
        });
      });
    await expect(withDeadline(work, 20)).rejects.toBeInstanceOf(DeadlineError);
    expect(aborted).toBe(true);
  });

  it("returns the work's value before the deadline", async () => {
    await expect(withDeadline(async () => "ok", 1000)).resolves.toBe("ok");
  });
});
