import type { Handle } from "remix/component";

import {
  AI_CHAT_TIME_LIMIT_MINUTES,
  otherAiChatAccess,
  type AiChatAccess,
  type AiChatTimed,
} from "../../data/ai-chat-access.ts";
import type { ChatMessageKind, ChatMessageList } from "../../data/chat-messages.ts";
import { formatDnsRemaining } from "../../data/dns-overlay.ts";
import { routes } from "../../routes.ts";
import { Icon } from "../../ui/icons.tsx";
import { formatDateTime } from "../../utils/time-zone.ts";

export interface AiChatView {
  /** Whether the Client's Service is new enough to answer PrismCode. */
  capable: boolean;
  minVersion: string;
  standing: AiChatAccess;
  timed: AiChatTimed | null;
}

export interface ChatFilter {
  search: string;
  windowsUser: string;
}

const STATE_WORD: Record<AiChatAccess, string> = { off: "off", on: "on" };
const ACTION_WORD: Record<AiChatAccess, string> = { off: "Turn off", on: "Turn on" };

const KIND_LABEL: Record<ChatMessageKind, string | null> = {
  answer: "Answer to the model",
  message: null,
  steer: "Sent during a reply",
};

/** Text longer than this is folded so one pasted file doesn't bury the rest of the log. */
const FOLD_AT = 1200;

function presetLabel(minutes: number) {
  return minutes === 60 ? "1 hr" : `${minutes} min`;
}

/** The AI chat panel on a Client's Controls tab. */
export function AiChatPanel(
  handle: Handle<{ aiChat: AiChatView; clientId: string; clientName: string }>,
) {
  return () => {
    let { aiChat, clientId, clientName } = handle.props;
    let ids = { clientId };
    let effective = aiChat.timed?.access ?? aiChat.standing;
    let next = otherAiChatAccess(aiChat.standing);

    return (
      <section class="panel" aria-labelledby="ai-chat-title">
        <div class="panel-head">
          <h2 id="ai-chat-title">AI chat</h2>
          <span class={`stamp ai-${effective}`}>{effective === "on" ? "On" : "Off"}</span>
        </div>
        <div class="panel-body device-access" data-dns-overlay={aiChat.timed ? "" : undefined}>
          {aiChat.timed ? (
            <div class="device-timed">
              <p class="device-timed-label">
                {aiChat.timed.access === "on" ? "On" : "Off"} for now, then{" "}
                {STATE_WORD[aiChat.standing]}
              </p>
              <p class="dns-remaining" data-dns-remaining data-deadline={aiChat.timed.expiresAt}>
                {formatDnsRemaining(aiChat.timed.remainingMs)}
              </p>
              <p class="hint" data-dns-restore-hint hidden>
                Time is up. AI chat should be {STATE_WORD[aiChat.standing]} again.{" "}
                <button class="btn-link" type="button" data-reload>
                  Refresh
                </button>{" "}
                to confirm.
              </p>
            </div>
          ) : null}

          {aiChat.timed ? (
            <div class="device-actions timed ai-chat-actions">
              <form method="post" action={routes.admin.clients.extendAiChat.href(ids)}>
                <div class="device-presets" role="group" aria-label={`Add AI chat time for ${clientName}`}>
                  {AI_CHAT_TIME_LIMIT_MINUTES.map((minutes) => (
                    <button class="btn secondary" type="submit" name="durationMinutes" value={String(minutes)}>
                      +{presetLabel(minutes)}
                    </button>
                  ))}
                </div>
              </form>
              <form method="post" action={routes.admin.clients.endAiChat.href(ids)}>
                <button
                  class="btn secondary"
                  type="submit"
                  aria-label={`End now; AI chat is ${STATE_WORD[aiChat.standing]} again`}
                >
                  End now
                </button>
              </form>
            </div>
          ) : (
            <form
              class="device-actions ai-chat-actions"
              method="post"
              action={routes.admin.clients.aiChat.href(ids)}
            >
              <input type="hidden" name="access" value={next} />
              <div class="device-presets" role="group" aria-label={`${ACTION_WORD[next]} AI chat`}>
                <button
                  class={next === "off" ? "btn danger" : "btn"}
                  type="submit"
                  name="durationMinutes"
                  value=""
                >
                  {ACTION_WORD[next]}
                </button>
                {AI_CHAT_TIME_LIMIT_MINUTES.map((minutes) => (
                  <button
                    class="btn secondary"
                    type="submit"
                    name="durationMinutes"
                    value={String(minutes)}
                    aria-label={`${ACTION_WORD[next]} AI chat for ${presetLabel(minutes)}`}
                  >
                    {presetLabel(minutes)}
                  </button>
                ))}
              </div>
            </form>
          )}

          <p class="hint">
            {aiChat.timed
              ? `Add time, or end it now and AI chat is ${STATE_WORD[aiChat.standing]} again.`
              : `${ACTION_WORD[next]} until you change it, or for a while and then ${STATE_WORD[aiChat.standing]} again.`}{" "}
            Applies to PrismCode for everyone on this PC. Turning it off also stops a reply in
            progress; earlier chats stay readable.
          </p>
          {aiChat.capable ? null : (
            <p class="hint">
              Needs client v{aiChat.minVersion} or newer. Until then, PrismCode on this PC keeps AI
              chat off.
            </p>
          )}
        </div>
      </section>
    );
  };
}

function chatHref(clientId: string, filter: ChatFilter, page: number) {
  let params = new URLSearchParams({ tab: "ai-chat" });
  if (filter.windowsUser) {
    params.set("user", filter.windowsUser);
  }
  if (filter.search) {
    params.set("q", filter.search);
  }
  if (page > 1) {
    params.set("page", String(page));
  }

  return `${routes.admin.clients.detail.href({ clientId })}?${params}`;
}

/** The Client's AI chat tab: Chat messages, newest first, with a Windows user filter and search. */
export function ChatMessageLog(
  handle: Handle<{
    clientId: string;
    filter: ChatFilter;
    list: ChatMessageList;
    timeZone: string;
  }>,
) {
  return () => {
    let { clientId, filter, list, timeZone } = handle.props;
    let filtered = Boolean(filter.windowsUser || filter.search);
    let windowsUsers = [...list.windowsUsers];
    if (filter.windowsUser && !windowsUsers.includes(filter.windowsUser)) {
      windowsUsers.push(filter.windowsUser);
    }

    return (
      <>
        <form class="filters" method="get" action={routes.admin.clients.detail.href({ clientId })}>
          <input type="hidden" name="tab" value="ai-chat" />
          <div class="filters-grid">
            <label class="field">
              <span>Windows user</span>
              <select name="user">
                <option value="" selected={filter.windowsUser === ""}>
                  All Windows users
                </option>
                {windowsUsers.map((windowsUser) => (
                  <option value={windowsUser} selected={filter.windowsUser === windowsUser}>
                    {windowsUser}
                  </option>
                ))}
              </select>
            </label>
            <label class="field filters-search">
              <span>Search</span>
              <span class="search-input">
                <Icon name="search" />
                <input type="search" name="q" value={filter.search} placeholder="Message text" />
              </span>
            </label>
            <div class="filters-actions">
              <button class="btn" type="submit">
                Show matches
              </button>
              {filtered ? (
                <a class="btn secondary" href={chatHref(clientId, { search: "", windowsUser: "" }, 1)}>
                  <Icon name="close" />
                  Clear
                </a>
              ) : null}
            </div>
          </div>
        </form>

        {list.messages.length === 0 ? (
          <div class="empty">
            <strong>{filtered ? "No Chat messages match." : "No Chat messages yet."}</strong>
            <p>
              {filtered
                ? "Try another Windows user or search."
                : "Messages sent to AI models from PrismCode on this PC show up here."}
            </p>
          </div>
        ) : (
          <>
            <ol class="chat-log">
              {list.messages.map((message) => {
                let kind = KIND_LABEL[message.kind];
                let where = [message.projectName, message.threadTitle].filter(Boolean).join(" · ");
                let long = message.text.length > FOLD_AT;
                return (
                  <li class="chat-message">
                    <p class="chat-meta">
                      <time datetime={message.sentAt}>{formatDateTime(message.sentAt, timeZone)}</time>
                      <span>{message.windowsUser}</span>
                      {kind ? <span class="tape">{kind}</span> : null}
                      <span class="muted">
                        {message.model ? `${message.provider} · ${message.model}` : message.provider}
                      </span>
                    </p>
                    {where ? <p class="chat-where muted">{where}</p> : null}
                    {long ? (
                      <details class="chat-fold">
                        <summary>
                          <span class="chat-text">{message.text.slice(0, FOLD_AT)}…</span>
                          <span class="btn-link">
                            Show all {message.text.length.toLocaleString("en-US")} characters
                          </span>
                        </summary>
                        <p class="chat-text">{message.text}</p>
                      </details>
                    ) : (
                      <p class="chat-text">{message.text}</p>
                    )}
                  </li>
                );
              })}
            </ol>
            {list.pageCount > 1 ? (
              <nav class="pager" aria-label="Chat message pages">
                {list.page > 1 ? (
                  <a class="btn secondary" href={chatHref(clientId, filter, list.page - 1)}>
                    <Icon name="back" />
                    Newer
                  </a>
                ) : (
                  <span class="btn secondary" aria-disabled="true">
                    <Icon name="back" />
                    Newer
                  </span>
                )}
                <span class="pager-status">
                  Page {list.page} of {list.pageCount}
                </span>
                {list.page < list.pageCount ? (
                  <a class="btn secondary" href={chatHref(clientId, filter, list.page + 1)}>
                    Older
                    <Icon name="chevron" />
                  </a>
                ) : (
                  <span class="btn secondary" aria-disabled="true">
                    Older
                    <Icon name="chevron" />
                  </span>
                )}
              </nav>
            ) : null}
          </>
        )}
      </>
    );
  };
}
