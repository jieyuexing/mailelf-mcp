export type ProviderId = "gmail" | "qq" | "other";

export interface AccountRecord {
  id: string;
  provider: ProviderId;
  address: string;
  username: string;
  host: string;
  port: number;
  secure: boolean;
  createdAt: string;
}

/** A record plus non-secret local metadata. */
export interface AccountView extends AccountRecord {
  needsReplyCount: number;
}

export interface Address {
  name: string | null;
  address: string;
}

export interface AttachmentInfo {
  filename: string;
  size: number;
  contentType: string | null;
}

export interface MailSummary {
  uid: number;
  from: Address;
  subject: string;
  date: string | null;
  unread: boolean;
  hasAttachments: boolean;
  snippet: string | null;
  needsReply: boolean;
}

export interface MailHeaders {
  from: Address;
  to: Address[];
  cc: Address[];
  subject: string;
  date: string | null;
  messageId: string | null;
  inReplyTo: string | null;
}

export interface MailDetail {
  uid: number;
  headers: MailHeaders;
  text: string;
  truncated: boolean;
  attachments: AttachmentInfo[];
  unread: boolean;
  needsReply: boolean;
}

export interface InboxResult {
  account: Pick<AccountRecord, "id" | "address" | "provider">;
  uidValidity: string | null;
  messages: MailSummary[];
  total: number;
  unread: number;
  needsReply: number;
  truncated: boolean;
}

export interface PendingFlags {
  uidValidity: string;
  uids: number[];
}

export type PendingStore = Record<string, PendingFlags>;

export interface ImapCredentials {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
}

export interface InboxQuery {
  limit: number;
  unreadOnly: boolean;
  /** A folder path from `folders`; INBOX when omitted. */
  folder?: string;
}

export interface FolderInfo {
  path: string;
  name: string;
  /** RFC 6154 attribute such as `\Trash`, from the server or a known folder name; null for plain folders. */
  specialUse: string | null;
  selectable: boolean;
  /** Whether the server lists folders below this one. A folder with children may be only a container. */
  hasChildren: boolean;
  /** As opening the folder read-only reports it, never from a COPYUID; null for a folder that cannot hold mail or will not open. */
  uidValidity: string | null;
  messages: number | null;
}

/** The outcome for one UID of a write; a failure never hides the others. */
export interface UidResult {
  uid: number;
  ok: boolean;
  /** Set when a move succeeded and the server reported where the message went. */
  newUid?: number | null;
  /** markRead only: the message already had the requested state, so nothing was written. */
  unchanged?: boolean;
  error?: string;
}

export interface MarkReadRequest {
  uidValidity: string;
  uids: number[];
  read: boolean;
}

export interface MoveRequest {
  uidValidity: string;
  uids: number[];
  /** The mailbox the UIDs belong to; INBOX unless an undo moves messages back out of a folder. */
  from: string;
  folder: string;
  createIfMissing: boolean;
}

export interface MarkReadOutcome {
  results: UidResult[];
}

export interface MoveOutcome {
  /** The target's path as the server lists it. */
  folder: string;
  /** UIDVALIDITY of the target as opening the folder reports it after the move; null when it will not open. */
  targetUidValidity: string | null;
  results: UidResult[];
}

export interface Backend {
  /** Verifies credentials and that INBOX exists; throws a classified MailError. */
  verify(deadlineMs: number): Promise<void>;
  inbox(query: InboxQuery, deadlineMs: number): Promise<{
    uidValidity: string | null;
    messages: MailSummary[];
    total: number;
    unread: number;
  }>;
  read(uid: number, deadlineMs: number): Promise<MailDetail>;
  folders(deadlineMs: number): Promise<FolderInfo[]>;
  markRead(request: MarkReadRequest, deadlineMs: number): Promise<MarkReadOutcome>;
  move(request: MoveRequest, deadlineMs: number): Promise<MoveOutcome>;
  search(query: string, limit: number, deadlineMs: number): Promise<{
    uidValidity: string | null;
    messages: MailSummary[];
    total: number;
    unread: number;
  }>;
}

export type BackendFactory = (credentials: ImapCredentials) => Backend;

export type OperationAction = "markRead" | "move";

/** One write, kept so it can be undone. Holds UIDs and folder names only, never a subject or body. */
export interface OperationRecord {
  at: string;
  action: OperationAction;
  account: string;
  from: string;
  /** Source UIDVALIDITY. */
  uidValidity: string;
  /** The UIDs that changed. */
  uids: number[];
  /** markRead: the state the messages were set to. */
  read?: boolean;
  /** move: the target folder and, per moved UID, where it went (null when the server did not say). */
  folder?: string;
  targetUidValidity?: string | null;
  newUids?: Array<number | null>;
}
