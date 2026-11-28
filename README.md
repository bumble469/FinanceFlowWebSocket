# FinanceFlow Socket.IO service

Standalone Express + Socket.IO service for FinanceFlow's realtime features. It preserves the existing `/socket.io` path, `access_token` cookie auth, user rooms, plan rooms, typing relay, edit presence/locks, and the server-to-user event names currently emitted by FinanceFlow.

## Run locally

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Set `JWT_SECRET` to the exact value used by FinanceFlow, set a strong random `SOCKET_INTERNAL_SECRET`, and add the exact FinanceFlow origin to `ALLOWED_ORIGINS`.
4. Run `npm install`, then `npm start` (or `npm run dev` while developing).
5. Confirm `http://localhost:4000/healthz` returns `{"status":"ok"}`.

For local development, set `NEXT_PUBLIC_SOCKET_URL=http://localhost:4000` in FinanceFlow and keep `ALLOWED_ORIGINS=http://localhost:3000` in this service. The browser connection must use `withCredentials: true`; both apps can use `localhost` on different ports with the existing host-only access cookie.

## FinanceFlow integration

This folder is standalone; the FinanceFlow checkout is not modified. To finish moving realtime off its Next.js process:

- Change `lib/socket-client.ts` to connect to `process.env.NEXT_PUBLIC_SOCKET_URL` while retaining `path: "/socket.io"` and `withCredentials: true`. Keep the existing event listeners and payload contracts.
- The edit-lock hook listens for plan-wide presence but does not currently emit `join-plan`; wire plan-room joins and leaves into the plan/edit lifecycle, keeping the room joined while any active editor in that tab needs it.
- Replace `lib/socket-server.ts`'s process-local `global.__io` emitter with a server-only async HTTP publisher that posts `{ userId, event, payload }` to `SOCKET_SERVER_INTERNAL_URL/internal/events/user` using `Authorization: Bearer ${SOCKET_INTERNAL_SECRET}`. Await its calls in `lib/notify.ts`, `app/api/conversations/[conversationId]/read/route.ts`, `app/api/conversations/[conversationId]/messages/route.ts`, `app/api/connections/[connectionId]/conversation/route.ts`, `app/api/groups/[workItemId]/read/route.ts`, `app/api/groups/[workItemId]/messages/route.ts`, `app/api/plan/[id]/members/[memberId]/route.ts`, and `app/api/plan/[id]/members/[memberId]/permissions/route.ts`.
- Configure private Next.js environment variables `SOCKET_SERVER_INTERNAL_URL` and `SOCKET_INTERNAL_SECRET`; configure the browser-visible `NEXT_PUBLIC_SOCKET_URL` separately. Never expose the internal secret through a `NEXT_PUBLIC_` variable.
- Locally, use `SOCKET_SERVER_INTERNAL_URL=http://localhost:4000`, `SOCKET_INTERNAL_SECRET` equal to the service's secret, and `NEXT_PUBLIC_SOCKET_URL=http://localhost:4000`.
- Once no Next.js route depends on `global.__io`, remove the custom Socket.IO/Next wrapper in FinanceFlow's `server.js`, and run Next with its standard dev/start commands. Remove `socket.io` from FinanceFlow's dependencies; retain `socket.io-client` for the frontend.

The existing access token is an HS256 JWT named `access_token` with `sub`, `email`, and `role` claims and a 15-minute expiry. The service validates those claims and the signature using the shared `JWT_SECRET`. Do not use the refresh token or pending-2FA token for socket authentication.

### Production cookie and CORS requirements

Set `ALLOWED_ORIGINS` to the exact deployed frontend origin(s), including scheme and any non-default port. CORS allows credentials only for those origins. The frontend and socket service should use HTTPS and hostnames under the same site, for example `app.example.com` and `realtime.example.com`. In that setup, update every FinanceFlow code path that sets, refreshes, or clears `access_token` to use `Domain=.example.com`; keep it `HttpOnly`, `Secure`, and `SameSite=Lax`. The current cookie is host-only, so a separate socket subdomain cannot receive it until that change is made. Update both the cookie-setting and cookie-clearing code in `app/api/auth/login/route.ts`, `app/api/auth/refresh/route.ts`, `app/api/auth/verify-email/route.ts`, `app/api/auth/two-factor/verify/route.ts`, `app/api/auth/me/route.ts`, and `lib/jwt.ts`. For unrelated sites, the current cookie contract cannot authenticate this service; do not make the cookie public or weaken socket authentication. Design an explicit secure token handoff first.

## Current realtime contract

| Direction | Event | Data / behavior |
| --- | --- | --- |
| Browser → service | `chat:typing` | `{ recipientId, conversationId, connectionId, isTyping }`; relayed to the recipient's `user:<id>` room as `{ conversationId, connectionId, isTyping }`. |
| Browser → service | `editing:join` | `{ planId, itemType, itemId, userName, allowMultipleEditing }`; acknowledgement is `{ granted }` or `{ granted: false, lockedByName }`. |
| Browser → service | `editing:heartbeat`, `editing:leave` | `{ planId, itemType, itemId }`; refreshes or releases that socket's edit presence. |
| Browser → service | `join-plan`, `leave-plan` | Plan room membership by plan ID. |
| Service → browsers | `editing:presence-update` | `{ itemType, itemId, editors: [{ userId, userName }] }` to `plan:<planId>`. |
| FinanceFlow server → service | `chat:new-message`, `chat:read`, `chat:context-changed`, `group:new-message`, `group:read`, `notification:new`, `plan:member-updated` | Existing FinanceFlow payloads passed unchanged to the target user's `user:<id>` room via the authenticated internal HTTP endpoint. |

`GET /healthz` is an unauthenticated liveness check. The internal user-event endpoint requires the private shared secret and accepts only the listed event names.
