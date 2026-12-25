import { describe, expect, it } from "vitest";
import { chatTimeline, updateHistory, type ChatMessage, type PendingMessage } from "@/lib/chatHistory";

const message = (id: number, text = "Вопрос", dateTime = "2026-01-02T06:18:00Z"): ChatMessage => ({
  id, text, dateTime, status: "", sender: "client", operatorName: null,
});
const pending = (id: number, sentId?: number): PendingMessage => ({
  message: message(id), sentId, acknowledged: true, lastKnownId: 0,
});

describe("chat history", () => {
  it("uses the provider ID even with clock skew, reordered, repeated or edited rows", () => {
    const reply = { ...message(42, "Ответ"), sender: "operator" as const };
    const history = updateHistory([], [reply, message(41), reply, message(41, "Вопрос!")]);
    const local = { ...pending(-1, 41), message: message(-1, "Вопрос", "2026-01-02T07:18:00Z") };
    const result = chatTimeline(history, [local]);
    expect(result.messages.map(m => m.text)).toEqual(["Вопрос!", "Ответ"]);
    expect(result.pending).toHaveLength(0);
  });

  it("keeps two legitimate identical sends separate when only one has been indexed", () => {
    const first = chatTimeline([message(42)], [pending(-1, 41), pending(-2, 42)]);
    expect(first.messages).toHaveLength(2);
    expect(first.pending.map(item => item.sentId)).toEqual([41]);
    const second = chatTimeline([message(41), message(42)], first.pending);
    expect(second.messages.map(m => m.id)).toEqual([41, 42]);
    expect(second.pending).toHaveLength(0);
  });

  it("never consumes a known row, a substring, an unrelated file or the same row twice", () => {
    const local = { ...pending(-1), lastKnownId: 10 };
    const history = [message(10), message(11, "Вопрос два")];
    expect(chatTimeline(history, [local]).messages).toHaveLength(3);
    const file = { ...local, attachmentUrl: "https://example.test/a",
      message: { ...message(-2, ""), attachments: [{ fileName: "a", url: "blob:local" }] } };
    expect(chatTimeline([message(12, "Файл: b\nhttps://example.test/b")], [file]).pending).toHaveLength(1);
    expect(chatTimeline([message(12, "Файл: a\nhttps://example.test/a")], [file]).pending).toHaveLength(0);
    const first = chatTimeline([message(12)], [local, pending(-2)]);
    expect(chatTimeline([message(12)], first.pending).messages).toHaveLength(2);
  });

  it("keeps the previous history during a temporary empty or outdated response", () => {
    const rows = [message(10), message(12)];
    expect(updateHistory(rows, [])).toEqual(rows);
    expect(updateHistory(rows, [message(10)])).toEqual(rows);
    expect(updateHistory(rows, [message(13)])).toEqual([message(13)]);
  });
});
