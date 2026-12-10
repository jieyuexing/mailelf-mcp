// 构建单文件 stdio MCP 入口 dist/mcp.mjs（原生与协议依赖保持外部，从 node_modules 加载）。
import { build } from "esbuild";
import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(dist, { recursive: true });

const mcpOut = path.join(dist, "mcp.mjs");
await build({
  entryPoints: [path.join(root, "src/mcp/index.ts")],
  outfile: mcpOut,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
  external: [
    "imapflow",
    "mailparser",
    "@napi-rs/keyring",
    "@modelcontextprotocol/sdk",
    "@modelcontextprotocol/sdk/*",
  ],
  logLevel: "warning",
});
await fs.chmod(mcpOut, 0o755);

console.log(`dist/mcp.mjs ${(await fs.stat(mcpOut)).size} B`);
