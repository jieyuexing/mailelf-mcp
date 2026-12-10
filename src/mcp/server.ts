import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { isObject } from "../core/accounts";
import { MailError, sanitize } from "../core/errors";
import { createImapBackend } from "../core/imap";
import { createKeychain, MAILELF_KEYCHAIN_SERVICE_ENV, type Keychain } from "../core/keychain";
import { createMailService, type MailLogger } from "../core/service";
import type { BackendFactory } from "../core/types";
import { createJsonFileStorage, resolveDataFilePath, type JsonStorage } from "./storage";
import { MAIL_TOOL_MAP, MAIL_TOOLS } from "./tools";

export const MCP_SERVER_NAME = "mailelf-mcp";
export const MCP_SERVER_VERSION = "0.1.0";

export interface MailRuntimeOptions {
  dataFile?: string;
  storage?: JsonStorage;
  keychain?: Keychain;
  keychainService?: string;
  backend?: BackendFactory;
  now?: () => Date;
  stderr?: (line: string) => void;
}

export function createMailRuntime(options: MailRuntimeOptions = {}) {
  const dataFile = options.dataFile ?? resolveDataFilePath();
  const storage = options.storage ?? createJsonFileStorage(dataFile);
  const serviceOverride =
    options.keychainService ??
    (process.env[MAILELF_KEYCHAIN_SERVICE_ENV]?.trim() || undefined);
  const keychain = options.keychain ?? createKeychain(serviceOverride);
  const backend = options.backend ?? createImapBackend;
  const writeStderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  const formatLog = (level: string, parts: ReadonlyArray<unknown>) => {
    const rendered = parts
      .map((part) => (typeof part === "string" ? part : sanitize(part)))
      .join(" ");
    writeStderr(`[${MCP_SERVER_NAME}] [${level}] ${rendered}`);
  };

  const log: MailLogger = {
    debug: (...parts) => formatLog("debug", parts),
    info: (...parts) => formatLog("info", parts),
    warn: (...parts) => formatLog("warn", parts),
    error: (...parts) => formatLog("error", parts),
  };

  const service = createMailService({
    storage,
    keychain,
    backend,
    log,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  return {
    dataFile,
    ...service,
  };
}

function toPublicTool(tool: (typeof MAIL_TOOLS)[number]): Tool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  };
}

export function formatToolError(error: unknown): string {
  if (error instanceof MailError) {
    return error.code === undefined ? error.message : `[${error.code}] ${error.message}`;
  }
  return sanitize(error);
}

export function createMailMcpServer(options: MailRuntimeOptions = {}) {
  const runtime = createMailRuntime(options);
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MAIL_TOOLS.map(toPublicTool),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = MAIL_TOOL_MAP.get(request.params.name);
    if (tool === undefined) {
      throw new McpError(ErrorCode.InvalidParams, `未知工具：${request.params.name}`);
    }

    const rawArgs = request.params.arguments;
    if (rawArgs !== undefined && !isObject(rawArgs)) {
      throw new McpError(ErrorCode.InvalidParams, "工具参数必须是 JSON 对象。");
    }

    try {
      const result = await runtime.api[tool.method](rawArgs ?? {});
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: formatToolError(error) }],
      };
    }
  });

  return { server, runtime };
}

export async function startStdioMcpServer(options: MailRuntimeOptions = {}) {
  const { server } = createMailMcpServer(options);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await server.connect(transport);
  return server;
}
