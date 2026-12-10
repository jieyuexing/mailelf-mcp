import { describe, expect, it } from "vitest";

import {
  BODY_LIMIT,
  cleanText,
  snippet,
  textFromHtml,
  truncateBody,
} from "../src/core/text";

describe("cleanText", () => {
  it("normalizes line endings, trailing spaces and blank runs", () => {
    expect(cleanText("a  \r\n\r\n\r\nb\t\n   \n c\r")).toBe("a\n\nb\n\n c");
    expect(cleanText("\u00a0a\u200bb\ufeff")).toBe("ab");
  });
});

describe("textFromHtml", () => {
  it("keeps readable text and drops script, style and remote images", () => {
    const text = textFromHtml(
      '<style>p{color:red}</style><p>Hello &amp; <b>world</b></p><script>alert("x")</script><img src="https://track.example/p.gif"><p>第二段</p>',
    );
    expect(text).toContain("Hello & world");
    expect(text).toContain("第二段");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("track.example");
    expect(text).not.toContain("<p>");
  });

  it("does not throw on broken markup", () => {
    expect(textFromHtml("<p>unclosed <div><script>")).toContain("unclosed");
    expect(textFromHtml("&&#xZZ;&#0;&unknown;")).toBeTruthy();
  });
});

describe("truncateBody", () => {
  it("leaves a short body untouched", () => {
    expect(truncateBody("hello")).toEqual({ text: "hello", truncated: false });
  });

  it("cuts at the shared 60000 character limit", () => {
    const body = truncateBody("x".repeat(BODY_LIMIT + 100));
    expect(body.truncated).toBe(true);
    expect(body.text).toHaveLength(BODY_LIMIT);
  });
});

describe("snippet", () => {
  it("collapses whitespace into one line", () => {
    expect(snippet("第一行\n\n第二行   结尾")).toBe("第一行 第二行 结尾");
  });

  it("returns null for missing and blank text", () => {
    expect(snippet(null)).toBeNull();
    expect(snippet(undefined)).toBeNull();
    expect(snippet("   \n  ")).toBeNull();
  });

  it("cuts long previews with an ellipsis", () => {
    const text = snippet("字".repeat(200))!;
    expect(text.endsWith("…")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(140);
  });
});
