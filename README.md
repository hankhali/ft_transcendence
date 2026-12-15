# Neon Pong (ft_transcendence)

Neon Pong is a Pong website with user accounts, built as ft_transcendence, the final project of the 42 Abu Dhabi common core. It is a single-page app with a neon look. You can play on one keyboard, against an AI, in local tournaments, or online against another player.

## Features

- Local 1v1 on one keyboard (W/S and the arrow keys)
- AI opponent with three difficulty levels
- Local tournaments with a bracket
- Online 1v1 against another logged-in player (see below)
- Accounts with registration, login and JWT authentication; Google sign-in is optional
- Profiles with avatar upload, display name and bio
- Friends with online status
- Match history and a dashboard with stats and achievements
- English, French and Spanish
- Accessibility options: high contrast and adjustable font size

## Stack

- Frontend: TypeScript without a framework, Vite, HTML canvas for the game
- Backend: Node.js 22, Fastify 5, SQLite (better-sqlite3), @fastify/jwt, @fastify/websocket
- Local deployment: Docker Compose, with nginx as the HTTPS reverse proxy
- Public deployment: one Render web service (see `Dockerfile.render` and `render.yaml`)

## Project layout

```
Back-end/        Fastify server: routes, controllers, SQLite database
  online/        online matchmaking and the server-side game loop
  tests/         end-to-end tests for online play
Front-end/       TypeScript single-page app (Vite)
nginx/           HTTPS reverse proxy for the Docker setup
certs/           self-signed certificate for localhost (make build creates the key; it is not in git)
Docker-compose.yml, Makefile    local Docker setup
Dockerfile.render, render.yaml  single-service deployment on Render
```

## Running it locally

### With Docker

You need Docker with Docker Compose and `make`.

1. Create a `.env` file next to `Docker-compose.yml`:

   ```
   JWT_SECRET=change-me
   SESSION_SECRET=change-me-too
   ```

   Google sign-in is optional. To use it, also set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_CALLBACK_URL`.

2. Build and start:

   ```
   make build
   make start
   ```

3. Open https://localhost and accept the self-signed certificate warning.

`make stop` stops the containers. `make logs` shows the logs.

The containers set `SEED_DEMO=1`, so two demo accounts are created on startup: `demo1` and `demo2`, both with the password `demo1234`. Remove that line from `Docker-compose.yml` if you don't want accounts with a known password.

### Without Docker (development)

You need Node.js 22 or newer.

1. Start the backend:

   ```
   cd Back-end
   npm install
   ```

   Create `Back-end/.env` with `JWT_SECRET=dev-secret`, then run `npm start`. The API listens on port 5001.

2. In a second terminal, start the frontend:

   ```
   cd Front-end
   npm install
   npm run dev
   ```

3. Open https://localhost:5173. The Vite dev server forwards API and WebSocket requests to the backend.

### Tests

The online multiplayer tests start their own backend on a temporary database:

```
cd Back-end
npm run test:online
```

## Online multiplayer

Two logged-in players can play each other in real time from different browsers or computers.

How to play:

1. Log in and open Games.
2. On the 1v1 card, click Play online. You join a queue and see a waiting screen. Click Cancel to leave the queue.
3. When a second player clicks Play online, you are matched. Both of you see each other's name and avatar, and the match starts after a three-second countdown.
4. Move your paddle with W/S or the arrow keys. First to 5 points wins.
5. The result screen shows the final score. The match is saved to both players' match history and stats. (A local 1v1 counts only for the logged-in player who started it, since the second player never logged in.)

How it works:

- The browser connects to `/ws/game` over WebSocket and sends the login token as its first message. Connections with a missing or invalid token are closed.
- The server owns the ball, the paddles and the score, and runs the game at 60 steps per second. Browsers only send which keys are pressed.
- The server sends the game state about 30 times per second. The browser draws slightly behind the newest state and blends between updates, so movement looks smooth.
- If a player loses connection, the game pauses and they have 10 seconds to come back. The page reconnects automatically. After 10 seconds the other player wins by forfeit.

## Team

Built at 42 Abu Dhabi by Hanieh Khaled with Mira Taleb and Fathima Fidha.
Online multiplayer and later UI improvements were added by Hanieh Khaled.

## Live demo

https://ft-transcendence.onrender.com

Log in with `demo1` / `demo1234` in one window and `demo2` / `demo1234` in another (for example a private window), then click Play online in both to play against yourself.

It runs on a free server, so the first visit can take about a minute to wake up, and data resets from time to time.
