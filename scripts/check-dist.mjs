// 构建产物检查：确认 dist/mcp.mjs 存在、带 shebang、可执行，且不含硬编码本机路径或旧插件路径残留。
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const mcpPath = path.join(dist, "mcp.mjs");
const mcpStat = await fs.stat(mcpPath);
const mcpSource = await fs.readFile(mcpPath, "utf8");

const problems = [];
if (!mcpSource.startsWith("#!/usr/bin/env node\n")) {
  problems.push("dist/mcp.mjs 缺少 #!/usr/bin/env node");
}
if ((mcpStat.mode & 0o111) === 0) {
  problems.push("dist/mcp.mjs 缺少可执行权限");
}

const forbiddenPatterns = [
  new RegExp(["", "Users", ""].join("/")),
  new RegExp(["", "home", ""].join("/")),
  new RegExp(`\\.${["t3", "userdata"].join("/")}`),
  new RegExp(["t3", "mail", "plugin"].join("-")),
];

for (const pattern of forbiddenPatterns) {
  const match = mcpSource.match(pattern);
  if (match) {
    problems.push(`dist/mcp.mjs 命中禁止残留路径模式 ${pattern}: ${match[0]}`);
  }
}

console.log(`dist/mcp.mjs ${mcpStat.size} B`);
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
