// Server-authoritative Pong match between two connected players.
// The server owns the ball, the paddles and the score. Clients only send
// which keys are held down, and receive snapshots of the game state.

const { performance } = require('perf_hooks');

// Same field and rules as the local 1v1 game (Front-end/src/pongGame.ts).
const CONFIG = Object.freeze({
    width: 800,
    height: 400,
    paddleWidth: 12,
    paddleHeight: 80,
    ballSize: 8,
    paddleSpeed: 7,      // pixels per tick
    ballSpeed: 5,        // pixels per tick when served
    maxBallSpeed: 15,    // cap so the ball can never pass through a paddle
    speedUp: 1.05,       // ball speeds up a little on every paddle hit
    maxScore: 5,         // first to 5 wins, like the local 1v1
    tickRate: 60,        // physics steps per second
    broadcastEvery: 2,   // send a snapshot every 2 ticks (30 per second)
    countdownMs: 3000,   // before kick-off and after a reconnect
    serveDelayMs: 1000   // pause after each point
});

const TICK_MS = 1000 / CONFIG.tickRate;
const SIDES = ['left', 'right'];

function publicUser(user) {
    return { id: user.id, username: user.username, alias: user.alias, avatar: user.avatar };
}

class GameRoom {
    /**
     * @param {object} options
     * @param {string} options.id
     * @param {Array<{user: object, socket: object}>} options.players  [left, right]
     * @param {number} options.reconnectMs  how long a disconnected player has to come back
     * @param {(result: object) => Promise<void>|void} options.onFinish  saves the result
     * @param {(message: object, absentUserIds: number[]) => void} [options.onGameOver]
     *        called after the result is sent, with the players who missed it
     * @param {object} [options.log]
     */
    constructor({ id, players, reconnectMs, onFinish, onGameOver, log }) {
        this.id = id;
        this.reconnectMs = reconnectMs;
        this.onFinish = onFinish;
        this.onGameOver = onGameOver;
        this.log = log;
        this.players = players.map((p, i) => ({
            user: p.user,
            socket: p.socket,
            side: SIDES[i],
            connected: true,
            input: { up: false, down: false },
            y: CONFIG.height / 2 - CONFIG.paddleHeight / 2,
            score: 0,
            reconnectTimer: null,
            reconnectDeadline: null
        }));
        this.ball = { x: CONFIG.width / 2, y: CONFIG.height / 2, vx: 0, vy: 0 };
        this.phase = 'countdown';          // countdown | playing | paused | finished
        this.phaseEndsAt = 0;              // end of countdown (performance.now() ms)
        this.serveAt = 0;                  // ball stays still until this time
        this.tick = 0;
        this.startedAt = performance.now();
        this.interval = null;
        this.accumulator = 0;
        this.lastStep = 0;
    }

    // ---------------------------------------------------------------- lifecycle

    start() {
        for (const player of this.players) {
            this.sendMatchFound(player, false);
        }
        this.resetBall(Math.random() > 0.5 ? 1 : -1);
        this.beginCountdown();
        this.lastStep = performance.now();
        this.interval = setInterval(() => this.update(), Math.floor(TICK_MS / 2));
    }

    beginCountdown() {
        const now = performance.now();
        this.phase = 'countdown';
        this.phaseEndsAt = now + CONFIG.countdownMs;
        this.serveAt = this.phaseEndsAt;
        this.broadcast({ type: 'countdown', ms: CONFIG.countdownMs });
    }

    // Fixed-step loop: run as many 60 Hz steps as real time requires.
    update() {
        const now = performance.now();
        this.accumulator += now - this.lastStep;
        this.lastStep = now;
        let steps = 0;
        while (this.accumulator >= TICK_MS && steps < 5) {
            this.step(now);
            this.accumulator -= TICK_MS;
            steps++;
            if (this.phase === 'finished') return;
        }
        if (steps === 5) this.accumulator = 0; // the process stalled; don't try to catch up
    }

    step(now) {
        if (this.phase === 'countdown' && now >= this.phaseEndsAt) {
            this.phase = 'playing';
        }
        if (this.phase === 'playing') {
            this.tick++;
            for (const player of this.players) this.movePaddle(player);
            if (now >= this.serveAt) {
                this.moveBall();
                if (this.phase === 'finished') return;
            }
            if (this.tick % CONFIG.broadcastEvery === 0) this.broadcastState(now);
        } else if (this.phase !== 'finished') {
            // Keep clients in sync while paused or counting down (30 Hz).
            this.idleTicks = (this.idleTicks || 0) + 1;
            if (this.idleTicks % CONFIG.broadcastEvery === 0) this.broadcastState(now);
        }
    }

    // ------------------------------------------------------------------ physics

    movePaddle(player) {
        let dy = 0;
        if (player.input.up) dy -= CONFIG.paddleSpeed;
        if (player.input.down) dy += CONFIG.paddleSpeed;
        player.y = Math.max(0, Math.min(player.y + dy, CONFIG.height - CONFIG.paddleHeight));
    }

    moveBall() {
        const ball = this.ball;
        const half = CONFIG.ballSize / 2;
        ball.x += ball.vx;
        ball.y += ball.vy;

        // Top and bottom walls
        if (ball.y <= half || ball.y >= CONFIG.height - half) {
            ball.vy = -ball.vy;
            ball.y = Math.max(half, Math.min(ball.y, CONFIG.height - half));
        }

        // Paddles (same hit boxes as the local game)
        const [left, right] = this.players;
        const leftX = CONFIG.paddleWidth;
        const leftRight = leftX + CONFIG.paddleWidth;
        const rightRight = CONFIG.width - CONFIG.paddleWidth;
        const rightX = rightRight - CONFIG.paddleWidth;

        if (ball.vx < 0 && this.overlapsPaddle(leftX, leftRight, left.y)) {
            ball.vx = -ball.vx;
            ball.x = leftRight + half;
            this.speedUpAndSpin();
        } else if (ball.vx > 0 && this.overlapsPaddle(rightX, rightRight, right.y)) {
            ball.vx = -ball.vx;
            ball.x = rightX - half;
            this.speedUpAndSpin();
        }

        // Points
        if (ball.x < 0) {
            this.scorePoint(right, 1);
        } else if (ball.x > CONFIG.width) {
            this.scorePoint(left, -1);
        }
    }

    overlapsPaddle(paddleLeft, paddleRight, paddleY) {
        const half = CONFIG.ballSize / 2;
        const b = this.ball;
        return b.x - half <= paddleRight && b.x + half >= paddleLeft &&
            b.y + half >= paddleY && b.y - half <= paddleY + CONFIG.paddleHeight;
    }

    speedUpAndSpin() {
        const ball = this.ball;
        ball.vx *= CONFIG.speedUp;
        ball.vy = ball.vy * CONFIG.speedUp + (Math.random() - 0.5) * 0.5;
        ball.vx = Math.sign(ball.vx) * Math.min(Math.abs(ball.vx), CONFIG.maxBallSpeed);
        ball.vy = Math.sign(ball.vy) * Math.min(Math.abs(ball.vy), CONFIG.maxBallSpeed);
    }

    scorePoint(scorer, nextDirection) {
        scorer.score++;
        if (scorer.score >= CONFIG.maxScore) {
            this.finish('score', scorer);
            return;
        }
        this.resetBall(nextDirection);
        this.serveAt = performance.now() + CONFIG.serveDelayMs;
        this.broadcast({ type: 'point', scorer: scorer.side, score: this.scores() });
    }

    resetBall(direction) {
        this.ball.x = CONFIG.width / 2;
        this.ball.y = CONFIG.height / 2;
        this.ball.vx = CONFIG.ballSpeed * direction;
        this.ball.vy = CONFIG.ballSpeed * (Math.random() > 0.5 ? 1 : -1);
    }

    // ------------------------------------------------------------------- input

    handleInput(userId, msg) {
        const player = this.playerFor(userId);
        if (!player || this.phase === 'finished') return;
        if (msg.key !== 'up' && msg.key !== 'down') return;
        player.input[msg.key] = msg.pressed === true;
    }

    // --------------------------------------------------------- disconnections

    disconnect(userId) {
        const player = this.playerFor(userId);
        if (!player || !player.connected || this.phase === 'finished') return;
        player.connected = false;
        player.socket = null;
        player.input = { up: false, down: false };
        player.reconnectDeadline = Date.now() + this.reconnectMs;
        this.phase = 'paused';
        player.reconnectTimer = setTimeout(() => this.forfeit(player), this.reconnectMs);
        const other = this.otherPlayer(player);
        this.send(other, {
            type: 'opponent_disconnected',
            reconnectMs: this.reconnectMs,
            deadline: player.reconnectDeadline
        });
    }

    reconnect(userId, socket) {
        const player = this.playerFor(userId);
        if (!player || this.phase === 'finished') return false;
        const wasAway = !player.connected;
        if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
        player.reconnectTimer = null;
        player.reconnectDeadline = null;
        player.socket = socket;
        player.connected = true;
        this.sendMatchFound(player, true);
        if (!wasAway) return true; // same player asked again; nothing else changes
        this.send(this.otherPlayer(player), { type: 'opponent_reconnected' });
        if (this.players.every(p => p.connected)) {
            this.beginCountdown();
        } else {
            // The other player is the one who is away now.
            const away = this.otherPlayer(player);
            this.send(player, {
                type: 'opponent_disconnected',
                reconnectMs: Math.max(0, away.reconnectDeadline - Date.now()),
                deadline: away.reconnectDeadline
            });
        }
        return true;
    }

    forfeit(leaver) {
        if (this.phase === 'finished') return;
        // The leaver loses. The winner is credited with the winning score so the
        // match history and stats (which compare scores) show it as a win.
        const winner = this.otherPlayer(leaver);
        winner.score = Math.max(winner.score, CONFIG.maxScore);
        this.finish('forfeit', winner);
    }

    // ------------------------------------------------------------------ finish

    async finish(reason, winner) {
        if (this.phase === 'finished') return;
        this.phase = 'finished';
        clearInterval(this.interval);
        for (const p of this.players) {
            if (p.reconnectTimer) clearTimeout(p.reconnectTimer);
            p.reconnectTimer = null;
        }
        const [left, right] = this.players;
        const result = {
            roomId: this.id,
            reason,
            winnerId: winner.user.id,
            left: { userId: left.user.id, score: left.score },
            right: { userId: right.user.id, score: right.score },
            durationMs: Math.round(performance.now() - this.startedAt)
        };
        let saved = true;
        try {
            await this.onFinish(result);
        } catch (error) {
            saved = false;
            this.log?.error({ err: error, roomId: this.id }, 'could not save online match');
        }
        const message = {
            type: 'game_over',
            reason,
            winnerId: result.winnerId,
            score: this.scores(),
            saved
        };
        this.broadcast(message);
        const absent = this.players.filter(p => !p.connected).map(p => p.user.id);
        if (this.onGameOver) this.onGameOver(message, absent);
    }

    // ----------------------------------------------------------------- helpers

    playerFor(userId) {
        return this.players.find(p => p.user.id === userId) || null;
    }

    otherPlayer(player) {
        return this.players[0] === player ? this.players[1] : this.players[0];
    }

    hasUser(userId) {
        return Boolean(this.playerFor(userId));
    }

    scores() {
        return { left: this.players[0].score, right: this.players[1].score };
    }

    sendMatchFound(player, resumed) {
        const other = this.otherPlayer(player);
        this.send(player, {
            type: 'match_found',
            roomId: this.id,
            resumed,
            side: player.side,
            you: publicUser(player.user),
            opponent: publicUser(other.user),
            score: this.scores(),
            config: {
                width: CONFIG.width,
                height: CONFIG.height,
                paddleWidth: CONFIG.paddleWidth,
                paddleHeight: CONFIG.paddleHeight,
                ballSize: CONFIG.ballSize,
                maxScore: CONFIG.maxScore
            }
        });
    }

    broadcastState(now) {
        const [left, right] = this.players;
        this.broadcast({
            type: 'state',
            t: Math.round((now - this.startedAt) * 10) / 10,
            phase: this.phase,
            ball: { x: round1(this.ball.x), y: round1(this.ball.y) },
            left: round1(left.y),
            right: round1(right.y),
            score: this.scores()
        });
    }

    broadcast(message) {
        const data = JSON.stringify(message);
        for (const player of this.players) this.sendRaw(player, data);
    }

    send(player, message) {
        this.sendRaw(player, JSON.stringify(message));
    }

    sendRaw(player, data) {
        const socket = player.socket;
        if (socket && socket.readyState === 1) socket.send(data);
    }
}

function round1(n) {
    return Math.round(n * 10) / 10;
}

module.exports = { GameRoom, CONFIG };
