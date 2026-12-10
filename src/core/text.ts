export const BODY_LIMIT = 60000;
export const SNIPPET_LIMIT = 140;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) {
      const code = Number.parseInt(name.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (name.startsWith("#")) {
      const code = Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** A small HTML-to-text path for mail that has no text/plain part. Remote images never survive. */
export function textFromHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head|noscript)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|header|footer)>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, ""),
  );
}

/** Normalizes line endings, trailing spaces and runs of blank lines. */
export function cleanText(input: string): string {
  const lines = input
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""));
  const out: string[] = [];
  for (const line of lines) {
    if (line === "" && out.length > 0 && out[out.length - 1] === "") continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function truncateBody(input: string, limit = BODY_LIMIT): { text: string; truncated: boolean } {
  const text = cleanText(input);
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

/** One line for the inbox list; null when there is nothing readable. */
export function snippet(input: string | null | undefined, limit = SNIPPET_LIMIT): string | null {
  if (input === null || input === undefined) return null;
  const text = cleanText(input).replace(/\s+/g, " ");
  if (text === "") return null;
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}
