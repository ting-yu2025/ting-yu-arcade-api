# Arcade Battleship API

Node/Hono backend for Ting-Yu's two-player Battleship game. Game rules come from `@ting-yu/arcade-core`; MongoDB stores accounts, sessions, boards, turns, and finished games.

## Local setup

1. Copy `.env.example` to `.env`. Set `MONGODB_URI` with the literal `<password>` placeholder, then enter the database user's password in `MONGODB_PASSWORD`. The API URL-encodes the password before connecting. Never commit `.env`.
2. Install packages with `npm ci` and run `npm run dev`.
3. Open `GET /health`. It returns 200 when MongoDB responds and 503 otherwise.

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

Create a Node web service from this repository. Use `npm ci` as the build command and `npm start` as the start command. Set `MONGODB_URI` with the literal `<password>` placeholder, `MONGODB_PASSWORD` with the database user's password, and optionally `MONGODB_DB` in Render's environment settings. Do not add credentials to this repository. Confirm `/health` returns 200 before testing signup and games.
