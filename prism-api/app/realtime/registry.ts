import { WebSocket } from "ws";

import type { AiChatAccessPayload } from "../data/ai-chat-access.ts";

export interface DisplayMessagePayload {
  messageId: string;
  text: string;
  type: "display-message";
}

export interface TakeScreenshotPayload {
  type: "take-screenshot";
}

export interface ApplyDnsStandingPayload {
  blockInternet: boolean;
  primaryIp: string | null;
  profileName: string | null;
  resetToDhcp: boolean;
  secondaryIp: string | null;
}

export interface ApplyDnsPayload {
  blockInternet: boolean;
  commandId: string;
  expiresAt?: string | null;
  primaryIp: string | null;
  profileName: string | null;
  resetToDhcp: boolean;
  restoreCommandId?: string | null;
  secondaryIp: string | null;
  standing?: ApplyDnsStandingPayload | null;
  type: "apply-dns";
}

export class ClientConnectionRegistry {
  #connections = new Map<string, Set<WebSocket>>();

  register(clientId: string, socket: WebSocket) {
    let clientSockets = this.#connections.get(clientId) ?? new Set<WebSocket>();
    clientSockets.add(socket);
    this.#connections.set(clientId, clientSockets);
  }

  unregister(clientId: string, socket: WebSocket) {
    let clientSockets = this.#connections.get(clientId);
    if (!clientSockets) {
      return;
    }

    clientSockets.delete(socket);

    if (clientSockets.size === 0) {
      this.#connections.delete(clientId);
    }
  }

  countConnectedClients() {
    return this.#connections.size;
  }

  isClientConnected(clientId: string) {
    return (this.#connections.get(clientId)?.size ?? 0) > 0;
  }

  disconnectClient(clientId: string) {
    let sockets = this.#connections.get(clientId);
    if (!sockets || sockets.size === 0) {
      return 0;
    }

    this.#connections.delete(clientId);

    for (let socket of sockets) {
      try {
        socket.close();
      } catch {
        // Let the server-side cleanup handlers dispose any broken sockets.
      }
    }

    return sockets.size;
  }

  #sendPayload(
    clientId: string,
    payload:
      | ApplyDnsPayload
      | DisplayMessagePayload
      | TakeScreenshotPayload
      | { historyCollection: boolean; type: "client-state" }
      | { aiChat: AiChatAccessPayload; type: "client-state" },
  ) {
    let sockets = this.#connections.get(clientId);
    if (!sockets || sockets.size === 0) {
      return false;
    }

    let delivered = false;
    let body = JSON.stringify(payload);

    for (let socket of sockets) {
      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }

      try {
        socket.send(body);
        delivered = true;
      } catch {
        // Let close/error handlers clean up the socket; delivery remains false for this socket.
      }
    }

    return delivered;
  }

  sendDisplayMessage(clientId: string, payload: DisplayMessagePayload) {
    return this.#sendPayload(clientId, payload);
  }

  sendTakeScreenshotCommand(clientId: string) {
    return this.#sendPayload(clientId, {
      type: "take-screenshot",
    });
  }

  sendApplyDnsCommand(clientId: string, payload: ApplyDnsPayload) {
    return this.#sendPayload(clientId, payload);
  }

  /** Older Services ignore `client-state` fields they don't know. */
  sendAiChatAccess(clientId: string, aiChat: AiChatAccessPayload) {
    return this.#sendPayload(clientId, {
      aiChat,
      type: "client-state",
    });
  }

  sendClientState(clientId: string, historyCollection: boolean) {
    return this.#sendPayload(clientId, {
      historyCollection,
      type: "client-state",
    });
  }
}

export const connectionRegistry = new ClientConnectionRegistry();
