// WebSocket endpoint for online matches: /ws/game
// Authenticate with the normal login JWT as the first message:
// { "type": "auth", "token": "..." }. (Not in the URL: URLs end up in logs.)

const db = require('../queries/database');
const { Matchmaker } = require('../online/matchmaking');
const { saveOnlineMatchResult } = require('../controllers/onevone');

const AUTH_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 20000;
const RECONNECT_MS = 10000;

async function onlineRoutes(fastify) {
    const matchmaker = new Matchmaker({
        reconnectMs: RECONNECT_MS,
        log: fastify.log,
        saveResult: async ({ left, right, winnerId }) => {
            await saveOnlineMatchResult(left.userId, right.userId, left.score, right.score, winnerId);
        }
    });

    // Real numbers for the Games page: registered players, online matches
    // being played right now, and tournaments played to the end
    fastify.get('/site-stats', async () => ({
        players: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
        onlineMatches: matchmaker.rooms.size,
        tournaments: db.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE status = 'finished'").get().n
    }));

    fastify.get('/ws/game', { websocket: true }, (socket, request) => {
        let user = null;
        let alive = true;

        const reject = (code, message) => {
            send(socket, { type: 'error', code, message });
            socket.close(4401, 'Unauthorized');
        };

        const authenticate = (token) => {
            try {
                const payload = fastify.jwt.verify(token);
                const row = db.prepare('SELECT id, username, alias, avatar FROM users WHERE id = ?').get(payload.id);
                if (!row) throw new Error('user not found');
                user = row;
                clearTimeout(authTimer);
                matchmaker.handleConnection(socket, user);
            } catch (error) {
                reject('unauthorized', 'Invalid or expired token.');
            }
        };

        const authTimer = setTimeout(() => {
            if (!user) reject('unauthorized', 'No token received.');
        }, AUTH_TIMEOUT_MS);

        // Ping regularly so dead connections are noticed (and proxies keep it open).
        socket.on('pong', () => { alive = true; });
        const heartbeat = setInterval(() => {
            if (!alive) return socket.terminate();
            alive = false;
            socket.ping();
        }, HEARTBEAT_MS);

        socket.on('message', (raw) => {
            let msg;
            try {
                msg = JSON.parse(raw.toString());
            } catch {
                return send(socket, { type: 'error', code: 'bad_message', message: 'Messages must be JSON.' });
            }
            if (!msg || typeof msg.type !== 'string') return;
            if (!user) {
                if (msg.type === 'auth' && typeof msg.token === 'string') authenticate(msg.token);
                else reject('unauthorized', 'Authenticate first.');
                return;
            }
            matchmaker.handleMessage(socket, user, msg);
        });

        socket.on('close', () => {
            clearTimeout(authTimer);
            clearInterval(heartbeat);
            if (user) matchmaker.handleClose(socket, user);
        });
    });
}

function send(socket, message) {
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

module.exports = onlineRoutes;
