import type { Controller } from "remix/router";
import * as s from "remix/data-schema";
import { maxLength, minLength } from "remix/data-schema/checks";

import { getEnv, readClientPackagePin } from "../../config/env.ts";
import {
  authenticateClient,
  ClientNameConflictError,
  registerClient,
  updateClientLastSeenVersion,
} from "../../data/clients.ts";
import { serveUpdateManifest } from "../../data/client-package.ts";
import {
  ingestChatMessages,
  MAX_CHAT_MESSAGE_BATCH,
  MAX_CHAT_MESSAGE_TEXT_LENGTH,
} from "../../data/chat-messages.ts";
import { CHAT_MESSAGE_KINDS } from "../../data/schema.ts";
import { recordDnsDirectiveResult } from "../../data/dns-directives.ts";
import {
  registerRouterBridge,
  RouterBridgeAlreadyRegisteredError,
} from "../../data/router-bridges.ts";
import { saveClientScreenshot } from "../../data/screenshots.ts";
import { ingestVisits, VISIT_BROWSERS } from "../../data/visits.ts";
import { prismAuth } from "../../data/auth.ts";
import type { AppContext } from "../../router.ts";
import { routes } from "../../routes.ts";

let env = getEnv();

let registrationSchema = s.object({
  clientName: s.string().pipe(minLength(1), maxLength(100)),
  registrationPassword: s.string().pipe(minLength(1)),
});

let dnsResultSchema = s.object({
  commandId: s.string().pipe(minLength(1), maxLength(255)),
  status: s.string().pipe(minLength(1), maxLength(16)),
});

const MAX_VISIT_BATCH = 1000;

let visitSchema = s.object({
  browser: s.enum_(VISIT_BROWSERS),
  browserProfile: s.string().pipe(minLength(1), maxLength(255)),
  title: s.string().pipe(maxLength(2048)),
  url: s.string().pipe(minLength(1), maxLength(8192)),
  visitTime: s.string().pipe(minLength(1), maxLength(64)),
  windowsUser: s.string().pipe(minLength(1), maxLength(255)),
});

let visitBatchSchema = s.object({
  visits: s.array(visitSchema),
});

let optionalText = (max: number) => s.optional(s.nullable(s.string().pipe(maxLength(max))));

let chatMessageSchema = s.object({
  kind: s.enum_(CHAT_MESSAGE_KINDS),
  model: optionalText(255),
  projectName: optionalText(1000),
  provider: s.string().pipe(minLength(1), maxLength(100)),
  recordId: s.string().pipe(minLength(1), maxLength(64)),
  sentAt: s.string().pipe(minLength(1), maxLength(64)),
  text: s.string().pipe(maxLength(MAX_CHAT_MESSAGE_TEXT_LENGTH)),
  threadId: s.string().pipe(minLength(1), maxLength(255)),
  threadTitle: optionalText(1000),
  windowsUser: s.string().pipe(minLength(1), maxLength(255)),
});

let chatMessageBatchSchema = s.object({
  messages: s.array(chatMessageSchema),
});

const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

function readBearerCredential(request: Request) {
  let authorization = request.headers.get("authorization");
  return authorization && authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : null;
}

export const api = {
  actions: {
    async auth({ request }) {
      let pathname = new URL(request.url).pathname;
      if (
        pathname === routes.api.auth.href({ path: "sign-up/email" }) ||
        pathname === routes.api.auth.href({ path: "sign-up/social" })
      ) {
        return new Response("Not Found", { status: 404 });
      }

      return prismAuth.handler(request);
    },
  },
} satisfies Controller<typeof routes.api, AppContext>;

export const apiClients = {
  actions: {
    async register({ request }) {
      let payload: unknown;

      try {
        payload = await request.json();
      } catch {
        return Response.json(
          {
            message: "Invalid JSON body.",
          },
          { status: 400 },
        );
      }

      let parsed = s.parseSafe(registrationSchema, payload);
      if (!parsed.success) {
        return Response.json(
          {
            issues: parsed.issues,
            message: "Invalid client registration payload.",
          },
          { status: 400 },
        );
      }

      if (parsed.value.registrationPassword !== env.registrationPassword) {
        return Response.json(
          {
            message: "Invalid registration password.",
          },
          { status: 403 },
        );
      }

      try {
        let result = await registerClient(parsed.value.clientName);
        return Response.json({
          clientId: result.client.id,
          clientName: result.client.name,
          credential: result.credential,
          websocketPath: routes.websocket.href(),
        });
      } catch (error) {
        if (error instanceof ClientNameConflictError) {
          return Response.json(
            {
              message: error.message,
            },
            { status: 409 },
          );
        }

        throw error;
      }
    },

    async screenshot({ params, request }) {
      let requestClientId = request.headers.get("x-client-id")?.trim();
      let credential = readBearerCredential(request);

      if (
        !requestClientId ||
        requestClientId !== params.clientId ||
        !credential
      ) {
        return Response.json(
          {
            message: "Missing client credentials.",
          },
          { status: 401 },
        );
      }

      let client = await authenticateClient(requestClientId, credential);
      if (!client) {
        return Response.json(
          {
            message: "Invalid client credentials.",
          },
          { status: 401 },
        );
      }

      let contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
      if (contentType !== "image/png") {
        return Response.json(
          {
            message: "Screenshots must be uploaded as image/png.",
          },
          { status: 415 },
        );
      }

      let contentLengthHeader = request.headers.get("content-length");
      let contentLength = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : null;

      if (contentLength && contentLength > MAX_SCREENSHOT_BYTES) {
        return Response.json(
          {
            message: "Screenshot payload exceeds the 10 MB limit.",
          },
          { status: 413 },
        );
      }

      let screenshot = new Uint8Array(await request.arrayBuffer());
      if (screenshot.byteLength === 0) {
        return Response.json(
          {
            message: "Screenshot payload was empty.",
          },
          { status: 400 },
        );
      }

      if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
        return Response.json(
          {
            message: "Screenshot payload exceeds the 10 MB limit.",
          },
          { status: 413 },
        );
      }

      await saveClientScreenshot(client.id, screenshot);
      return new Response(null, { status: 204 });
    },

    async visits({ params, request }) {
      let requestClientId = request.headers.get("x-client-id")?.trim();
      let credential = readBearerCredential(request);

      if (
        !requestClientId ||
        requestClientId !== params.clientId ||
        !credential
      ) {
        return Response.json(
          {
            message: "Missing client credentials.",
          },
          { status: 401 },
        );
      }

      let client = await authenticateClient(requestClientId, credential);
      if (!client) {
        return Response.json(
          {
            message: "Invalid client credentials.",
          },
          { status: 401 },
        );
      }

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return Response.json(
          {
            message: "Invalid JSON body.",
          },
          { status: 400 },
        );
      }

      let parsed = s.parseSafe(visitBatchSchema, payload);
      if (!parsed.success || parsed.value.visits.length > MAX_VISIT_BATCH) {
        return Response.json(
          {
            issues: parsed.success ? undefined : parsed.issues,
            message: "Invalid Visit batch payload.",
          },
          { status: 400 },
        );
      }

      for (let visit of parsed.value.visits) {
        if (Number.isNaN(new Date(visit.visitTime).getTime())) {
          return Response.json(
            {
              message: "Invalid Visit batch payload.",
            },
            { status: 400 },
          );
        }
      }

      await ingestVisits(client.id, parsed.value.visits);
      return new Response(null, { status: 204 });
    },

    /** Chat messages the Service recorded before PrismCode sent them (ADR 0009). */
    async chatMessages({ params, request }) {
      let requestClientId = request.headers.get("x-client-id")?.trim();
      let credential = readBearerCredential(request);
      if (!requestClientId || requestClientId !== params.clientId || !credential) {
        return Response.json({ message: "Missing client credentials." }, { status: 401 });
      }

      let client = await authenticateClient(requestClientId, credential);
      if (!client) {
        return Response.json({ message: "Invalid client credentials." }, { status: 401 });
      }

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return Response.json({ message: "Invalid JSON body." }, { status: 400 });
      }

      let parsed = s.parseSafe(chatMessageBatchSchema, payload);
      if (
        !parsed.success ||
        parsed.value.messages.length > MAX_CHAT_MESSAGE_BATCH ||
        parsed.value.messages.some((message) => Number.isNaN(Date.parse(message.sentAt)))
      ) {
        return Response.json(
          {
            issues: parsed.success ? undefined : parsed.issues,
            message: "Invalid Chat message batch payload.",
          },
          { status: 400 },
        );
      }

      await ingestChatMessages(
        client.id,
        parsed.value.messages.map((message) => ({
          ...message,
          model: message.model ?? null,
          projectName: message.projectName ?? null,
          threadTitle: message.threadTitle ?? null,
        })),
      );
      return new Response(null, { status: 204 });
    },

    async dnsResult({ params, request }) {
      let requestClientId = request.headers.get("x-client-id")?.trim();
      let credential = readBearerCredential(request);

      if (
        !requestClientId ||
        requestClientId !== params.clientId ||
        !credential
      ) {
        return Response.json(
          {
            message: "Missing client credentials.",
          },
          { status: 401 },
        );
      }

      let client = await authenticateClient(requestClientId, credential);
      if (!client) {
        return Response.json(
          {
            message: "Invalid client credentials.",
          },
          { status: 401 },
        );
      }

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return Response.json(
          {
            message: "Invalid JSON body.",
          },
          { status: 400 },
        );
      }

      let parsed = s.parseSafe(dnsResultSchema, payload);
      if (!parsed.success) {
        return Response.json(
          {
            issues: parsed.issues,
            message: "Invalid DNS directive result payload.",
          },
          { status: 400 },
        );
      }

      let error =
        payload && typeof payload === "object" && "error" in payload
          ? payload.error
          : null;
      if (error !== null && error !== undefined && typeof error !== "string") {
        return Response.json(
          {
            message: "DNS directive error must be a string when provided.",
          },
          { status: 400 },
        );
      }

      if (parsed.value.status !== "applied" && parsed.value.status !== "failed") {
        return Response.json(
          {
            message: "DNS directive status must be applied or failed.",
          },
          { status: 400 },
        );
      }

      let state = await recordDnsDirectiveResult({
        clientId: client.id,
        commandId: parsed.value.commandId,
        error,
        status: parsed.value.status,
      });

      if (!state) {
        return Response.json(
          {
            message: "DNS directive command was not found for this client.",
          },
          { status: 404 },
        );
      }

      return new Response(null, { status: 204 });
    },

    async update({ params, request }) {
      return serveUpdateManifest({
        authenticate: authenticateClient,
        clientId: request.headers.get("x-client-id"),
        credential: readBearerCredential(request),
        expectedClientId: params.clientId,
        pin: readClientPackagePin(),
        recordVersion: updateClientLastSeenVersion,
        reportedVersion: request.headers.get("x-client-version"),
      });
    },
  },
} satisfies Controller<typeof routes.api.clients, AppContext>;

let bridgeRegistrationSchema = s.object({
  bridgeName: s.string().pipe(minLength(1), maxLength(100)),
  registrationPassword: s.string().pipe(minLength(1)),
});

/** The optional Router bridge (ADR 0007) registers with the same password as Clients. */
export const apiBridges = {
  actions: {
    async register({ request }) {
      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return Response.json({ message: "Invalid JSON body." }, { status: 400 });
      }

      let parsed = s.parseSafe(bridgeRegistrationSchema, payload);
      if (!parsed.success || !parsed.value.bridgeName.trim()) {
        return Response.json(
          {
            issues: parsed.success ? [] : parsed.issues,
            message: "Invalid Router bridge registration payload.",
          },
          { status: 400 },
        );
      }

      if (parsed.value.registrationPassword !== env.registrationPassword) {
        return Response.json({ message: "Invalid registration password." }, { status: 403 });
      }

      try {
        let { bridge, credential } = await registerRouterBridge(parsed.value.bridgeName);
        return Response.json({
          bridgeId: bridge.id,
          bridgeName: bridge.name,
          credential,
          websocketPath: routes.bridgeWebsocket.href(),
        });
      } catch (error) {
        if (error instanceof RouterBridgeAlreadyRegisteredError) {
          return Response.json({ message: error.message }, { status: 409 });
        }
        throw error;
      }
    },
  },
} satisfies Controller<typeof routes.api.bridges, AppContext>;
