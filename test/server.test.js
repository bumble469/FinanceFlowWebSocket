import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { SignJWT } from "jose";
import { io as createClient } from "socket.io-client";
import { createSocketService } from "../server.js";

const JWT_SECRET = "test-jwt-secret-for-socket-service";
const INTERNAL_SECRET = "test-internal-secret";
const services = [];
const clients = [];

async function startService() {
  const service = createSocketService({
    allowedOrigins: ["http://localhost:3000"],
    internalSecret: INTERNAL_SECRET,
    jwtSecret: JWT_SECRET,
    logger: { error() {} },
  });
  services.push(service);
  await new Promise((resolve) => service.httpServer.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${service.httpServer.address().port}`;
}

async function accessToken(claims = { sub: "user-1", email: "user@example.test", role: "USER" }) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime("1m")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

function connect(url, token) {
  const client = createClient(url, {
    path: "/socket.io",
    forceNew: true,
    reconnection: false,
    extraHeaders: token ? { Cookie: `access_token=${token}` } : {},
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => new Promise((resolve) => {
    if (!client.connected) return resolve();
    client.once("disconnect", resolve);
    client.disconnect();
    resolve();
  })));
  await Promise.all(services.splice(0).map((service) => new Promise((resolve) => {
    service.close();
    resolve();
  })));
});

test("health endpoint reports readiness", async () => {
  const url = await startService();
  const response = await fetch(`${url}/healthz`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("internal user event relay requires the secret and restricts event names", async () => {
  const url = await startService();
  const body = JSON.stringify({ userId: "user-1", event: "chat:read", payload: {} });
  const denied = await fetch(`${url}/internal/events/user`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const invalidEvent = await fetch(`${url}/internal/events/user`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${INTERNAL_SECRET}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ userId: "user-1", event: "arbitrary:event", payload: {} }),
  });

  assert.equal(denied.status, 401);
  assert.equal(invalidEvent.status, 400);
});

test("internal user event relay delivers the unchanged payload to the target user's socket", async () => {
  const url = await startService();
  const recipient = connect(url, await accessToken());
  const connected = new Promise((resolve, reject) => {
    recipient.once("connect", resolve);
    recipient.once("connect_error", reject);
  });
  await connected;

  const received = new Promise((resolve) => recipient.once("chat:read", resolve));
  const response = await fetch(`${url}/internal/events/user`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${INTERNAL_SECRET}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      userId: "user-1",
      event: "chat:read",
      payload: { connectionId: "connection-1", readBy: "user-2" },
    }),
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await received, { connectionId: "connection-1", readBy: "user-2" });
});

test("edit locks deny a second editor when multiple editing is disabled", async () => {
  const url = await startService();
  const firstEditor = connect(url, await accessToken({ sub: "user-1", email: "one@example.test", role: "USER" }));
  const secondEditor = connect(url, await accessToken({ sub: "user-2", email: "two@example.test", role: "USER" }));
  await Promise.all([firstEditor, secondEditor].map((client) => new Promise((resolve, reject) => {
    client.once("connect", resolve);
    client.once("connect_error", reject);
  })));

  const item = { planId: "plan-1", itemType: "task", itemId: "task-1", allowMultipleEditing: false };
  assert.deepEqual(
    await firstEditor.emitWithAck("editing:join", { ...item, userName: "First" }),
    { granted: true },
  );
  assert.deepEqual(
    await secondEditor.emitWithAck("editing:join", { ...item, userName: "Second" }),
    { granted: false, lockedByName: "First" },
  );
});

test("socket accepts an access token and rejects a missing cookie or non-access token", async () => {
  const url = await startService();
  const validClient = connect(url, await accessToken());
  const validConnection = new Promise((resolve, reject) => {
    validClient.once("connect", resolve);
    validClient.once("connect_error", reject);
  });
  await validConnection;

  const missingCookieClient = connect(url);
  const missingCookie = new Promise((resolve) => {
    missingCookieClient.once("connect_error", resolve);
  });
  assert.equal((await missingCookie).message, "Unauthorized");

  const invalidClient = connect(url, await accessToken({ sub: "user-1" }));
  const rejectedConnection = new Promise((resolve) => {
    invalidClient.once("connect_error", resolve);
  });

  assert.equal((await rejectedConnection).message, "Unauthorized");
});
