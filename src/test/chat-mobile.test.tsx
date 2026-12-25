import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Chat, { isNearBottom } from "@/pages/Chat";
import { apiPost } from "@/lib/api";

vi.mock("@/hooks/useDashboardSidebarItems", () => ({
  useDashboardSidebarItems: () => ({ email: "user@example.com", items: [], handleLogout: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({ apiBase: "", apiPost: vi.fn(), apiUploadForm: vi.fn() }));
vi.mock("@/lib/talkme", () => ({
  buildTalkMeCustomFields: vi.fn(() => ({})),
  buildTalkMeVisitorName: vi.fn(() => "user"),
  ensureTalkMeScript: vi.fn(),
  setTalkMeClientInfo: vi.fn(),
}));
vi.mock("@/lib/vpnStorage", () => ({ getVpnTalkmeProfileRaw: () => null }));

describe("isNearBottom", () => {
  it("is true only within the threshold of the end of the list", () => {
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 520, scrollHeight: 1000, clientHeight: 400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 200, scrollHeight: 1000, clientHeight: 400 })).toBe(false);
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 })).toBe(true);
  });
});

describe("chat composer on phones", () => {
  let releaseSend: (() => void) | null = null;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({}) }));
    vi.mocked(apiPost).mockImplementation((path: string) => {
      if (path === "/talkme/send") {
        return new Promise((resolve) => {
          releaseSend = () => resolve({ data: {}, error: null, status: 200 });
        });
      }
      return Promise.resolve({ data: {}, error: null, status: 200 });
    });
  });

  afterEach(async () => {
    await act(async () => { releaseSend?.(); });
    releaseSend = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const renderChat = () =>
    render(
      <MemoryRouter>
        <Chat />
      </MemoryRouter>,
    );

  it("resumes on a restored page and ignores a late request from before suspension", async () => {
    vi.useFakeTimers();
    try {
      let release: () => void;
      let count = 0;
      const response = (text: string) => ({
        data: { searchId: 7, messages: [{ id: 8, sender: "operator", text, dateTime: "2026-01-02T06:18:00Z" }] },
        status: 200, error: null,
      });
      vi.mocked(apiPost).mockImplementation((path) => {
        if (path !== "/talkme/messages") return Promise.resolve({ data: {}, status: 200, error: null });
        if (++count === 1) return new Promise(resolve => { release = () => resolve(response("Прежний текст")); });
        return Promise.resolve(response("Свежий ответ"));
      });
      renderChat();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(count).toBe(1);
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("online"));
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(count).toBe(2);
      await act(async () => { release(); });
      expect(screen.getByText("Свежий ответ")).toBeInTheDocument();
      expect(screen.queryByText("Прежний текст")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a send only once after acknowledgement and does not wait for indexing to unlock send", async () => {
    vi.useFakeTimers();
    try {
      let sent = false;
      vi.mocked(apiPost).mockImplementation(async (path) => {
        if (path === "/talkme/send") {
          sent = true;
          return { data: { messageId: 55 }, status: 200, error: null };
        }
        const messages = sent ? [
          { id: 56, sender: "operator", text: "Ответ", dateTime: "2026-01-02T06:18:01Z" },
          { id: 55, sender: "client", text: "Вопрос", dateTime: "2026-01-02T06:18:00Z" },
        ] : [];
        return { data: { searchId: 7, messages }, status: 200, error: null };
      });
      renderChat();
      await act(() => vi.advanceTimersByTimeAsync(1));
      const input = screen.getByPlaceholderText("Опишите вопрос...");
      fireEvent.change(input, { target: { value: "Вопрос" } });
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(input).not.toHaveAttribute("aria-busy", "true");
      fireEvent.change(input, { target: { value: "Ещё вопрос" } });
      expect(screen.getByRole("button", { name: "Отправить" })).toBeEnabled();
      await act(() => vi.advanceTimersByTimeAsync(701));
      expect(screen.getAllByText("Вопрос")).toHaveLength(1);
      expect(screen.getAllByRole("article").map(row => row.textContent)).toEqual([
        expect.stringContaining("Вопрос"), expect.stringContaining("Ответ"),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves history and the unsent draft during a provider cooldown", async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      vi.mocked(apiPost).mockImplementation(async (path) => {
        if (path === "/talkme/send") {
          return { data: null, error: new Error("Не отправлено"), status: 429 };
        }
        if (path !== "/talkme/messages") return { data: {}, status: 200, error: null };
        if (++reads === 2) {
          return { data: null, status: 429, retryAfterSec: 20, error: new Error("Занято") };
        }
        return {
          data: { searchId: 7, messages: [{
            id: reads, sender: "operator", text: reads === 1 ? "Первый ответ" : "Свежий ответ",
            dateTime: "2026-01-02T06:18:00Z",
          }] },
          status: 200, error: null,
        };
      });
      renderChat();
      await act(() => vi.advanceTimersByTimeAsync(8001));
      expect(reads).toBe(2);
      expect(screen.getByText("Первый ответ")).toBeInTheDocument();
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      const input = screen.getByPlaceholderText("Опишите вопрос...");
      fireEvent.change(input, { target: { value: "Мой вопрос" } });
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await act(() => vi.advanceTimersByTimeAsync(19_990));
      expect(reads).toBe(2);
      expect(input).toHaveValue("Мой вопрос");
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(reads).toBe(3);
      expect(screen.getByText("Свежий ответ")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("Не отправлено");
      expect(input).toHaveValue("Мой вопрос");
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads the latest messages after a full remount and keeps the visitor histories separate", async () => {
    vi.useFakeTimers();
    try {
      let visitor = 1;
      vi.mocked(apiPost).mockImplementation(async (path) => ({
        data: path === "/talkme/messages" ? {
          searchId: visitor,
          messages: [{ id: 100 - visitor, sender: "operator", text: "Ответ " + visitor, dateTime: "2026-01-02T06:18:00Z" }],
        } : {},
        status: 200, error: null,
      }));
      const page = renderChat();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText("Ответ 1")).toBeInTheDocument();
      visitor = 2;
      await act(() => vi.advanceTimersByTimeAsync(8000));
      expect(screen.queryByText("Ответ 1")).toBeNull();
      expect(screen.getByText("Ответ 2")).toBeInTheDocument();
      page.unmount();
      renderChat();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getAllByText("Ответ 2")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the textarea enabled while a message is sending so the keyboard stays open", async () => {
    renderChat();
    const textarea = screen.getByPlaceholderText("Опишите вопрос...");
    expect(textarea).toHaveAttribute("enterkeyhint", "send");

    fireEvent.change(textarea, { target: { value: "Привет" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/talkme/send", expect.objectContaining({ text: "Привет" })));
    expect(textarea).not.toBeDisabled();
    expect(textarea).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Отправить" })).toBeDisabled();
  });

  it("does not send on the Enter that confirms an IME composition", () => {
    renderChat();
    const textarea = screen.getByPlaceholderText("Опишите вопрос...");
    fireEvent.change(textarea, { target: { value: "テスト" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(apiPost).not.toHaveBeenCalledWith("/talkme/send", expect.anything());
  });

  it("does not move focus away from the composer when the send button is pressed", () => {
    renderChat();
    fireEvent.change(screen.getByPlaceholderText("Опишите вопрос..."), { target: { value: "Привет" } });
    const sendButton = screen.getByRole("button", { name: "Отправить" });
    expect(sendButton).not.toBeDisabled();
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    sendButton.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
  });
});
