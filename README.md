# Ting-Yu's Arcade API

Node/Hono backend for Battleship and Liar's Dice. Game rules and socket message types come from `@ting-yu/arcade-core`. MongoDB stores accounts, sessions, completed games, and permanent chat history. A separate realtime service owns active dice rooms and WebSockets.

## Local setup

1. Copy `.env.example` to `.env`. Set `MONGODB_URI` with the literal `<password>` placeholder, then enter the database user's password in `MONGODB_PASSWORD`. The API URL-encodes the password before connecting. Never commit `.env`.
2. Set `REALTIME_BASE_URL` to the realtime service and set `SERVICE_SECRET` to the same random value of at least 32 characters in both services. Keep it out of Git. The realtime service has its own, different `SOCKET_TICKET_SECRET`.
3. Install packages with `npm ci` and run `npm run dev`.
4. Open `GET /health`. It returns 200 when MongoDB responds and 503 otherwise.

Run `npm run typecheck` for strict TypeScript checking and `npm test` for API tests. WebSocket tests live in the realtime repository. The `scripts/smoke-demo.mjs` script checks a real three-player game; it saves demo passwords in an ignored local file.

The SvelteKit server, not browser JavaScript, calls these endpoints. It puts the opaque session token into an HttpOnly cookie and sends `Authorization: Bearer <token>` to the API. The API stores only a SHA-256 hash of that token. Sessions expire after seven days; logout deletes the session record. Passwords are hashed with bcrypt before storage.

## Endpoints

All request and response bodies below are JSON unless noted. Errors have an `error` string. IDs are MongoDB ObjectId strings. Coordinates are zero-based: `x` is the column and `y` is the row.

| Method and path | Request | Success | Main errors |
| --- | --- | --- | --- |
| `POST /api/auth/signup` | `{ "email": "a@example.com", "password": "at-least-eight", "icon": null }`; optional `icon` is a PNG/JPEG/WebP/GIF data URL under 100 KB | 201 `{ user, token, expiresAt }` | 400 invalid input; 409 duplicate email |
| `POST /api/auth/login` | Same as signup | 201 `{ user, token, expiresAt }` | 400 invalid input; 401 wrong credentials |
| `POST /api/auth/logout` | Bearer token | 200 `{ ok: true }` | 401 unauthenticated |
| `GET /api/auth/me` | Bearer token | 200 `{ user }` | 401 unauthenticated |
| `GET /api/games` | Bearer token | 200 `{ waiting, mine }` | 401 unauthenticated |
| `GET /api/games/finished` | No token required | 200 `{ finished }` (up to 50 recent completed games) | 500 database error |
| `POST /api/games` | Bearer token; optional `{ "placementMode": "manual" }` (default `random`) | 201 `{ game }` | 400 invalid mode; 401 unauthenticated |
| `GET /api/games/:id` | Bearer token during play; no token allowed after finish | 200 `{ game }` | 400 invalid ID; 401 unauthenticated during play; 403 other user; 404 missing game |
| `POST /api/games/:id/players` | Bearer token; empty body | 201 `{ game }` | 400 invalid ID; 401 unauthenticated; 404 missing game; 409 own/full game |
| `POST /api/games/:id/ai` | Bearer token; empty body, creator of a waiting game only | 201 `{ game }` | 400 invalid ID; 401 unauthenticated; 403 other creator; 404 missing game; 409 no longer waiting |
| `POST /api/games/:id/ships` | Bearer token; `{ "ship": "carrier", "x": 0, "y": 0, "horizontal": true }` in a manual-placement game | 201 `{ game }` | 400 invalid placement; 401 unauthenticated; 403 other user; 404 missing game; 409 already placed/not placing |
| `POST /api/games/:id/shots` | Bearer token; `{ "x": 0, "y": 0 }` | 201 `{ game, shot }` | 400 invalid coordinates; 401 unauthenticated; 403 other user; 404 missing game; 409 wrong turn/repeated shot/finished game |

The default game randomly places five non-overlapping ships on each 10×10 board. A manual-placement game starts with empty boards; each player places all five ships through `POST /ships`, and play begins only after both fleets are complete. The creator of a waiting game may instead challenge the AI; its replies and board are stored in MongoDB, and no other person can join that game. Each player sees their own fleet and only the opponent's recorded shots and sunk ships. Both full boards are visible after the game ends. The API accepts one shot per turn and uses a version check so simultaneous updates cannot overwrite each other.

## Render deployment

Create a Node web service from this repository. Use `npm ci && npm run build` as the build command and `npm start` as the start command. Set `MONGODB_URI` with the literal `<password>` placeholder, `MONGODB_PASSWORD` with the database user's password, and `MONGODB_DB` for the chosen database. Also set `REALTIME_BASE_URL` and the same `SERVICE_SECRET` used by the realtime service. Do not add credentials to this repository. Confirm `/health` returns 200 before testing signup and games.

## Project 4: Liar's Dice

The rule variant is documented in the `arcade-core` README. The room supports three to six players. All joined players must be connected to start. A bid raises quantity, or raises face at the same quantity; it cannot exceed the dice on the table. Ones are wild except for bids on ones. The loser of a challenge loses a die, then everyone still playing rerolls. The loser begins the next round if they still have dice; otherwise the next active player begins.

| Method and path | Purpose |
| --- | --- |
| `POST /api/dice/rooms` | Authenticated player creates a room and receives an eight-character code. |
| `POST /api/dice/rooms/:id/players` | Another authenticated player joins; returns 409 once started or full. |
| `GET /api/dice/rooms/:id` | Player-specific state. Other players' dice faces are hidden. |
| `POST /api/dice/rooms/:id/start` | A room player starts once at least three players are connected. |
| `POST /api/dice/rooms/:id/ticket` | Issues a signed, one-use, 20-second WebSocket ticket. |
| `GET /api/dice/rooms/:id/watch` | Public spectator view with no private dice. |
| `POST /api/dice/rooms/:id/watch-ticket` | Public spectator socket ticket. |
| `GET /api/dice/finished` | Recent completed games saved in MongoDB. |
| `GET /api/dice/high-score` | Players with the most Liar's Dice wins. |
| `POST /api/chat/ticket` | Authenticated chat socket ticket. |

The SvelteKit server calls these HTTP routes with the session token from its HttpOnly cookie. The browser never receives that session token. For a socket connection, the browser asks its SvelteKit `/ticket` endpoint for a short-lived ticket, then connects directly to the realtime service's `/ws/dice` or `/ws/chat`.

The shared TypeScript protocol uses `{ type, payload }` for every socket message. Client types are `authenticate` with `{ ticket }`, `bid` with `{ quantity, face }`, and `challenge` with `{}`. Server types are `state` with a player-specific `DiceView`, or `error` with `{ message }`. The server calculates turns, matching dice, losses, and the winner; it ignores any invented client action such as “I won.”

`DiceView` contains the player's own `yourDice`, each other player's `diceCount`, presence, turn, last bid, and the previous round's public challenge reveal. A spectator has no private dice. Each room has separate state. Synchronous WebSocket message handlers apply moves in arrival order, so two near-simultaneous moves cannot both use the same old turn.

Closing a tab marks the player disconnected. A heartbeat detects a silent dropped connection; reopening the room obtains a fresh ticket and sends the current private state. If the disconnected player has the turn for 15 seconds, the realtime service automatically challenges the current bid, or makes the opening bid when no bid exists. Completed games go to the API through a `SERVICE_SECRET` protected endpoint. The realtime service retries if the API is unavailable. Active rooms are in realtime memory, so a realtime service restart ends unfinished rooms; completed summaries remain in MongoDB.

To repeat the three-account smoke test locally, run `node scripts/smoke-demo.mjs` while the API and realtime services are running. For a deployed check, set `SMOKE_BASE_URL` to the API HTTPS URL and `SMOKE_REALTIME_URL` to the realtime HTTPS URL. The script plays a complete game and checks the saved MongoDB result. Credentials stay in ignored `DEMO_ACCOUNTS.local.json` or `DEMO_ACCOUNTS.live.local.json` files; share them only through the private course submission.
