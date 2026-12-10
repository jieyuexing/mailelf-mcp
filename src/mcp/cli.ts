import { sanitize } from "../core/errors";
import {
  createMailRuntime,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  startStdioMcpServer,
  type MailRuntimeOptions,
} from "./server";
import { importJsonData, resolveDataFilePath } from "./storage";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  env: NodeJS.ProcessEnv;
}

const defaultReadStdin = (): Promise<string> =>
  new Promise((resolve, reject) => {
    let chunks = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      chunks += chunk;
    });
    process.stdin.on("end", () => resolve(chunks));
    process.stdin.on("error", reject);
  });

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin: defaultReadStdin,
  env: process.env,
};

export function formatHelp(): string {
  return `${MCP_SERVER_NAME} v${MCP_SERVER_VERSION} — Safe, non-destructive IMAP MCP server

用法:
  mailelf-mcp                              启动 stdio MCP Server（无参数默认模式）
  mailelf-mcp serve                        显式启动 stdio MCP Server
  mailelf-mcp --help                       显示此帮助
  mailelf-mcp --version                    显示版本号
  mailelf-mcp --import-json <源路径> [--force]
                                           只读导入既有 JSON 账号与操作记录文件
  mailelf-mcp accounts list [--json]       列出已配置的邮箱账号（不含密码）
  mailelf-mcp accounts add --provider <gmail|qq|other> --address <邮箱> [选项] --password-stdin
                                           验证并添加账号（密码仅从 stdin 或 MAILELF_PASSWORD 读取）
  mailelf-mcp accounts remove <id或邮箱>   删除账号及其钥匙串条目与本地标记

accounts add 选项:
  --provider <gmail|qq|other>   服务商类型（必填）
  --address <email>             邮箱地址（必填）
  --username <user>             IMAP 登录名（默认同邮箱地址）
  --host <host>                 IMAP 主机（provider=other 时必填）
  --port <port>                 IMAP 端口（provider=other 时必填）
  --plain                       使用非 TLS 明文连接（仅用于本地测试，默认 TLS）
  --password-stdin              从标准输入读取密码（也可设环境变量 MAILELF_PASSWORD）
                                安全限制：禁止通过命令行参数传密码

环境变量:
  MAILELF_DATA_FILE             数据文件路径（默认: ~/.local/share/mailelf-mcp/data.json）
  MAILELF_PASSWORD              用于 accounts add 的密码（当未传 --password-stdin 时）
  MAILELF_KEYCHAIN_SERVICE      可选，覆盖系统钥匙串服务名（默认 mailelf-mcp）
`;
}

function hasForbiddenPasswordFlag(argv: ReadonlyArray<string>): boolean {
  return argv.some(
    (arg) =>
      arg === "--password" ||
      arg.startsWith("--password=") ||
      arg === "-p" ||
      arg.startsWith("-p="),
  );
}

interface ParsedFlags {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseFlags(args: ReadonlyArray<string>, valueFlags: ReadonlySet<string>): ParsedFlags {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags.set(key, arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        if (valueFlags.has(key)) {
          const next = args[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new Error(`参数 --${key} 缺少取值。`);
          }
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return { flags, positionals };
}

export async function runCli(
  argv: ReadonlyArray<string>,
  io: Partial<CliIo> = {},
  runtimeOptions: MailRuntimeOptions = {},
): Promise<number> {
  const ctx: CliIo = { ...DEFAULT_IO, ...io };

  if (hasForbiddenPasswordFlag(argv)) {
    ctx.stderr(
      "安全限制：禁止通过命令行参数（--password / -p）传入密码。请改用 --password-stdin 或环境变量 MAILELF_PASSWORD。\n",
    );
    return 2;
  }

  if (argv.length === 0 || (argv.length === 1 && argv[0] === "serve")) {
    await startStdioMcpServer({
      dataFile: runtimeOptions.dataFile ?? resolveDataFilePath(ctx.env),
      ...runtimeOptions,
    });
    return 0;
  }

  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    ctx.stdout(formatHelp());
    return 0;
  }

  if (first === "--version" || first === "-v") {
    ctx.stdout(`${MCP_SERVER_VERSION}\n`);
    return 0;
  }

  if (first === "--import-json" || first.startsWith("--import-json=")) {
    try {
      let sourcePath: string | undefined;
      const rest = argv.slice(1);
      if (first.startsWith("--import-json=")) {
        sourcePath = first.slice("--import-json=".length).trim() || undefined;
      }
      const parsed = parseFlags(rest, new Set(["from"]));
      if (typeof parsed.flags.get("from") === "string") {
        sourcePath = String(parsed.flags.get("from")).trim() || undefined;
      }
      if (sourcePath === undefined && parsed.positionals.length > 0) {
        sourcePath = parsed.positionals[0];
      }
      if (sourcePath === undefined || sourcePath.trim() === "") {
        ctx.stderr("用法：mailelf-mcp --import-json <source-file> [--force]\n");
        return 2;
      }
      const force = parsed.flags.get("force") === true;
      const result = await importJsonData({
        sourcePath,
        targetPath: runtimeOptions.dataFile ?? resolveDataFilePath(ctx.env),
        force,
      });
      ctx.stdout(
        [
          `已只读导入 JSON 数据：`,
          `  源路径: ${result.sourcePath}`,
          `  目标路径: ${result.targetPath}`,
          `  账号数: ${result.accounts}`,
          `  待回复记录账号数: ${result.pendingAccounts}`,
          `  写操作记录数: ${result.operations}`,
          `提示：邮箱密码保存在系统钥匙串（默认服务名 mailelf-mcp；可用 MAILELF_KEYCHAIN_SERVICE 覆盖）。`,
          "",
        ].join("\n"),
      );
      return 0;
    } catch (error) {
      ctx.stderr(`导入失败：${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  if (first === "accounts") {
    const sub = argv[1];
    const dataFile = runtimeOptions.dataFile ?? resolveDataFilePath(ctx.env);

    if (sub === "list") {
      try {
        const parsed = parseFlags(argv.slice(2), new Set());
        const asJson = parsed.flags.get("json") === true;
        const runtime = createMailRuntime({ dataFile, ...runtimeOptions });
        const accounts = await runtime.listAccountsView();
        if (asJson) {
          ctx.stdout(`${JSON.stringify({ count: accounts.length, accounts }, null, 2)}\n`);
        } else if (accounts.length === 0) {
          ctx.stdout(`还没有配置任何邮箱账号（数据文件: ${dataFile}）。\n`);
        } else {
          ctx.stdout(`共 ${accounts.length} 个邮箱账号（数据文件: ${dataFile}）：\n`);
          for (const account of accounts) {
            ctx.stdout(
              `- ${account.id}  ${account.address}  [${account.provider}]  ${account.host}:${account.port}${account.secure ? " (TLS)" : ""}\n`,
            );
          }
        }
        return 0;
      } catch (error) {
        ctx.stderr(`读取账号失败：${sanitize(error)}\n`);
        return 1;
      }
    }

    if (sub === "add") {
      let secret = "";
      try {
        const parsed = parseFlags(
          argv.slice(2),
          new Set(["provider", "address", "username", "host", "port"]),
        );
        const provider = parsed.flags.get("provider");
        const address = parsed.flags.get("address");
        const username = parsed.flags.get("username");
        const host = parsed.flags.get("host");
        const port = parsed.flags.get("port");
        const secure = parsed.flags.get("plain") !== true;
        const fromStdin = parsed.flags.get("password-stdin") === true;

        if (fromStdin) {
          secret = (await ctx.readStdin()).replace(/\r?\n$/, "");
        } else {
          secret = ctx.env.MAILELF_PASSWORD ?? "";
        }

        if (secret === "") {
          ctx.stderr("缺少密码：请通过 --password-stdin 标准输入或 MAILELF_PASSWORD 环境变量提供。\n");
          return 2;
        }

        const runtime = createMailRuntime({ dataFile, ...runtimeOptions });
        const saved = await runtime.saveAccount({
          provider: typeof provider === "string" ? provider : "",
          address: typeof address === "string" ? address : "",
          ...(typeof username === "string" ? { username } : {}),
          ...(typeof host === "string" ? { host } : {}),
          ...(typeof port === "string" ? { port: Number(port) } : {}),
          secure,
          password: secret,
        });
        ctx.stdout(
          `已验证并保存账号：${saved.account.id} (${saved.account.address}, ${saved.account.provider})，密码已写入系统钥匙串。\n`,
        );
        return 0;
      } catch (error) {
        ctx.stderr(`添加账号失败：${sanitize(error, secret ? [secret] : [])}\n`);
        return 1;
      }
    }

    if (sub === "remove") {
      try {
        const target = argv[2]?.trim() ?? "";
        if (target === "") {
          ctx.stderr("用法：mailelf-mcp accounts remove <id或邮箱地址>\n");
          return 2;
        }
        const runtime = createMailRuntime({ dataFile, ...runtimeOptions });
        await runtime.deleteAccount({ id: target });
        ctx.stdout(`已删除账号：${target}\n`);
        return 0;
      } catch (error) {
        ctx.stderr(`删除账号失败：${sanitize(error)}\n`);
        return 1;
      }
    }

    ctx.stderr(`未知 accounts 子命令：${sub ?? "(空)"}\n${formatHelp()}`);
    return 2;
  }

  ctx.stderr(`未知参数：${argv.join(" ")}\n\n${formatHelp()}`);
  return 2;
}
