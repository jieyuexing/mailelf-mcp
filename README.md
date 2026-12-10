# mailelf-mcp

**Safe, non-destructive IMAP MCP server for T3 Code, Claude Code & Codex.**

> Unofficial independent open-source project. Not affiliated with T3 Tools, Anthropic, or OpenAI.

English | [简体中文](./README.zh-CN.md)

`mailelf-mcp` exposes your IMAP mailbox to AI coding assistants over the Model Context Protocol (MCP) via `stdio`, with strict non-destructive guardrails: it never sends mail, never saves drafts, never deletes messages, and never runs mailbox-wide `EXPUNGE`.

## Features

- **9 focused MCP tools**: list accounts, list folders, inspect inbox or other folders, search messages, read plain-text bodies, mark read/unread, move messages between folders, and inspect recent write logs.
- **Built-in provider presets**: Gmail (`imap.gmail.com:993`), QQ Mail (`imap.qq.com:993`), and custom IMAP servers (`other`).
- **OS keychain isolation**: credentials live in the system keychain (`mailelf-mcp` by default; `/usr/bin/security` on macOS, `@napi-rs/keyring` on Linux/Windows) and never touch JSON config files, CLI arguments, logs, or tool responses.
- **Zero frontend dependencies**: lightweight Node.js ESM bundle (`dist/mcp.mjs`) with minimal runtime dependencies.

## Safety Guardrails

1. **Read-only by default**: `mail_accounts_list`, `mail_folders`, `mail_inbox`, `mail_list`, `mail_search`, and `mail_read` open folders read-only (`EXAMINE`) and fetch with `BODY.PEEK` so unread flags never change on read.
2. **Only two write actions**: `mail_mark_read` (`\Seen` flag) and `mail_move` (move between folders).
3. **No destructive operations**: no SMTP/sending, no draft saving, no message deletion, and no mailbox-wide `EXPUNGE` or `CLOSE` cleanup. Moving requires server `MOVE` or `UIDPLUS` (`UID EXPUNGE`) capability; otherwise it refuses before sending any mutating command.
4. **Trash targets refused**: moves targeting `\Trash` or common trash folder names (`Trash`, `Bin`, `Deleted Items`, `Deleted Messages`, `已删除`, `废纸篓`, `回收站`, etc.) are always rejected—even with `createIfMissing: true`.
5. **Batch & version guards**: at most 50 UIDs per write call, with mandatory `uidValidity` matching against the server's current mailbox state before any write runs.
6. **Minimal audit log**: `mail_operations` keeps up to 200 recent write records (timestamps, action, account ID, folder paths, UIDs) for undo—never subjects, bodies, or passwords.
7. **Secret hygiene**: passwords are read only from `--password-stdin` or `MAILELF_PASSWORD`. Passing `--password` or `-p` on the command line is explicitly rejected.

## Installation & Build

Requires Node.js >= 22 and `pnpm`:

```sh
git clone https://github.com/jieyuexing/mailelf-mcp.git
cd mailelf-mcp
pnpm install
pnpm run build
```

This builds the executable single-file MCP server at `dist/mcp.mjs`.

## Account Management CLI

Data file location defaults to `~/.local/share/mailelf-mcp/data.json` (override with `MAILELF_DATA_FILE`). Passwords are stored in the OS keychain under service name `mailelf-mcp` (override with `MAILELF_KEYCHAIN_SERVICE`).

```sh
# Show CLI help and version
node dist/mcp.mjs --help
node dist/mcp.mjs --version

# Add an account (password via stdin — recommended)
printf '%s\n' '<app-password-or-auth-code>' | node dist/mcp.mjs accounts add \
  --provider gmail --address you@gmail.com --password-stdin

# Add a custom IMAP account
printf '%s\n' '<password>' | node dist/mcp.mjs accounts add \
  --provider other --address you@example.com --host imap.example.com --port 993 --password-stdin

# List configured accounts (no passwords)
node dist/mcp.mjs accounts list
node dist/mcp.mjs accounts list --json

# Remove an account (removes both local metadata and keychain entry)
node dist/mcp.mjs accounts remove you@gmail.com

# Import accounts/pending/operations from an existing JSON file (read-only on source)
node dist/mcp.mjs --import-json /path/to/source.json [--force]
```

### Provider Credential Notes

- **Gmail**: requires an App Password (with 2-Step Verification enabled) on `imap.gmail.com:993` (TLS).
- **QQ Mail**: requires IMAP enabled and a 16-character authorization code on `imap.qq.com:993` (TLS).
- **Other IMAP**: specify `--host`, `--port`, and optionally `--plain` (non-TLS, for local testing only).

### Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `MAILELF_DATA_FILE` | Path to JSON metadata/operations file | `~/.local/share/mailelf-mcp/data.json` |
| `MAILELF_KEYCHAIN_SERVICE` | Keychain service name override (useful for reusing existing keychain entries) | `mailelf-mcp` |
| `MAILELF_PASSWORD` | Password for `accounts add` when `--password-stdin` is omitted | — |

## Client Configuration

Replace `/abs/path/to/mailelf-mcp` with the absolute path to your local clone (or point `command` to `mailelf-mcp` if installed globally).

### T3 Code / Claude Code (`.mcp.json` or `~/.claude.json`)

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

Or via the Claude Code CLI:

```sh
claude mcp add --transport stdio mailelf -- node /abs/path/to/mailelf-mcp/dist/mcp.mjs
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.mailelf]
command = "node"
args = ["/abs/path/to/mailelf-mcp/dist/mcp.mjs"]
```

## MCP Tools (9)

| Tool | Read-Only | Description |
| --- | --- | --- |
| `mail_accounts_list` | Yes | List configured email accounts (without passwords). |
| `mail_folders` | Yes | List mailbox folders, RFC 6154 `specialUse` flags, `hasChildren`, `uidValidity`, and message counts. |
| `mail_inbox` | Yes | Fetch recent INBOX message envelopes (`uid`, `from`, `subject`, `date`, `unread`, `hasAttachments`, `snippet`, `needsReply`) and `uidValidity`. |
| `mail_list` | Yes | Fetch recent envelopes and `uidValidity` from a non-INBOX folder (useful for verifying move targets and undo). |
| `mail_search` | Yes | Search INBOX by header and body text (`IMAP SEARCH TEXT`). |
| `mail_read` | Yes | Read a message by UID (`BODY.PEEK`, plain text up to 60,000 chars, HTML stripped safely, attachment metadata only). |
| `mail_mark_read` | No | Mark 1–50 UIDs as read or unread (`uidValidity` required, verified after write). |
| `mail_move` | No | Move 1–50 UIDs to another folder (`uidValidity` required, trash refused, no bare `EXPUNGE`). |
| `mail_operations` | Yes | Inspect recent write operations (timestamps, action, folders, UIDs — never subjects or bodies). |

## Local Testing

```sh
pnpm run check
```

`pnpm run check` runs TypeScript type checking (`tsc --noEmit`), Vitest suites, and distribution artifact verification (`scripts/check-dist.mjs`). All IMAP tests run against an in-process synthetic `hoodiecrow-imap` server with a command-auditing proxy, isolated temp directories, and test-only keychain service names (`mailelf-test-*`). No real email accounts or production credentials are ever accessed.

## License

[MIT](./LICENSE) © 2026 jieyuexing
