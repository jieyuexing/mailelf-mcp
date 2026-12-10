import { isObject, listOfUids, text } from "./accounts";
import type { OperationRecord } from "./types";

/** Reads the stored write log defensively; a damaged entry is dropped, never thrown on. */
export function parseOperations(raw: unknown): OperationRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: OperationRecord[] = [];
  for (const value of raw) {
    if (!isObject(value)) continue;
    const action = value.action;
    if (action !== "markRead" && action !== "move") continue;
    const uids = listOfUids(value.uids);
    if (uids.length === 0 || text(value.at) === "" || text(value.account) === "") continue;
    const record: OperationRecord = {
      at: text(value.at),
      action,
      account: text(value.account),
      from: text(value.from) || "INBOX",
      uidValidity: text(value.uidValidity),
      uids,
    };
    if (action === "markRead") record.read = value.read === true;
    else {
      record.folder = text(value.folder);
      record.targetUidValidity =
        typeof value.targetUidValidity === "string" ? value.targetUidValidity : null;
      record.newUids = Array.isArray(value.newUids)
        ? value.newUids.map((uid) => (Number.isInteger(uid) && (uid as number) > 0 ? (uid as number) : null))
        : uids.map(() => null);
    }
    records.push(record);
  }
  return records;
}

export const MAX_OPERATIONS = 200;
/** Keep the serialized log compact even in embedded stores. */
const MAX_OPERATIONS_BYTES = 200 * 1024;

/** Appends a record and keeps the newest 200, dropping the oldest first if the size runs high. */
export function appendOperation(
  records: ReadonlyArray<OperationRecord>,
  record: OperationRecord,
): OperationRecord[] {
  const next = [...records, record].slice(-MAX_OPERATIONS);
  while (next.length > 1 && JSON.stringify(next).length > MAX_OPERATIONS_BYTES) next.shift();
  return next;
}
