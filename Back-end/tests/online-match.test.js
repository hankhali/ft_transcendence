// End-to-end tests for online multiplayer.
//
//   cd Back-end && npm run test:online
//
// By default this starts its own backend on a free port with a throwaway
// database. Set BASE_URL (for example http://localhost:10000) to test a
// server that is already running instead.
//
// Uses Node's built-in fetch, WebSocket and test runner (Node 22+).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const BACKEND_DIR = path.join(__dirname, '..');
const PASSWORD = 'Passw0rd!x';
let baseUrl = process.env.BASE_URL;
let server = null;
let dbFile = null;

// ------------------------------------------------------------------ helpers

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitForHealth(url, timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        try {
            const res = await fetch(`${url}/api/health`);
            if (res.ok) return;
        } catch { /* not up yet */ }
        await sleep(200);
    }
    throw new Error('backend did not start');
}

async function api(method, route, body, token) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${route}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
}

let userCounter = 0;
async function createUser() {
    const username = `t${Date.now().toString(36).slice(-6)}${userCounter++}`;
    await api('POST', '/api/register', { username, password: PASSWORD, email: `${username}@test.local` });
    const login = await api('POST', '/api/login', { username, password: PASSWORD });
    return { username, id: login.userId, token: login.token };
}

function wsUrl(query = '') {
    return `${baseUrl.replace(/^http/, 'ws')}/ws/game${query}`;
}

// A small WebSocket client that records every message.
class Client {
    constructor(url) {
        this.messages = [];
        this.waiters = [];
        this.closed = null;
        this.ws = new WebSocket(url);
        this.opened = new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve, { once: true });
            this.ws.addEventListener('error', reject, { once: true });
        });
        this.closedPromise = new Promise(resolve => {
            this.ws.addEventListener('close', (event) => {
                this.closed = { code: event.code, reason: event.reason };
                resolve(this.closed);
            });
        });
        this.ws.addEventListener('message', (event) => {
            const msg = JSON.parse(event.data);
            this.messages.push(msg);
            if (this.onMessage) this.onMessage(msg);
            for (const w of [...this.waiters]) {
                if (w.match(msg)) {
                    this.waiters.splice(this.waiters.indexOf(w), 1);
                    clearTimeout(w.timer);
                    w.resolve(msg);
                }
            }
        });
    }

    static async connect(token, { viaQuery = false } = {}) {
        const client = new Client(wsUrl(viaQuery ? `?token=${encodeURIComponent(token)}` : ''));
        await client.opened;
        if (!viaQuery) client.send({ type: 'auth', token });
        await client.waitFor('ready');
        return client;
    }

    send(msg) {
        this.ws.send(JSON.stringify(msg));
    }

    // Wait for the next message of this type (including ones already received
    // after `since`, an index into this.messages).
    waitFor(type, { timeout = 10000, since = 0, where = () => true } = {}) {
        const match = (m) => m.type === type && where(m);
        const earlier = this.messages.slice(since).find(match);
        if (earlier) return Promise.resolve(earlier);
        return new Promise((resolve, reject) => {
            const waiter = { match, resolve };
            waiter.timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                reject(new Error(`timed out waiting for "${type}"`));
            }, timeout);
            this.waiters.push(waiter);
        });
    }

    async close() {
        if (this.ws.readyState <= 1) this.ws.close();
        await this.closedPromise;
    }
}

// Left player follows the ball. Right player parks at the top and never
// moves, so the left player wins and the match ends quickly.
function playAsTracker(client, side) {
    const held = { up: false, down: false };
    const press = (key, pressed) => {
        if (held[key] !== pressed) {
            held[key] = pressed;
            client.send({ type: 'input', key, pressed });
        }
    };
    client.onMessage = (msg) => {
        if (msg.type !== 'state') return;
        const paddleCenter = msg[side] + 40;
        const diff = msg.ball.y - paddleCenter;
        press('down', diff > 6);
        press('up', diff < -6);
    };
}

async function startMatch(a, b) {
    a.send({ type: 'queue' });
    await a.waitFor('queued');
    b.send({ type: 'queue' });
    const [matchA, matchB] = await Promise.all([a.waitFor('match_found'), b.waitFor('match_found')]);
    return { matchA, matchB };
}

function latestOnlineGame(me, opponentName) {
    return me.stats.matchHistory.find(m => m.gameType === '1v1' && m.opponent === opponentName);
}

// -------------------------------------------------------------------- setup

before(async () => {
    if (baseUrl) {
        await waitForHealth(baseUrl);
        return;
    }
    const port = await freePort();
    dbFile = path.join(os.tmpdir(), `online-test-${process.pid}-${Date.now()}.db`);
    server = spawn(process.execPath, ['server.js'], {
        cwd: BACKEND_DIR,
        env: { ...process.env, PORT: String(port), JWT_SECRET: 'test-secret', DATABASE_PATH: dbFile, NODE_ENV: 'test' },
        stdio: process.env.DEBUG ? 'inherit' : 'ignore'
    });
    baseUrl = `http://localhost:${port}`;
    await waitForHealth(baseUrl);
});

after(async () => {
    if (server) {
        server.kill();
        await new Promise(r => server.once('exit', r));
    }
    if (dbFile) {
        for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
    }
});

// -------------------------------------------------------------------- tests

test('health check answers on /api/health (and /health on the backend itself)', async () => {
    // Behind the Vite dev proxy only /api/... reaches the backend.
    const routes = process.env.BASE_URL ? ['/api/health'] : ['/health', '/api/health'];
    for (const route of routes) {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { status: 'ok' });
    }
});

test('a bad token is rejected (query string and first message)', async () => {
    const viaQuery = new Client(wsUrl('?token=not-a-real-token'));
    const errA = await viaQuery.waitFor('error');
    assert.equal(errA.code, 'unauthorized');
    assert.equal((await viaQuery.closedPromise).code, 4401);

    const viaMessage = new Client(wsUrl());
    await viaMessage.opened;
    viaMessage.send({ type: 'auth', token: 'also.not.valid' });
    const errB = await viaMessage.waitFor('error');
    assert.equal(errB.code, 'unauthorized');
    assert.equal((await viaMessage.closedPromise).code, 4401);

    const noAuth = new Client(wsUrl());
    await noAuth.opened;
    noAuth.send({ type: 'queue' });
    assert.equal((await noAuth.waitFor('error')).code, 'unauthorized');
    assert.equal((await noAuth.closedPromise).code, 4401);
});

test('a valid token in the query string is accepted', async () => {
    const user = await createUser();
    const client = await Client.connect(user.token, { viaQuery: true });
    assert.equal(client.messages[0].type, 'ready');
    await client.close();
});

test('a player can leave the queue before being matched', async () => {
    const [u1, u2] = [await createUser(), await createUser()];
    const a = await Client.connect(u1.token);
    a.send({ type: 'queue' });
    await a.waitFor('queued');
    a.send({ type: 'cancel' });
    const cancelled = await a.waitFor('cancelled');
    assert.equal(cancelled.wasQueued, true);

    // The cancelled player must not be paired with the next one in line.
    const b = await Client.connect(u2.token);
    b.send({ type: 'queue' });
    await b.waitFor('queued');
    await sleep(800);
    assert.equal(a.messages.some(m => m.type === 'match_found'), false);
    assert.equal(b.messages.some(m => m.type === 'match_found'), false);
    b.send({ type: 'cancel' });
    await b.waitFor('cancelled');
    await Promise.all([a.close(), b.close()]);
});

test('two players are matched, play to the end, and the result is saved for both', { timeout: 120000 }, async () => {
    const [u1, u2] = [await createUser(), await createUser()];
    const a = await Client.connect(u1.token);
    const b = await Client.connect(u2.token);
    const { matchA, matchB } = await startMatch(a, b);

    assert.equal(matchA.roomId, matchB.roomId);
    assert.notEqual(matchA.side, matchB.side);
    assert.equal(matchA.opponent.username, u2.username);
    assert.equal(matchB.opponent.username, u1.username);
    assert.equal(matchA.config.maxScore, 5);

    const byside = { [matchA.side]: { client: a, user: u1 }, [matchB.side]: { client: b, user: u2 } };
    const left = byside.left;
    const right = byside.right;
    playAsTracker(left.client, 'left');
    right.client.send({ type: 'input', key: 'up', pressed: true });

    // The server streams state (about 30 per second).
    const firstState = await a.waitFor('state');
    assert.equal(typeof firstState.ball.x, 'number');

    const [overA, overB] = await Promise.all([
        a.waitFor('game_over', { timeout: 110000 }),
        b.waitFor('game_over', { timeout: 110000 })
    ]);
    assert.equal(overA.reason, 'score');
    assert.equal(overA.winnerId, left.user.id);
    assert.equal(overA.score.left, 5);
    assert.ok(overA.score.right < 5);
    assert.deepEqual(overA.score, overB.score);
    assert.equal(overA.saved, true);

    // Saved to both players' history, like a normal 1v1
    const meLeft = await api('GET', '/api/me', null, left.user.token);
    const meRight = await api('GET', '/api/me', null, right.user.token);
    const gameLeft = latestOnlineGame(meLeft, right.user.username);
    const gameRight = latestOnlineGame(meRight, left.user.username);
    assert.ok(gameLeft, 'winner has the match in history');
    assert.ok(gameRight, 'loser has the match in history');
    assert.equal(gameLeft.result, 'win');
    assert.equal(gameRight.result, 'loss');
    assert.equal(gameLeft.score, `5-${overA.score.right}`);
    assert.equal(gameRight.score, `${overA.score.right}-5`);
    assert.equal(meLeft.stats.gamesPlayed, 1);

    // /me must not leak the password hash
    assert.equal('password' in meLeft.user, false);
    assert.equal('password' in meRight.user, false);

    await Promise.all([a.close(), b.close()]);
});

test('a player who disconnects can come back, and loses by forfeit after 10 seconds away', { timeout: 60000 }, async () => {
    const [u1, u2] = [await createUser(), await createUser()];
    let a = await Client.connect(u1.token);
    const b = await Client.connect(u2.token);
    await startMatch(a, b);
    await b.waitFor('state');

    // Drop and come back within the window
    let mark = b.messages.length;
    await a.close();
    const away = await b.waitFor('opponent_disconnected', { since: mark });
    assert.equal(away.reconnectMs, 10000);
    await sleep(1000);
    mark = b.messages.length;
    a = await Client.connect(u1.token);
    const resumed = await a.waitFor('match_found');
    assert.equal(resumed.resumed, true);
    await b.waitFor('opponent_reconnected', { since: mark });
    assert.equal(b.messages.some(m => m.type === 'game_over'), false);

    // Leave for good: the other player wins by forfeit
    mark = b.messages.length;
    const leftAt = Date.now();
    await a.close();
    await b.waitFor('opponent_disconnected', { since: mark });
    const over = await b.waitFor('game_over', { since: mark, timeout: 15000 });
    const waited = Date.now() - leftAt;
    assert.equal(over.reason, 'forfeit');
    assert.equal(over.winnerId, u2.id);
    assert.ok(waited >= 9500 && waited < 13000, `forfeit after ${waited} ms`);

    const meWinner = await api('GET', '/api/me', null, u2.token);
    const meLeaver = await api('GET', '/api/me', null, u1.token);
    assert.equal(latestOnlineGame(meWinner, u1.username).result, 'win');
    assert.equal(latestOnlineGame(meLeaver, u2.username).result, 'loss');

    await b.close();
});
