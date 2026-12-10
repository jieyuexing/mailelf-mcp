import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import type { MailApi } from "../core/service";

export type MailToolMethod = keyof MailApi;

export interface MailToolDefinition extends Tool {
  method: MailToolMethod;
}

/**
 * The 9 non-destructive MCP tools exposed by mailelf-mcp.
 */
export const MAIL_TOOLS: ReadonlyArray<MailToolDefinition> = [
  {
    name: "mail_accounts_list",
    method: "accountsList",
    title: "邮箱账号",
    description: "已添加的邮箱账号，不含密码。",
    inputSchema: {
      type: "object",
      properties: {},
    },
    annotations: {
      title: "邮箱账号",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "mail_folders",
    method: "folders",
    title: "邮箱文件夹",
    description: "列出文件夹：special-use 标记、是否有子文件夹、各自的 uidValidity 与邮件数（撤回时用）。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
      },
    },
    annotations: {
      title: "邮箱文件夹",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_inbox",
    method: "inbox",
    title: "最近邮件",
    description: "收件箱最近的邮件信封：发件人、主题、时间、预览、未读与本地待回复标记。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        limit: { type: "number", description: "取最近几封，1–50，默认 20。" },
        unreadOnly: { type: "boolean", description: "只看未读。" },
      },
    },
    annotations: {
      title: "最近邮件",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_list",
    method: "list",
    title: "文件夹里的邮件",
    description:
      "列出收件箱以外某个文件夹最近的邮件信封（uid、发件人、主题、时间）与该文件夹的 uidValidity，用来确认邮件在哪、供撤回。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        folder: { type: "string", description: "文件夹路径，取自 mail_folders。" },
        limit: { type: "number", description: "取最近几封，1–50，默认 20。" },
        unreadOnly: { type: "boolean", description: "只看未读。" },
      },
      required: ["folder"],
    },
    annotations: {
      title: "文件夹里的邮件",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_search",
    method: "search",
    title: "搜索邮件",
    description: "在收件箱里按正文与头部的文本搜索，返回邮件信封。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        query: { type: "string", description: "搜索词。" },
        limit: { type: "number", description: "最多返回几封，1–50，默认 20。" },
      },
      required: ["query"],
    },
    annotations: {
      title: "搜索邮件",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_read",
    method: "read",
    title: "读一封邮件",
    description: "按收件箱 UID 读一封邮件：必要头信息、纯文本正文（最多 6 万字符）与附件名/大小。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        uid: { type: "number", description: "inbox 结果里的 uid。" },
      },
      required: ["uid"],
    },
    annotations: {
      title: "读一封邮件",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_mark_read",
    method: "markRead",
    title: "标已读／未读",
    description: "把收件箱里的邮件置为已读或未读；逐个 uid 返回结果。会改邮箱，需先向用户列出要改的邮件并得到确认。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        uidValidity: {
          type: "string",
          description: "mail_inbox 返回的 uidValidity，必须与服务器当前值一致，否则拒绝。",
        },
        uids: {
          type: "array",
          items: { type: "number" },
          description: "邮件 uid，1–50 个。",
        },
        read: { type: "boolean", description: "true 标已读，false 标未读。" },
      },
      required: ["uidValidity", "uids", "read"],
    },
    annotations: {
      title: "标已读／未读",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "mail_move",
    method: "move",
    title: "移到文件夹",
    description:
      "把邮件移到另一个文件夹（归档即移到归档文件夹）；目标是废纸篓会被拒绝，不删除。会改邮箱，需先向用户列出要移的邮件并得到确认。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        uidValidity: {
          type: "string",
          description: "邮件所在文件夹的 uidValidity（收件箱取自 mail_inbox），必须与服务器当前值一致，否则拒绝。",
        },
        uids: {
          type: "array",
          items: { type: "number" },
          description: "邮件 uid，1–50 个。",
        },
        folder: { type: "string", description: "目标文件夹路径，取自 mail_folders。" },
        createIfMissing: { type: "boolean", description: "目标不存在时创建。" },
        from: {
          type: "string",
          description:
            "邮件所在的文件夹，默认 INBOX；撤回时填移动后的文件夹，uidValidity 用 mail_folders 或 mail_list 取到的值，uid 用 mail_list 查到的值。",
        },
      },
      required: ["uidValidity", "uids", "folder"],
    },
    annotations: {
      title: "移到文件夹",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "mail_operations",
    method: "operations",
    title: "最近的写操作",
    description:
      "最近的标已读与移动记录（时间、动作、文件夹、uid、服务器报告的新 uid），供撤回；新 uid 不一定可信，撤回前用 mail_list 核对；不含主题与正文。",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "账号 id 或邮箱地址；省略时用第一个账号。" },
        limit: { type: "number", description: "最多返回几条，1–200，默认 20。" },
      },
    },
    annotations: {
      title: "最近的写操作",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

export const MAIL_TOOL_MAP = new Map<string, MailToolDefinition>(
  MAIL_TOOLS.map((tool) => [tool.name, tool]),
);
