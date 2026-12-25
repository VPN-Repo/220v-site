import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Paperclip, Send, X } from "lucide-react";
import { useNavigate } from "react-router-dom";

import DashboardSidebar from "@/components/DashboardSidebar";
import { useDashboardSidebarItems } from "@/hooks/useDashboardSidebarItems";
import { apiBase, apiPost, apiUploadForm } from "@/lib/api";
import {
  buildTalkMeCustomFields,
  buildTalkMeVisitorName,
  ensureTalkMeScript,
  setTalkMeClientInfo,
} from "@/lib/talkme";
import { getVpnTalkmeProfileRaw } from "@/lib/vpnStorage";
import LandingFooter from "@/pages/landing/LandingFooter";
import LandingShell from "@/pages/landing/LandingShell";
import { lockDocumentScroll } from "@/lib/scrollLock";
import { track } from "@/lib/funnel";
import {
  chatTimeline,
  updateHistory,
  type ChatAttachment,
  type ChatAttachmentKind,
  type ChatMessage,
  type PendingMessage,
} from "@/lib/chatHistory";

type ClientIdResponse = {
  clientId?: string;
};

type MessagesResponse = {
  messages?: ChatMessage[];
  hasVisitor?: boolean;
  typing?: boolean;
  searchId?: number | null;
};

type SendResponse = {
  messageId?: number | null;
};

type ChatAttachmentUploadResponse = {
  url?: string;
  path?: string;
  fileName?: string;
  mimeType?: string;
  kind?: ChatAttachmentKind;
};

type DialogStatusResponse = {
  statusLabel?: string | null;
};

type OperatorListResponse = {
  onlineCount?: number;
};

async function talkmePost<T>(
  path: string,
  body: Record<string, unknown>,
  onAuthError?: () => void,
): Promise<T> {
  const { data, error, status } = await apiPost<T>(path, body);
  if (error) {
    if (status === 401 && onAuthError) {
      onAuthError();
    }
    throw error;
  }
  return (data ?? {}) as T;
}

async function uploadChatAttachment(
  file: File,
  onAuthError?: () => void,
): Promise<ChatAttachmentUploadResponse> {
  const formData = new FormData();
  formData.append("file", file);

  const { data, error, status } = await apiUploadForm<ChatAttachmentUploadResponse>(
    "/support/chat-attachment",
    formData,
  );

  if (error) {
    if (status === 401 && onAuthError) {
      onAuthError();
    }
    throw error;
  }

  return (data ?? {}) as ChatAttachmentUploadResponse;
}

const CHAT_MESSAGES_POLL_MS = 8_000;
const CHAT_ACTIVE_POLL_MS = 5_000;
const CHAT_META_POLL_MS = 45_000;

function formatMessageTime(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

/** How close (px) to the bottom the list must be to keep following new messages. */
const CHAT_STICK_TO_BOTTOM_THRESHOLD_PX = 96;

/**
 * True when the messages list is scrolled to (or near) its end. Polling and
 * keyboard resizes only auto-scroll in that case, so reading older messages
 * is not interrupted every few seconds.
 */
export function isNearBottom(
  element: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
  threshold = CHAT_STICK_TO_BOTTOM_THRESHOLD_PX,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"]);
const videoExtensions = new Set(["mp4", "mov", "webm", "m4v", "avi", "mkv", "ogg"]);

function getFileExtension(value: string): string {
  const cleanValue = value.split(/[?#]/)[0] || "";
  const match = cleanValue.match(/\.([a-z0-9]+)$/i);
  return match?.[1]?.toLowerCase() || "";
}

function getFileNameFromUrl(url: string): string {
  try {
    const { pathname } = new URL(url);
    const name = decodeURIComponent(pathname.split("/").filter(Boolean).pop() || "");
    return name || "Вложение";
  } catch {
    return "Вложение";
  }
}

function getAttachmentKind(
  attachment: Pick<ChatAttachment, "fileName" | "kind" | "mimeType" | "url">,
): ChatAttachmentKind {
  if (attachment.kind === "image" || attachment.kind === "video" || attachment.kind === "zip") {
    return attachment.kind;
  }

  const mimeType = attachment.mimeType?.toLowerCase() || "";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.includes("zip")) return "zip";

  const extension = getFileExtension(attachment.fileName) || getFileExtension(attachment.url);
  if (imageExtensions.has(extension)) return "image";
  if (videoExtensions.has(extension)) return "video";
  if (extension === "zip") return "zip";

  return "file";
}

function isSupportAttachmentUrl(url: string): boolean {
  try {
    return new URL(url).pathname.includes("/support/chat-attachment/");
  } catch {
    return false;
  }
}

function singleUrlFromLine(line: string): string | null {
  const trimmed = line.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  return trimmed;
}

function MessageText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>]+)/gi);

  return (
    <p>
      {parts.map((part, index) =>
        /^https?:\/\//i.test(part) ? (
          <a href={part} key={`${part}-${index}`} target="_blank" rel="noreferrer">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </p>
  );
}

/**
 * Операторы (TalkMe) присылают вложения одной строкой вида
 * `имя-файла.jpg (8 Kb) https://fs.site-chat.me/.../file.jpg`.
 * Вытаскиваем из такой строки ссылку и человекочитаемое имя.
 */
function inlineAttachmentFromLine(line: string): ChatAttachment | null {
  const trimmed = line.trim();
  const urlMatch = trimmed.match(/\s+(https?:\/\/\S+)$/i);
  if (!urlMatch) return null;

  const url = urlMatch[1];
  const textBeforeUrl = trimmed.slice(0, urlMatch.index).trim();
  const sizeMatch = textBeforeUrl.match(
    /^(.+?)\s*\(\s*\d+(?:[.,]\d+)?\s*(?:b|kb|kib|mb|mib|gb|gib|байт(?:а|ов)?|кб|мб|гб)\s*\)$/i,
  );
  if (!sizeMatch) return null;

  const fileName = sizeMatch[1].trim() || getFileNameFromUrl(url);
  const kind = getAttachmentKind({ url, fileName });

  if (kind === "file" && !isSupportAttachmentUrl(url)) return null;

  return { url, fileName, kind };
}

export function parseMessageForDisplay(message: ChatMessage): { text: string; attachments: ChatAttachment[] } {
  const attachments = [...(message.attachments ?? [])];
  const textLines: string[] = [];
  const lines = message.text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fileNameMatch = line.trim().match(/^Файл:\s*(.+)$/i);
    const nextUrl = index + 1 < lines.length ? singleUrlFromLine(lines[index + 1]) : null;

    if (fileNameMatch && nextUrl) {
      const fileName = fileNameMatch[1].trim() || getFileNameFromUrl(nextUrl);
      attachments.push({
        url: nextUrl,
        fileName,
        kind: getAttachmentKind({ url: nextUrl, fileName }),
      });
      index += 1;
      continue;
    }

    const inlineAttachment = inlineAttachmentFromLine(line);
    if (inlineAttachment) {
      attachments.push(inlineAttachment);
      continue;
    }

    const lineUrl = singleUrlFromLine(line);
    if (lineUrl) {
      const fileName = getFileNameFromUrl(lineUrl);
      const kind = getAttachmentKind({ url: lineUrl, fileName });
      if (kind !== "file" || isSupportAttachmentUrl(lineUrl)) {
        attachments.push({ url: lineUrl, fileName, kind });
        continue;
      }
    }

    textLines.push(line);
  }

  const uniqueAttachments = attachments.filter(
    (attachment, index, all) => all.findIndex((candidate) => candidate.url === attachment.url) === index,
  );

  return {
    text: textLines.join("\n").trim(),
    attachments: uniqueAttachments,
  };
}

function ChatAttachmentPreview({
  attachment,
  onImageClick,
}: {
  attachment: ChatAttachment;
  onImageClick: (attachment: ChatAttachment) => void;
}) {
  const kind = getAttachmentKind(attachment);
  const fileName = attachment.fileName || getFileNameFromUrl(attachment.url);

  if (kind === "image") {
    return (
      <div className="support2-attachment support2-attachment--image">
        <button
          type="button"
          className="support2-attachment__image-preview"
          onClick={() => onImageClick({ ...attachment, fileName })}
          title="Открыть изображение"
        >
          <img src={attachment.url} alt={fileName} loading="lazy" decoding="async" />
        </button>
      </div>
    );
  }

  if (kind === "video") {
    return (
      <div className="support2-attachment support2-attachment--video">
        <video src={attachment.url} controls preload="metadata" playsInline />
        <a href={attachment.url} target="_blank" rel="noreferrer">
          {fileName}
        </a>
      </div>
    );
  }

  return (
    <a
      className="support2-attachment support2-attachment--file"
      href={attachment.url}
      target="_blank"
      rel="noreferrer"
    >
      <Paperclip size={16} aria-hidden="true" />
      <span>{fileName}</span>
      {kind === "zip" ? <small>ZIP</small> : null}
    </a>
  );
}

function readTalkMeCustomFields(): ReturnType<typeof buildTalkMeCustomFields> | undefined {
  const raw = getVpnTalkmeProfileRaw();
  if (!raw) return undefined;

  try {
    const parsed = JSON.parse(raw) as Parameters<typeof buildTalkMeCustomFields>[0];
    return buildTalkMeCustomFields(parsed);
  } catch {
    return undefined;
  }
}

const Chat = () => {
  useEffect(() => {
    track("support_open", { once: true });
  }, []);
  const sidebar = useDashboardSidebarItems();
  return <ChatSession key={sidebar.email} {...sidebar} />;
};

const ChatSession = ({ email, items, handleLogout }: ReturnType<typeof useDashboardSidebarItems>) => {
  const navigate = useNavigate();
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [initialLoading, setInitialLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [onlineCount, setOnlineCount] = useState<number | null>(null);
  const [operatorTyping, setOperatorTyping] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [lightboxImage, setLightboxImage] = useState<ChatAttachment | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  /** Отправленные сообщения, которых ещё нет в ответе Talk-Me. */
  const pendingMessagesRef = useRef<PendingMessage[]>([]);
  const historyRef = useRef<ChatMessage[]>([]);
  const visitorRef = useRef<number | null>(null);
  const retryAtRef = useRef(0);
  const syncAfterSendRef = useRef(() => {});
  const localIdRef = useRef(0);
  /** Follow new messages only while the user is at the end of the list. */
  const stickToBottomRef = useRef(true);

  const handleAuthError = useCallback(() => {
    setError("Сессия истекла. Войдите снова.");
    navigate("/", { replace: true });
  }, [navigate]);

  const scrollMessagesToEnd = useCallback(() => {
    const container = messagesContainerRef.current;
    const endEl = messagesEndRef.current;
    if (!container || !endEl || !stickToBottomRef.current) return;

    const { overflowY } = window.getComputedStyle(container);
    if (overflowY === "auto" || overflowY === "scroll") {
      container.scrollTop = container.scrollHeight;
      return;
    }

    const rect = endEl.getBoundingClientRect();
    const viewHeight = window.visualViewport?.height ?? window.innerHeight;
    if (rect.bottom > viewHeight - 12) {
      window.scrollBy({ top: rect.bottom - viewHeight + 12, left: 0, behavior: "auto" });
    }
  }, []);

  const resizeDraftTextarea = useCallback((textarea: HTMLTextAreaElement | null) => {
    if (!textarea) return;

    const { maxHeight } = window.getComputedStyle(textarea);
    const parsedMaxHeight = Number.parseFloat(maxHeight);
    const hasMaxHeight = Number.isFinite(parsedMaxHeight);

    textarea.style.height = "auto";
    textarea.style.height = `${hasMaxHeight ? Math.min(textarea.scrollHeight, parsedMaxHeight) : textarea.scrollHeight}px`;
    textarea.style.overflowY = hasMaxHeight && textarea.scrollHeight > parsedMaxHeight ? "auto" : "hidden";
  }, []);

  const renderHistory = useCallback(() => {
    const timeline = chatTimeline(historyRef.current, pendingMessagesRef.current);
    pendingMessagesRef.current = timeline.pending;
    setMessages(timeline.messages);
  }, []);

  const loadMessages = useCallback(async (signal: AbortSignal) => {
    const result = await apiPost<MessagesResponse>("/talkme/messages", { limit: 200 }, signal);
    if (signal.aborted) return;
    if (result.status === 401) return handleAuthError();
    if (result.status === 429) {
      retryAtRef.current = Date.now() + 1000 * (result.retryAfterSec || 15);
    }
    if (result.error) throw result.error;
    const data = result.data;
    setOperatorTyping(data?.typing === true);
    if (data?.hasVisitor !== false && Array.isArray(data?.messages)) {
      const visitor = data.searchId ?? null;
      const previous = visitorRef.current === visitor ? historyRef.current : [];
      visitorRef.current = visitor;
      historyRef.current = updateHistory(previous, data.messages);
      renderHistory();
    }
    setError(null);
  }, [handleAuthError, renderHistory]);

  const refreshMeta = useCallback(async () => {
    await Promise.all([
      talkmePost<OperatorListResponse>("/talkme/operator-list", {}, handleAuthError)
        .then((data) => setOnlineCount(typeof data.onlineCount === "number" ? data.onlineCount : null))
        .catch(() => setOnlineCount(null)),
      talkmePost<DialogStatusResponse>("/talkme/dialog-status", {}, handleAuthError)
        .then((data) => setStatusLabel(data.statusLabel || null))
        .catch(() => setStatusLabel(null)),
    ]);
  }, [handleAuthError]);

  useEffect(() => {
    if (!email) return;

    let cancelled = false;

    talkmePost<ClientIdResponse>("/talkme/client-id", {}, handleAuthError)
      .then((data) => {
        if (cancelled) return;
        const syntheticClientId = typeof data.clientId === "string" ? data.clientId.trim() : "";
        if (!syntheticClientId) return;

        ensureTalkMeScript({ clientId: syntheticClientId });

        const syncClientInfo = () => {
          if (cancelled) return;
          setTalkMeClientInfo({
            email,
            custom: readTalkMeCustomFields(),
          });
        };
        syncClientInfo();
        window.setTimeout(syncClientInfo, 800);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [email, handleAuthError]);

  useEffect(() => {
    if (!email) return;

    let cancelled = false;
    fetch(`${apiBase}/announcement`)
      .then((r) => r.json() as Promise<{ text?: unknown }>)
      .then((data) => {
        if (cancelled) return;
        if (typeof data?.text === "string" && data.text.trim()) {
          setAnnouncement(data.text.trim());
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [email]);

  useEffect(() => {
    if (!email) return;
    let timer: number | undefined;
    let active: AbortController | null = null;
    let afterSend = false;
    let activeUntil = 0;
    let lastStart = 0;

    // One history request at a time, including after sending and restoring a mobile tab.
    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      if (document.hidden || active) return;
      timer = window.setTimeout(poll, Math.max(delay, retryAtRef.current - Date.now()));
    };
    const poll = async () => {
      if (active || document.hidden) return;
      const request = new AbortController();
      active = request;
      lastStart = Date.now();
      afterSend = false;
      const timeout = window.setTimeout(() => request.abort(), 15_000);
      try {
        await loadMessages(request.signal);
      } catch (err) {
        if (active === request) setError(err instanceof Error ? err.message : "Не удалось загрузить сообщения");
      } finally {
        window.clearTimeout(timeout);
        if (active === request) {
          if (request.signal.aborted) setError("Чат не ответил вовремя. Повторяем запрос.");
          active = null;
          setInitialLoading(false);
          const interval = Date.now() < activeUntil ? CHAT_ACTIVE_POLL_MS : CHAT_MESSAGES_POLL_MS;
          schedule(afterSend ? 700 : interval);
        }
      }
    };
    const pause = () => {
      window.clearTimeout(timer);
      active?.abort();
      active = null;
      lastStart = 0;
    };
    const resume = () => {
      if (document.hidden) return pause();
      if (!lastStart || Date.now() - lastStart >= 1000) schedule(0);
    };
    syncAfterSendRef.current = () => {
      activeUntil = Date.now() + 60_000;
      afterSend = true;
      schedule(700);
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("pagehide", pause);
    window.addEventListener("online", resume);
    window.addEventListener("focus", resume);
    return () => {
      pause();
      syncAfterSendRef.current = () => {};
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
    };
  }, [email, loadMessages]);

  useEffect(() => {
    if (!email) return;
    const refresh = () => {
      if (!document.hidden && Date.now() >= retryAtRef.current) void refreshMeta();
    };
    refresh();
    const timer = window.setInterval(refresh, CHAT_META_POLL_MS);
    return () => window.clearInterval(timer);
  }, [email, refreshMeta]);

  useEffect(() => {
    scrollMessagesToEnd();
  }, [messages, operatorTyping, scrollMessagesToEnd]);

  useEffect(() => {
    const root = document.documentElement;
    const visualViewport = window.visualViewport;
    let animationFrame = 0;

    const update = () => {
      if (animationFrame) window.cancelAnimationFrame(animationFrame);
      animationFrame = window.requestAnimationFrame(() => {
        const height = visualViewport?.height ?? window.innerHeight;
        const top = visualViewport?.offsetTop ?? 0;
        root.style.setProperty("--chat-vh", `${Math.round(height)}px`);
        root.style.setProperty("--chat-vv-top", `${Math.round(top)}px`);
        scrollMessagesToEnd();
      });
    };

    update();
    visualViewport?.addEventListener("resize", update);
    visualViewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      if (animationFrame) window.cancelAnimationFrame(animationFrame);
      visualViewport?.removeEventListener("resize", update);
      visualViewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      root.style.removeProperty("--chat-vh");
      root.style.removeProperty("--chat-vv-top");
    };
  }, [scrollMessagesToEnd]);

  useEffect(() => {
    const nextPreviewUrls = new Set(
      messages
        .flatMap((message) => message.attachments?.map((attachment) => attachment.url) ?? [])
        .filter((url) => url.startsWith("blob:")),
    );

    previewUrlsRef.current.forEach((url) => {
      if (!nextPreviewUrls.has(url)) URL.revokeObjectURL(url);
    });
    previewUrlsRef.current = nextPreviewUrls;
  }, [messages]);

  useEffect(() => {
    return () => {
      previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      previewUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    resizeDraftTextarea(textareaRef.current);
  }, [draft, resizeDraftTextarea]);

  useEffect(() => {
    if (!lightboxImage) return;

    const unlockScroll = lockDocumentScroll();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightboxImage(null);
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      unlockScroll();
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [lightboxImage]);

  const clearSelectedFile = () => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    setSelectedFile(event.target.files?.[0] ?? null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    const fileToSend = selectedFile;
    if (!email || sending || (!text && !fileToSend)) return;

    const optimisticAttachment = fileToSend
      ? {
          url: URL.createObjectURL(fileToSend),
          fileName: fileToSend.name,
          mimeType: fileToSend.type,
          kind: getAttachmentKind({
            url: fileToSend.name,
            fileName: fileToSend.name,
            mimeType: fileToSend.type,
          }),
        }
      : null;

    const optimisticMessage: ChatMessage = {
      id: --localIdRef.current,
      text,
      sender: "client",
      operatorName: null,
      dateTime: new Date().toISOString(),
      status: "sending",
      attachments: optimisticAttachment ? [optimisticAttachment] : undefined,
    };

    setDraft("");
    clearSelectedFile();
    stickToBottomRef.current = true;
    const pending: PendingMessage = {
      message: optimisticMessage,
      lastKnownId: Math.max(0, ...historyRef.current.map((message) => message.id)),
    };
    pendingMessagesRef.current.push(pending);
    renderHistory();
    setInitialLoading(false);
    setSending(true);
    setSendError(null);

    try {
      const attachment = fileToSend ? await uploadChatAttachment(fileToSend, handleAuthError) : null;
      if (fileToSend && !attachment?.url) {
        throw new Error("Файл загружен, но сервер не вернул ссылку");
      }
      pending.attachmentUrl = attachment?.url;
      const data = await talkmePost<SendResponse>(
        "/talkme/send",
        {
          text,
          attachmentUrl: attachment?.url || undefined,
          attachmentName: attachment?.fileName || fileToSend?.name || undefined,
          name: buildTalkMeVisitorName(),
          custom: readTalkMeCustomFields(),
        },
        handleAuthError,
      );

      pending.acknowledged = true;
      if (data.messageId) pending.sentId = Number(data.messageId);
      renderHistory();
      syncAfterSendRef.current();
    } catch (err) {
      // The composer stays editable while sending; keep anything typed meanwhile.
      setDraft((current) => [text, current.trim() ? current : ""].filter(Boolean).join("\n"));
      setSelectedFile(fileToSend);
      pendingMessagesRef.current = pendingMessagesRef.current.filter(
        (item) => item !== pending,
      );
      renderHistory();
      setSendError(err instanceof Error ? err.message : "Не удалось отправить сообщение");
    } finally {
      setSending(false);
    }
  };

  const operatorMobileHint =
    onlineCount === null ? "Операторы онлайн: проверяем" : `Операторы онлайн: ${onlineCount}`;

  return (
    <LandingShell
      className={`landing-root--with-sidebar landing-root--chat${
        composerFocused ? " landing-root--chat-composer-focused" : ""
      }`}
    >
      <DashboardSidebar
        items={items}
        onLogout={handleLogout}
        email={email || undefined}
        mobileTitle="Диалог с оператором"
        mobileHint={operatorMobileHint}
      />

      <main>
        <section className="app-page">
          <div className="container">
            {announcement ? (
              <section
                className="support-card support-announcement support-announcement--page-start"
                role="status"
                aria-label="Важное объявление"
              >
                <h2 className="support-card__title">Важное объявление</h2>
                <p className="support-card__subtitle whitespace-pre-wrap">{announcement}</p>
              </section>
            ) : null}

            <div className="app-page__eyebrow">Поддержка 220v</div>
            <h1 className="app-page__title">Чат с поддержкой</h1>
            <p className="app-page__subtitle">
              Если по какой то причине чат не работает, попробуйте написать нам на почту{" "}
              <a href="mailto:support@220v.shop" className="support-meta__link">
                support@220v.shop
              </a>
              .
            </p>

            <div className="support-layout support2-layout">
              <section className="support-card support2-chat">
                <div className="support2-chat__header">
                  <div className="support2-chat__title-wrap">
                    <h2 className="support-card__title">Диалог с оператором</h2>
                  </div>
                  <div className="support2-chat__badges" aria-label="Статус чата">
                    <span className="support2-chat__badge support2-chat__badge--operators">
                      {onlineCount === null
                        ? "Операторы: проверяем"
                        : onlineCount > 0
                          ? `Операторы онлайн: ${onlineCount}`
                          : "Операторы офлайн"}
                    </span>
                    {statusLabel ? <span className="support2-chat__badge">{statusLabel}</span> : null}
                  </div>
                </div>
                <p className="support2-chat__hours">Работаем ежедневно: 05:00–01:00 МСК</p>

                {sendError || error ? (
                  <div className="support2-chat__error" role="alert">
                    {sendError || error}
                  </div>
                ) : null}

                <div
                  ref={messagesContainerRef}
                  className="support2-chat__messages"
                  data-dashboard-mobile-scroll
                  aria-live="polite"
                  onScroll={(event) => {
                    stickToBottomRef.current = isNearBottom(event.currentTarget);
                  }}
                >
                  {initialLoading ? (
                    <div className="support2-chat__state">
                      <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                      Подключаемся к чату...
                    </div>
                  ) : messages.length > 0 ? (
                    messages.map((message) => {
                      const displayMessage = parseMessageForDisplay(message);

                      return (
                        <article
                          key={message.id}
                          className={`support2-message support2-message--${message.sender}`}
                        >
                          <div className="support2-message__bubble">
                            <div className="support2-message__meta">
                              <span>{message.sender === "operator" ? message.operatorName || "Оператор" : "Вы"}</span>
                              {message.dateTime ? <time>{formatMessageTime(message.dateTime)}</time> : null}
                            </div>
                            {displayMessage.text ? <MessageText text={displayMessage.text} /> : null}
                            {displayMessage.attachments.length > 0 ? (
                              <div className="support2-message__attachments">
                                {displayMessage.attachments.map((attachment) => (
                                  <span className="support2-message__attachment-item" key={attachment.url}>
                                    <ChatAttachmentPreview
                                      attachment={attachment}
                                      onImageClick={setLightboxImage}
                                    />
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        </article>
                      );
                    })
                  ) : (
                    <div className="support2-chat__state">
                      Напишите первое сообщение, и мы откроем диалог с оператором.
                    </div>
                  )}

                  {operatorTyping ? (
                    <div className="support2-chat__typing">Оператор печатает...</div>
                  ) : null}
                  <div ref={messagesEndRef} />
                </div>

                <form className="support2-chat__form" onSubmit={handleSubmit}>
                  {selectedFile ? (
                    <div className="support2-chat__file" title={selectedFile.name}>
                      <span>{selectedFile.name}</span>
                      <button type="button" onClick={clearSelectedFile} aria-label="Убрать файл" disabled={sending}>
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                  <div className="support2-chat__input-bar">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*,video/*,.zip,application/zip"
                      className="support2-chat__file-input"
                      onChange={handleFileChange}
                      disabled={!email || sending}
                    />
                    <button
                      type="button"
                      className="support2-chat__attach"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!email || sending}
                      aria-label="Прикрепить файл"
                      title="Прикрепить файл"
                    >
                      <Paperclip size={18} aria-hidden="true" />
                    </button>
                    <textarea
                      ref={textareaRef}
                      value={draft}
                      onChange={(event) => {
                        setDraft(event.target.value);
                        resizeDraftTextarea(event.currentTarget);
                      }}
                      placeholder="Опишите вопрос..."
                      enterKeyHint="send"
                      rows={1}
                      // Not disabled while sending: disabling the focused field would blur it and
                      // close the phone keyboard after every message. handleSubmit ignores repeats.
                      disabled={!email}
                      aria-busy={sending || undefined}
                      onFocus={() => setComposerFocused(true)}
                      onBlur={() => setComposerFocused(false)}
                      onKeyDown={(event) => {
                        // Enter that confirms an IME composition must not send the message.
                        if (event.nativeEvent.isComposing) return;
                        const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
                        if (event.key === "Enter" && (event.metaKey || event.ctrlKey || (coarsePointer && !event.shiftKey))) {
                          event.preventDefault();
                          event.currentTarget.form?.requestSubmit();
                        }
                      }}
                    />
                    <button
                      type="submit"
                      className="support2-chat__send"
                      // Keep focus (and the phone keyboard) in the composer when tapping send.
                      onMouseDown={(event) => event.preventDefault()}
                      disabled={!email || (!draft.trim() && !selectedFile) || sending}
                      aria-label="Отправить"
                      title="Отправить"
                    >
                      {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send size={18} />}
                    </button>
                  </div>
                </form>

              </section>
            </div>
          </div>
        </section>
      </main>

      {lightboxImage ? (
        <div
          className="support2-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.fileName || "Изображение"}
          onClick={() => setLightboxImage(null)}
        >
          <button
            type="button"
            className="support2-lightbox__close"
            onClick={() => setLightboxImage(null)}
            aria-label="Закрыть"
          >
            <X size={22} aria-hidden="true" />
          </button>
          <figure className="support2-lightbox__figure" onClick={(event) => event.stopPropagation()}>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.fileName || "Изображение"}
              decoding="async"
            />
            <figcaption className="support2-lightbox__caption">
              <span>{lightboxImage.fileName || getFileNameFromUrl(lightboxImage.url)}</span>
              <a href={lightboxImage.url} target="_blank" rel="noreferrer">
                Открыть оригинал
              </a>
            </figcaption>
          </figure>
        </div>
      ) : null}

      <LandingFooter />
    </LandingShell>
  );
};

export default Chat;
