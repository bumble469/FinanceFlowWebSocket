import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { SignJWT } from "jose";
import { io as createClient } from "socket.io-client";
import { createSocketService } from "../server.js";

const TOKEN_SECRET = "test-socket-token-secret";
const INTERNAL_SECRET = "test-internal-secret";
const services = [];
const clients = [];

async function startService() {
  const service = createSocketService({
    allowedOrigins: ["http://localhost:3000"],
    internalSecret: INTERNAL_SECRET,
    socketTokenSecret: TOKEN_SECRET,
    logger: { error() {} },
  });
  services.push(service);
  await new Promise((resolve) => service.httpServer.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${service.httpServer.address().port}`;
}

async function signToken(
  claims = { sub: "user-1", name: "User One", purpose: "socket" },
  { secret = TOKEN_SECRET, expiresAt = "1m" } = {},
) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(secret));
}

function socketToken(sub = "user-1", name = "User One") {
  return signToken({ sub, name, purpose: "socket" });
}

function connect(url, token) {
  const client = createClient(url, {
    path: "/socket.io",
    forceNew: true,
    reconnection: false,
    auth: token ? { token } : {},
  });
  clients.push(client);
  return client;
}

function waitForConnect(client) {
  return new Promise((resolve, reject) => {
    client.once("connect", resolve);
    client.once("connect_error", reject);
  });
}

async function expectRejected(url, token) {
  const client = connect(url, token);
  const error = await new Promise((resolve, reject) => {
    client.once("connect_error", resolve);
    client.once("connect", () => reject(new Error("Connection should have been rejected")));
  });
  assert.equal(error.message, "Unauthorized");
}

function postInternalEvent(url, body, secret = INTERNAL_SECRET) {
  return fetch(`${url}/internal/events/user`, {
    method: "POST",
    headers: {
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
  for (const service of services.splice(0)) service.close();
});

test("health endpoint reports readiness", async () => {
  const url = await startService();
  const response = await fetch(`${url}/healthz`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("service refuses to start without required secrets", () => {
  const base = {
    allowedOrigins: ["http://localhost:3000"],
    internalSecret: INTERNAL_SECRET,
    socketTokenSecret: TOKEN_SECRET,
  };

  assert.throws(() => createSocketService({ ...base, socketTokenSecret: undefined }), /SOCKET_TOKEN_SECRET/);
  assert.throws(() => createSocketService({ ...base, internalSecret: "" }), /SOCKET_INTERNAL_SECRET/);
  assert.throws(() => createSocketService({ ...base, allowedOrigins: [] }), /ALLOWED_ORIGINS/);
});

test("internal user event relay requires the secret and restricts event names", async () => {
  const url = await startService();

  const missingSecret = await postInternalEvent(url, { userId: "user-1", event: "chat:read", payload: {} }, null);
  const wrongSecret = await postInternalEvent(url, { userId: "user-1", event: "chat:read", payload: {} }, "wrong-secret");
  const invalidEvent = await postInternalEvent(url, { userId: "user-1", event: "arbitrary:event", payload: {} });

  assert.equal(missingSecret.status, 401);
  assert.equal(wrongSecret.status, 401);
  assert.equal(invalidEvent.status, 400);
});

test("internal user event relay delivers the unchanged payload to the target user's socket", async () => {
  const url = await startService();
  const recipient = connect(url, await socketToken("user-1"));
  await waitForConnect(recipient);

  const received = new Promise((resolve) => recipient.once("chat:read", resolve));
  const response = await postInternalEvent(url, {
    userId: "user-1",
    event: "chat:read",
    payload: { connectionId: "connection-1", readBy: "user-2" },
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await received, { connectionId: "connection-1", readBy: "user-2" });
});

test("internal events only reach the targeted user", async () => {
  const url = await startService();
  const target = connect(url, await socketToken("user-1"));
  const bystander = connect(url, await socketToken("user-2"));
  await Promise.all([waitForConnect(target), waitForConnect(bystander)]);

  let bystanderGotEvent = false;
  bystander.on("notification:new", () => {
    bystanderGotEvent = true;
  });
  const received = new Promise((resolve) => target.once("notification:new", resolve));

  await postInternalEvent(url, { userId: "user-1", event: "notification:new", payload: { id: "n1" } });
  await received;

  assert.equal(bystanderGotEvent, false);
});

test("socket accepts a valid socket token", async () => {
  const url = await startService();
  const client = connect(url, await socketToken());
  await waitForConnect(client);

  assert.equal(client.connected, true);
});

test("socket rejects a missing token", async () => {
  const url = await startService();
  await expectRejected(url, null);
});

test("socket rejects a token without the socket purpose", async () => {
  const url = await startService();
  await expectRejected(url, await signToken({ sub: "user-1", email: "user@example.test", role: "USER" }));
});

test("socket rejects a token signed with a different secret", async () => {
  const url = await startService();
  const forged = await signToken(
    { sub: "user-1", name: "Mallory", purpose: "socket" },
    { secret: "some-other-secret" },
  );
  await expectRejected(url, forged);
});

test("socket rejects an expired token", async () => {
  const url = await startService();
  const expired = await signToken(
    { sub: "user-1", name: "User One", purpose: "socket" },
    { expiresAt: Math.floor(Date.now() / 1000) - 60 },
  );
  await expectRejected(url, expired);
});

test("typing events are relayed to the recipient only", async () => {
  const url = await startService();
  const sender = connect(url, await socketToken("user-1"));
  const recipient = connect(url, await socketToken("user-2"));
  await Promise.all([waitForConnect(sender), waitForConnect(recipient)]);

  const received = new Promise((resolve) => recipient.once("chat:typing", resolve));
  sender.emit("chat:typing", {
    recipientId: "user-2",
    conversationId: "conversation-1",
    connectionId: "connection-1",
    isTyping: true,
  });

  assert.deepEqual(await received, {
    conversationId: "conversation-1",
    connectionId: "connection-1",
    isTyping: true,
  });
});

test("edit locks deny a second editor when multiple editing is disabled", async () => {
  const url = await startService();
  const firstEditor = connect(url, await socketToken("user-1", "First"));
  const secondEditor = connect(url, await socketToken("user-2", "Second"));
  await Promise.all([waitForConnect(firstEditor), waitForConnect(secondEditor)]);

  const item = { planId: "plan-1", itemType: "task", itemId: "task-1", allowMultipleEditing: false };
  assert.deepEqual(await firstEditor.emitWithAck("editing:join", item), { granted: true });
  assert.deepEqual(await secondEditor.emitWithAck("editing:join", item), {
    granted: false,
    lockedByName: "First",
  });
});

test("edit locks allow several editors when multiple editing is enabled", async () => {
  const url = await startService();
  const firstEditor = connect(url, await socketToken("user-1", "First"));
  const secondEditor = connect(url, await socketToken("user-2", "Second"));
  await Promise.all([waitForConnect(firstEditor), waitForConnect(secondEditor)]);

  const item = { planId: "plan-1", itemType: "task", itemId: "task-1", allowMultipleEditing: true };
  assert.deepEqual(await firstEditor.emitWithAck("editing:join", item), { granted: true });
  assert.deepEqual(await secondEditor.emitWithAck("editing:join", item), { granted: true });
});

test("edit lock is released when the first editor leaves", async () => {
  const url = await startService();
  const firstEditor = connect(url, await socketToken("user-1", "First"));
  const secondEditor = connect(url, await socketToken("user-2", "Second"));
  await Promise.all([waitForConnect(firstEditor), waitForConnect(secondEditor)]);

  const item = { planId: "plan-1", itemType: "task", itemId: "task-1", allowMultipleEditing: false };
  await firstEditor.emitWithAck("editing:join", item);
  firstEditor.emit("editing:leave", item);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(await secondEditor.emitWithAck("editing:join", item), { granted: true });
});

test("presence shows the name from the token, not a client-supplied name", async () => {
  const url = await startService();
  const editor = connect(url, await socketToken("user-1", "Real Name"));
  await waitForConnect(editor);

  const presence = new Promise((resolve) => editor.once("editing:presence-update", resolve));
  editor.emit("join-plan", "plan-1");
  await editor.emitWithAck("editing:join", {
    planId: "plan-1",
    itemType: "task",
    itemId: "task-1",
    userName: "Spoofed Name",
    allowMultipleEditing: true,
  });

  assert.deepEqual(await presence, {
    itemType: "task",
    itemId: "task-1",
    editors: [{ userId: "user-1", userName: "Real Name" }],
  });
});