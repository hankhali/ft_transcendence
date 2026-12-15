// Matchmaking queue and room registry for online play.
// One live socket per user. Two waiting players are paired into a GameRoom.

const crypto = require('crypto');
const { GameRoom } = require('./gameRoom');

class Matchmaker {
    /**
     * @param {object} options
     * @param {(result: object) => Promise<void>|void} options.saveResult
     * @param {number} [options.reconnectMs]
     * @param {object} [options.log]
     */
    constructor({ saveResult, reconnectMs = 10000, log }) {
        this.saveResult = saveResult;
        this.reconnectMs = reconnectMs;
        this.log = log;
        this.sockets = new Map();   // userId -> socket
        this.queue = [];            // [{ user, socket }]
        this.rooms = new Map();     // roomId -> GameRoom
        this.userRooms = new Map(); // userId -> GameRoom
        this.missedResults = new Map(); // userId -> game_over message they were away for
    }

    // A socket finished authenticating.
    handleConnection(socket, user) {
        const previous = this.sockets.get(user.id);
        if (previous && previous !== socket) {
            // Opening the game in a second tab takes over from the first one.
            this.removeFromQueue(user.id);
            send(previous, { type: 'error', code: 'replaced', message: 'Connected from another window.' });
            previous.close(4000, 'Replaced by a new connection');
        }
        this.sockets.set(user.id, socket);

        const room = this.userRooms.get(user.id);
        const missed = room ? null : this.missedResults.get(user.id);
        this.missedResults.delete(user.id);
        send(socket, {
            type: 'ready',
            user: { id: user.id, username: user.username },
            inMatch: Boolean(room),
            hasResult: Boolean(missed)
        });
        if (room) room.reconnect(user.id, socket);
        else if (missed) send(socket, missed.message);
    }

    handleMessage(socket, user, msg) {
        if (this.sockets.get(user.id) !== socket) return; // stale connection
        switch (msg.type) {
            case 'queue':
                this.join(socket, user);
                break;
            case 'cancel':
                this.cancel(socket, user);
                break;
            case 'input': {
                const room = this.userRooms.get(user.id);
                if (room) room.handleInput(user.id, msg);
                break;
            }
            case 'ping':
                send(socket, { type: 'pong', t: msg.t });
                break;
            default:
                send(socket, { type: 'error', code: 'bad_message', message: 'Unknown message type.' });
        }
    }

    handleClose(socket, user) {
        if (this.sockets.get(user.id) !== socket) return; // an older, replaced socket
        this.sockets.delete(user.id);
        this.removeFromQueue(user.id);
        const room = this.userRooms.get(user.id);
        if (room) room.disconnect(user.id);
    }

    join(socket, user) {
        const room = this.userRooms.get(user.id);
        if (room) {
            // Already playing: send the match again instead of queueing.
            room.reconnect(user.id, socket);
            return;
        }
        if (!this.queue.some(entry => entry.user.id === user.id)) {
            this.queue.push({ user, socket });
        }
        send(socket, { type: 'queued' });
        this.pairPlayers();
    }

    cancel(socket, user) {
        const wasQueued = this.removeFromQueue(user.id);
        send(socket, { type: 'cancelled', wasQueued });
    }

    removeFromQueue(userId) {
        const before = this.queue.length;
        this.queue = this.queue.filter(entry => entry.user.id !== userId);
        return this.queue.length !== before;
    }

    pairPlayers() {
        while (this.queue.length >= 2) {
            const players = this.queue.splice(0, 2);
            if (Math.random() > 0.5) players.reverse(); // random sides
            this.createRoom(players);
        }
    }

    createRoom(players) {
        const room = new GameRoom({
            id: crypto.randomUUID(),
            players,
            reconnectMs: this.reconnectMs,
            log: this.log,
            onGameOver: (message, absentUserIds) => {
                // Someone who comes back shortly after the match ended still sees how it ended.
                for (const userId of absentUserIds) {
                    const entry = { message };
                    this.missedResults.set(userId, entry);
                    setTimeout(() => {
                        if (this.missedResults.get(userId) === entry) this.missedResults.delete(userId);
                    }, 60000).unref();
                }
            },
            onFinish: async (result) => {
                try {
                    await this.saveResult(result);
                } finally {
                    this.rooms.delete(room.id);
                    for (const p of room.players) {
                        if (this.userRooms.get(p.user.id) === room) this.userRooms.delete(p.user.id);
                    }
                }
            }
        });
        this.rooms.set(room.id, room);
        for (const p of players) this.userRooms.set(p.user.id, room);
        this.log?.info({ roomId: room.id, players: players.map(p => p.user.username) }, 'online match started');
        room.start();
        return room;
    }
}

function send(socket, message) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(message));
}

module.exports = { Matchmaker };
