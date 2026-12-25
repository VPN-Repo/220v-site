export type ChatAttachmentKind = "image" | "video" | "zip" | "file";

export type ChatAttachment = {
  url: string;
  fileName: string;
  mimeType?: string;
  kind?: ChatAttachmentKind;
};

export type ChatMessage = {
  id: number;
  text: string;
  sender: "client" | "operator";
  operatorName: string | null;
  dateTime: string;
  status: string;
  attachments?: ChatAttachment[];
};

export type PendingMessage = {
  message: ChatMessage;
  sentId?: number;
  acknowledged?: boolean;
  attachmentUrl?: string;
  lastKnownId: number;
};

function ordered(messages: ChatMessage[]) {
  return messages.sort((a, b) => Date.parse(a.dateTime) - Date.parse(b.dateTime)
    || (a.id > 0 && b.id > 0 ? a.id - b.id : 0));
}

// Only keep the last good window while Talk-Me returns an empty or older snapshot.
// Never combine history belonging to different visitors.
export function updateHistory(previous: ChatMessage[], incoming: ChatMessage[]) {
  const unique = new Map<number, ChatMessage>();
  for (const message of incoming) {
    const id = Number(message.id);
    if (Number.isSafeInteger(id) && id > 0) unique.set(id, { ...message, id });
  }
  const next = ordered([...unique.values()]);
  const last = previous[previous.length - 1];
  if (!next.length || (last && !unique.has(last.id) && next[next.length - 1].id < last.id)) return previous;
  return next;
}

function matches(message: ChatMessage, pending: PendingMessage) {
  if (message.sender !== "client") return false;
  if (pending.sentId) return message.id === pending.sentId;
  // A poll may beat the send acknowledgement. Only match new, exact copies.
  if (message.id <= pending.lastKnownId) return false;
  const delta = Date.parse(message.dateTime) - Date.parse(pending.message.dateTime);
  if (!Number.isFinite(delta) || delta < -10_000 || delta > 120_000) return false;
  const text = message.text.trim().replace(/\r\n/g, "\n");
  if (!pending.message.attachments?.length) return text === pending.message.text.trim();
  if (!pending.attachmentUrl || !text.endsWith("\n" + pending.attachmentUrl)) return false;
  return text.split("\n").slice(0, -2).join("\n").trim() === pending.message.text.trim();
}

export function chatTimeline(history: ChatMessage[], pending: PendingMessage[]) {
  const used = new Set<number>();
  const unmatched: PendingMessage[] = [];
  // Reserve exact IDs first. One server message can confirm only one local send.
  for (const item of [...pending].sort((a, b) => Number(!!b.sentId) - Number(!!a.sentId))) {
    const match = history.find((message) => !used.has(message.id) && matches(message, item));
    if (match) {
      used.add(match.id);
    } else {
      unmatched.push(item);
    }
  }
  return {
    messages: ordered([...history, ...unmatched.map((item) => item.message)]),
    pending: pending.filter((item) => !item.acknowledged || unmatched.includes(item))
      .map((item) => used.size && item.acknowledged && !item.sentId
        ? { ...item, lastKnownId: Math.max(item.lastKnownId, ...used) } : item),
  };
}
