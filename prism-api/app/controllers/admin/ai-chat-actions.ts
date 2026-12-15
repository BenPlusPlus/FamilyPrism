import { redirect } from "remix/response/redirect";

import {
  AiChatTimedNotActiveError,
  ClientNotFoundError,
  endTimedAiChat,
  extendTimedAiChat,
  InvalidAiChatChangeError,
  isAiChatAccess,
  setStandingAiChat,
  startTimedAiChat,
  type AiChatAccess,
} from "../../data/ai-chat-access.ts";
import { clearClientChatMessages } from "../../data/chat-messages.ts";
import { getClient } from "../../data/clients.ts";
import { parseDnsOverlayMinutes } from "../../data/dns-overlay.ts";
import { requireConsoleAdmin } from "../../middleware/console.ts";
import type { AppContext } from "../../router.ts";
import { routes } from "../../routes.ts";
import { withNotice, type Notice } from "../../utils/notice.ts";
import { clientTabHref } from "./client-detail-page.tsx";

const ACCESS_WORD: Record<AiChatAccess, string> = { off: "off", on: "on" };

function field(form: FormData, name: string) {
  let value = form.get(name);
  return typeof value === "string" ? value : "";
}

function minutesWord(minutes: number) {
  return minutes === 60 ? "1 hour" : `${minutes} minutes`;
}

/** Says whether the change reached the PC or waits for it to reconnect. */
function sentText(text: string, delivered: boolean) {
  return delivered
    ? `${text} Sent to the PC.`
    : `${text} The PC is offline; it catches up when it reconnects.`;
}

async function attempt(request: Request, clientId: string, work: () => Promise<Notice>) {
  let notice: Notice;
  try {
    notice = await work();
  } catch (error) {
    if (error instanceof ClientNotFoundError) {
      return redirect(
        withNotice(request, routes.admin.clients.index.href(), { text: error.message, type: "error" }),
      );
    }
    if (error instanceof AiChatTimedNotActiveError || error instanceof InvalidAiChatChangeError) {
      notice = { text: error.message, type: "error" };
    } else {
      throw error;
    }
  }

  return redirect(withNotice(request, clientTabHref(clientId, "controls"), notice));
}

type ClientActionContext = AppContext<{ clientId: string }>;

/**
 * AI chat access actions for the Client page (ADR 0009). Parents can turn AI chat on or off and
 * add time; only Console admins can clear Chat messages.
 */
export const aiChatActions = {
  async aiChat({ get, params, request }: ClientActionContext) {
    let form = get(FormData);
    let access = field(form, "access");
    let minutes = parseDnsOverlayMinutes(field(form, "durationMinutes"));

    return attempt(request, params.clientId, async () => {
      if (!isAiChatAccess(access)) {
        return { text: "Choose on or off.", type: "error" };
      }
      if (minutes === undefined) {
        return { text: "Choose one of the time limits.", type: "error" };
      }

      if (minutes === null) {
        let { delivered, result } = await setStandingAiChat(params.clientId, access);
        return {
          text: sentText(`AI chat is ${ACCESS_WORD[access]} for ${result.name}.`, delivered),
          type: "success",
        };
      }

      let { delivered, result } = await startTimedAiChat(params.clientId, access, minutes);
      return {
        text: sentText(
          `AI chat is ${ACCESS_WORD[access]} for ${minutesWord(minutes)} on ${result.client.name}.`,
          delivered,
        ),
        type: "success",
      };
    });
  },

  async extendAiChat({ get, params, request }: ClientActionContext) {
    let minutes = parseDnsOverlayMinutes(field(get(FormData), "durationMinutes"));

    return attempt(request, params.clientId, async () => {
      if (!minutes) {
        return { text: "Choose how much time to add.", type: "error" };
      }

      let { delivered, result } = await extendTimedAiChat(params.clientId, minutes);
      return {
        text: sentText(`Added ${minutesWord(minutes)} for ${result.client.name}.`, delivered),
        type: "success",
      };
    });
  },

  async endAiChat({ params, request }: ClientActionContext) {
    return attempt(request, params.clientId, async () => {
      let { delivered, result } = await endTimedAiChat(params.clientId);
      return {
        text: sentText(`AI chat time limit ended for ${result.name}.`, delivered),
        type: "success",
      };
    });
  },

  clearChatMessages: {
    middleware: [requireConsoleAdmin()],
    async handler({ params, request }: ClientActionContext) {
      let client = await getClient(params.clientId);
      if (!client) {
        return redirect(
          withNotice(request, routes.admin.clients.index.href(), {
            text: "Client not found.",
            type: "error",
          }),
        );
      }

      await clearClientChatMessages(client.id);
      return redirect(
        withNotice(request, clientTabHref(client.id, "ai-chat"), {
          text: `Cleared Chat messages for ${client.name}.`,
          type: "success",
        }),
      );
    },
  },
};
