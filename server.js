import "dotenv/config";

import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import cors from "cors";
import express from "express";
import { jwtVerify } from "jose";
import { Server } from "socket.io";

const USER_EVENTS = new Set([
  "chat:new-message",
  "chat:read",
  "chat:context-changed",
  "group:new-message",
  "group:read",
  "notification:new",
  "plan:member-updated",
]);

const PRESENCE_TTL_MS = 90_000;

function parseCookie(cookieHeader, name) {
  if (!cookieHeader) return null;

  const prefix = `${name}=`;
  const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!cookie) return null;

  try {
    return decodeURIComponent(cookie.slice(prefix.length));
  } catch {
    return null;
  }
}

function isAuthorizedInternalRequest(request, secret) {
  const authorization = request.get("authorization") ?? "";
  const match = /^Bearer (.+)$/.exec(authorization);
  if (!match) return false;

  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(secret);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function createSocketService({
  allowedOrigins,
  internalSecret,
  socketTokenSecret,
  logger = console,
}) {
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0 || allowedOrigins.some((origin) => !origin)) {
    throw new Error("ALLOWED_ORIGINS must contain at least one browser origin.");
  }
  if (typeof socketTokenSecret !== "string" || socketTokenSecret.length === 0) {
    throw new Error("SOCKET_TOKEN_SECRET is required.");
  }
  const jwtKey = new TextEncoder().encode(socketTokenSecret);
  if (typeof internalSecret !== "string" || internalSecret.length === 0) {
    throw new Error("SOCKET_INTERNAL_SECRET is required.");
  }

  const originSet = new Set(allowedOrigins);
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    path: "/socket.io",
    cors: {
      origin(origin, callback) {
        callback(null, !origin || originSet.has(origin));
      },
      credentials: true,
      methods: ["GET", "POST"],
    },
  });
  const editPresence = new Map();

  app.use(cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      return callback(null, originSet.has(origin));
    },
    credentials: true,
    methods: ["GET", "POST"],
  }));
  app.use(express.json({ limit: "64kb" }));

  app.get("/healthz", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.post("/internal/events/user", (request, response) => {
    if (!isAuthorizedInternalRequest(request, internalSecret)) {
      return response.status(401).json({ error: "Unauthorized" });
    }

    const { userId, event, payload } = request.body ?? {};
    if (
      typeof userId !== "string" ||
      userId.length === 0 ||
      !USER_EVENTS.has(event) ||
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      return response.status(400).json({ error: "Invalid event request" });
    }

    io.to(`user:${userId}`).emit(event, payload);
    return response.status(202).json({ accepted: true });
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== "string" || !token) return next(new Error("Unauthorized"));

      const { payload } = await jwtVerify(token, jwtKey, { algorithms: ["HS256"] });
      if (payload.purpose !== "socket" || typeof payload.sub !== "string") {
        return next(new Error("Unauthorized"));
      }

      socket.data.userId = payload.sub;
      socket.data.userName = typeof payload.name === "string" ? payload.name : "Someone";
      return next();
    } catch (error) {
      logger.error("[socket auth] token verification failed:", error.message);
      return next(new Error("Unauthorized"));
    }
  });

  function presenceKey(planId, itemType, itemId) {
    return `${planId}:${itemType}:${itemId}`;
  }

  function broadcastPresence(planId, itemType, itemId) {
    const presenceMap = editPresence.get(presenceKey(planId, itemType, itemId));
    const editors = presenceMap
      ? Array.from(presenceMap.values()).map(({ userId, userName }) => ({ userId, userName }))
      : [];
    io.to(`plan:${planId}`).emit("editing:presence-update", { itemType, itemId, editors });
  }

  const presenceCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, presenceMap] of editPresence.entries()) {
      let changed = false;
      for (const [socketId, presence] of presenceMap.entries()) {
        if (now - presence.updatedAt > PRESENCE_TTL_MS) {
          presenceMap.delete(socketId);
          changed = true;
        }
      }

      const [planId, itemType, itemId] = key.split(":");
      if (presenceMap.size === 0) {
        editPresence.delete(key);
        if (changed) {
          io.to(`plan:${planId}`).emit("editing:presence-update", { itemType, itemId, editors: [] });
        }
      } else if (changed) {
        broadcastPresence(planId, itemType, itemId);
      }
    }
  }, 30_000);
  presenceCleanup.unref();

  io.on("connection", (socket) => {
    socket.join(`user:${socket.data.userId}`);

    socket.on("join-plan", (planId) => {
      if (typeof planId === "string" && planId.length > 0) socket.join(`plan:${planId}`);
    });

    socket.on("leave-plan", (planId) => {
      if (typeof planId === "string" && planId.length > 0) socket.leave(`plan:${planId}`);
    });

    socket.on("chat:typing", (payload = {}) => {
      if (!payload || typeof payload.recipientId !== "string" || payload.recipientId.length === 0) return;
      io.to(`user:${payload.recipientId}`).emit("chat:typing", {
        conversationId: payload.conversationId,
        connectionId: payload.connectionId,
        isTyping: payload.isTyping,
      });
    });

    socket.on("editing:join", (payload = {}, callback) => {
      if (typeof callback !== "function") return;
      if (!payload || typeof payload !== "object") {
        return callback({ granted: false, lockedByName: "another user" });
      }
      const { planId, itemType, itemId, allowMultipleEditing } = payload;
      if (![planId, itemType, itemId].every((value) => typeof value === "string" && value.length > 0)) {
        return callback({ granted: false, lockedByName: "another user" });
      }

      const key = presenceKey(planId, itemType, itemId);
      let presenceMap = editPresence.get(key);
      if (!presenceMap) {
        presenceMap = new Map();
        editPresence.set(key, presenceMap);
      }

      const others = Array.from(presenceMap.entries()).filter(([socketId]) => socketId !== socket.id);
      if (!allowMultipleEditing && others.length > 0) {
        return callback({ granted: false, lockedByName: others[0][1].userName });
      }

      presenceMap.set(socket.id, {
        userId: socket.data.userId,
        userName: socket.data.userName,
        updatedAt: Date.now(),
      });
      socket.data.editingKeys ??= new Set();
      socket.data.editingKeys.add(key);
      broadcastPresence(planId, itemType, itemId);
      return callback({ granted: true });
    });

    socket.on("editing:heartbeat", (payload = {}) => {
      if (!payload || typeof payload !== "object") return;
      const { planId, itemType, itemId } = payload;
      if (![planId, itemType, itemId].every((value) => typeof value === "string")) return;
      const entry = editPresence.get(presenceKey(planId, itemType, itemId))?.get(socket.id);
      if (entry) entry.updatedAt = Date.now();
    });

    socket.on("editing:leave", (payload = {}) => {
      if (!payload || typeof payload !== "object") return;
      const { planId, itemType, itemId } = payload;
      if (![planId, itemType, itemId].every((value) => typeof value === "string")) return;
      const key = presenceKey(planId, itemType, itemId);
      const presenceMap = editPresence.get(key);
      if (presenceMap?.delete(socket.id)) {
        socket.data.editingKeys?.delete(key);
        if (presenceMap.size === 0) editPresence.delete(key);
        broadcastPresence(planId, itemType, itemId);
      }
    });

    socket.on("disconnect", () => {
      for (const key of socket.data.editingKeys ?? []) {
        const presenceMap = editPresence.get(key);
        if (!presenceMap?.delete(socket.id)) continue;

        const [planId, itemType, itemId] = key.split(":");
        if (presenceMap.size === 0) editPresence.delete(key);
        broadcastPresence(planId, itemType, itemId);
      }
    });
  });

  return {
    app,
    httpServer,
    io,
    close() {
      clearInterval(presenceCleanup);
      io.close();
    },
  };
}

export function startSocketService(env = process.env) {
  const port = Number(env.PORT ?? 4000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }

  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const service = createSocketService({
    allowedOrigins,
    internalSecret: env.SOCKET_INTERNAL_SECRET,
    socketTokenSecret: env.SOCKET_TOKEN_SECRET,
  });

  service.httpServer.listen(port, () => {
    const address = service.httpServer.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    console.log(`[socket] listening on http://0.0.0.0:${actualPort}`);
  });

  const shutdown = () => {
    service.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return service;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startSocketService();
}
