# mailelf-mcp

**Safe, non-destructive IMAP MCP server for T3 Code, Claude Code & Codex.**

> 非官方独立开源项目，与 T3 Tools、Anthropic 或 OpenAI 无任何隶属或官方合作关系。

[English](./README.md) | 简体中文

`mailelf-mcp` 是一个通过标准 `stdio` MCP 协议向 AI 编程助手暴露 IMAP 邮箱能力的轻量服务端，内置严格的非破坏性安全护栏：不发信、不存草稿、不删除邮件、不执行整箱 `EXPUNGE`。

## 特性

- **9 个精简 MCP 工具**：查看账号、列出文件夹、读取收件箱与任意文件夹信封、全文搜索、纯文本读信、标已读／未读、移动到文件夹、查看最近写操作日志。
- **内置主流邮箱预设**：Gmail（`imap.gmail.com:993`）、QQ 邮箱（`imap.qq.com:993`）以及自定义 IMAP（`other`）。
- **系统钥匙串隔离**：密码仅保存在系统钥匙串中（默认服务名 `mailelf-mcp`；macOS 走 `/usr/bin/security`，Linux / Windows 走 `@napi-rs/keyring`），绝不写入 JSON 数据文件、命令行参数、日志或报错。
- **零前端依赖**：单文件 Node.js ESM 产物（`dist/mcp.mjs`），仅保留必要的核心协议与钥匙串依赖。

## 安全护栏

1. **默认只读**：`mail_accounts_list`、`mail_folders`、`mail_inbox`、`mail_list`、`mail_search`、`mail_read` 均以只读方式（`EXAMINE`）打开邮箱并使用 `BODY.PEEK` 读取，读信不会把未读邮件改成已读。
2. **仅开放两种写操作**：`mail_mark_read`（修改 `\Seen` 标志）与 `mail_move`（移动邮件到其他文件夹）。
3. **禁止破坏性操作**：不提供发信、存草稿、删除或整箱 `EXPUNGE` / `CLOSE`。移动邮件要求服务器支持 `MOVE` 或 `UIDPLUS`（`UID EXPUNGE`）；两者均不支持时直接拒绝，绝不退回整箱清除。
4. **拒绝废纸篓目标**：目标文件夹带有 `\Trash` 标记或命中常见废纸篓名称（`Trash`、`Bin`、`Deleted Items`、`Deleted Messages`、`已删除`、`废纸篓`、`回收站`等）时一律拒绝，即使传入 `createIfMissing: true` 也不例外。
5. **批量上限与版本强校验**：单次写操作最多 50 封；执行前必须校验传入的 `uidValidity` 与服务器当前文件夹版本号一致，防止 UID 漂移误操作。
6. **最小化操作日志**：`mail_operations` 最多保留最近 200 条记录（时间、动作、账号 id、源/目标文件夹、UID 列表），仅用于核对与撤回，绝不记录邮件主题、正文或密码。
7. **凭据输入保护**：添加账号时密码只从 `--password-stdin` 或环境变量 `MAILELF_PASSWORD` 读取，显式拦截 `--password` 与 `-p` 命令行参数。

## 安装与构建

需要 Node.js >= 22 与 `pnpm`：

```sh
git clone https://github.com/jieyuexing/mailelf-mcp.git
cd mailelf-mcp
pnpm install
pnpm run build
```

构建后会在 `dist/mcp.mjs` 生成可执行的单文件 stdio MCP Server。

## 账号管理 CLI

数据文件默认路径为 `~/.local/share/mailelf-mcp/data.json`（可通过 `MAILELF_DATA_FILE` 覆盖）。邮箱密码保存在系统钥匙串（默认服务名 `mailelf-mcp`，可通过 `MAILELF_KEYCHAIN_SERVICE` 覆盖）。

```sh
# 查看帮助与版本号
node dist/mcp.mjs --help
node dist/mcp.mjs --version

# 添加账号（推荐通过标准输入传入密码）
printf '%s\n' '<应用专用密码或授权码>' | node dist/mcp.mjs accounts add \
  --provider gmail --address you@gmail.com --password-stdin

# 添加自定义 IMAP 账号
printf '%s\n' '<密码>' | node dist/mcp.mjs accounts add \
  --provider other --address you@example.com --host imap.example.com --port 993 --password-stdin

# 查看已配置的账号（不含密码）
node dist/mcp.mjs accounts list
node dist/mcp.mjs accounts list --json

# 删除账号（同时删除本地元数据与钥匙串条目）
node dist/mcp.mjs accounts remove you@gmail.com

# 从既有 JSON 数据文件只读导入（兼容扁平结构与 { storage: { accounts, pending, operations } }）
node dist/mcp.mjs --import-json /path/to/source.json [--force]
```

### 常见邮箱凭据说明

- **Gmail**：需开启两步验证并生成「应用专用密码」，服务器固定为 `imap.gmail.com:993`（TLS）。
- **QQ 邮箱**：需在网页版设置中开启 IMAP 并生成 16 位授权码，服务器固定为 `imap.qq.com:993`（TLS）。
- **其他 IMAP**：需指定 `--host` 与 `--port`；仅本地测试无 TLS 服务时才加 `--plain`。

### 环境变量

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `MAILELF_DATA_FILE` | JSON 账号与操作记录文件路径 | `~/.local/share/mailelf-mcp/data.json` |
| `MAILELF_KEYCHAIN_SERVICE` | 覆盖系统钥匙串服务名（便于无缝复用旧钥匙串条目） | `mailelf-mcp` |
| `MAILELF_PASSWORD` | 未传 `--password-stdin` 时为 `accounts add` 提供密码 | — |

## 客户端接入配置

请把下面配置中的 `/abs/path/to/mailelf-mcp` 替换为你的本地仓库绝对路径。

### T3 Code / Claude Code（`.mcp.json` 或 `~/.claude.json`）

```json
{
  "mcpServers": {
    "mailelf": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/to/mailelf-mcp/dist/mcp.mjs"]
    }
  }
}
```

也可通过 Claude Code 命令行添加：

```sh
claude mcp add --transport stdio mailelf -- node /abs/path/to/mailelf-mcp/dist/mcp.mjs
```

### Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.mailelf]
command = "node"
args = ["/abs/path/to/mailelf-mcp/dist/mcp.mjs"]
```

## 9 个 MCP 工具说明

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `mail_accounts_list` | 是 | 列出已配置的邮箱账号（不含密码）。 |
| `mail_folders` | 是 | 列出文件夹、RFC 6154 `specialUse` 标记、`hasChildren`、`uidValidity` 与邮件数。 |
| `mail_inbox` | 是 | 获取收件箱最近邮件信封（发件人、主题、时间、预览、未读、附件标志、待回复标记）与 `uidValidity`。 |
| `mail_list` | 是 | 列出收件箱以外某个文件夹的最近邮件信封与 `uidValidity`，用于确认邮件位置或撤回。 |
| `mail_search` | 是 | 在收件箱中按正文与头部文本搜索（`IMAP SEARCH TEXT`）。 |
| `mail_read` | 是 | 按 UID 读取单封邮件（`BODY.PEEK`，纯文本最多 6 万字符，HTML 自动剥离脚本与远程图片，仅返回附件元信息）。 |
| `mail_mark_read` | 否 | 批量将 1–50 封邮件标为已读或未读（强校验 `uidValidity`，写后复核）。 |
| `mail_move` | 否 | 批量将 1–50 封邮件移到其他文件夹（强校验 `uidValidity`，拒绝废纸篓，禁用整箱 `EXPUNGE`）。 |
| `mail_operations` | 是 | 查看最近写操作记录（时间、动作、文件夹、UID，不含主题与正文）。 |

## 本地测试

```sh
pnpm run check
```

`pnpm run check` 会依次执行 TypeScript 类型检查（`tsc --noEmit`）、Vitest 测试套件以及产物自检（`scripts/check-dist.mjs`）。所有 IMAP 与 MCP 测试均基于本机合成数据的 `hoodiecrow-imap` 替身、命令审计代理、临时目录与隔离钥匙串服务名（`mailelf-test-*`）运行，不连接任何真实邮箱，也不读取真实凭据。

## 开源协议

[MIT](./LICENSE) © 2026 jieyuexing
