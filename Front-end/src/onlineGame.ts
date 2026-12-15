// Online 1v1 over WebSocket.
// The server runs the game. This page sends key presses, draws the state it
// receives (about 30 times per second) and interpolates between snapshots so
// the ball and paddles move smoothly at the screen's frame rate.

import { languageManager } from './translations';
import { escapeHtml } from './utils/escapeHtml';
import './styles/online-game.css';

type Side = 'left' | 'right';

interface PublicUser {
  id: number;
  username: string;
  alias?: string;
  avatar?: string;
}

interface Score {
  left: number;
  right: number;
}

interface Snapshot {
  t: number;              // server time (ms since the match started)
  ball: { x: number; y: number };
  left: number;           // paddle y positions
  right: number;
  score: Score;
}

interface FieldConfig {
  width: number;
  height: number;
  paddleWidth: number;
  paddleHeight: number;
  ballSize: number;
  maxScore: number;
}

// How far behind the newest snapshot we draw. A few snapshots of buffer
// hides network jitter.
const INTERPOLATION_DELAY_MS = 100;
// Matches the server's reconnect window.
const RECONNECT_WINDOW_MS = 10000;
const RECONNECT_RETRY_MS = 1000;

const UP_KEYS = new Set(['w', 'W', 'ArrowUp']);
const DOWN_KEYS = new Set(['s', 'S', 'ArrowDown']);

// wss:// on HTTPS, ws:// on HTTP, always the host the page was loaded from.
export function gameSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/game`;
}

function avatarUrl(avatar?: string): string {
  if (!avatar) return '/uploads/default.jpg';
  if (/^https?:\/\//.test(avatar) || avatar.startsWith('/')) return avatar;
  return `/uploads/${avatar}`;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export class OnlineGamePage {
  private container: HTMLElement;
  private onBack: () => void;
  private ws: WebSocket | null = null;
  private phase: 'connecting' | 'searching' | 'playing' | 'finished' | 'closed' = 'connecting';
  private destroyed = false;

  private side: Side = 'left';
  private me: PublicUser | null = null;
  private opponent: PublicUser | null = null;
  private field: FieldConfig = { width: 800, height: 400, paddleWidth: 12, paddleHeight: 80, ballSize: 8, maxScore: 5 };
  private score: Score = { left: 0, right: 0 };

  private snapshots: Snapshot[] = [];
  private clockOffset: number | null = null; // local time minus server time
  private countdownEndsAt = 0;
  private opponentAwayUntil = 0;
  private selfReconnectUntil = 0;
  private reconnectTimer: number | null = null;
  private watchdog: number | null = null;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private frame: number | null = null;
  private keysDown = new Set<string>();
  private sent = { up: false, down: false };

  constructor(container: HTMLElement, onBack: () => void) {
    this.container = container;
    this.onBack = onBack;
  }

  private get t() {
    return languageManager.getTranslations().online;
  }

  // ------------------------------------------------------------------ start

  start(): void {
    if (!sessionStorage.getItem('token')) {
      this.renderMessage(this.t.loginRequired);
      return;
    }
    this.renderWaiting(this.t.connecting);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    // If another page replaces this one (for example from the navigation bar),
    // leave the queue or the match cleanly.
    this.watchdog = window.setInterval(() => {
      if (!this.container.isConnected || !this.container.querySelector('.online-game')) this.destroy();
    }, 500);
    this.connect();
  }

  private connect(): void {
    if (this.destroyed) return;
    const token = sessionStorage.getItem('token');
    if (!token) {
      this.renderMessage(this.t.loginRequired);
      return;
    }
    const ws = new WebSocket(gameSocketUrl());
    this.ws = ws;
    ws.addEventListener('open', () => {
      // Send the token as a message so it never shows up in URLs or server logs.
      ws.send(JSON.stringify({ type: 'auth', token }));
    });
    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      try {
        this.handleMessage(JSON.parse(event.data));
      } catch (error) {
        console.error('[online] bad message from server', error);
      }
    });
    ws.addEventListener('close', (event) => {
      if (this.ws === ws) this.handleClose(event);
    });
  }

  private send(message: object): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  // ---------------------------------------------------------------- messages

  private handleMessage(msg: any): void {
    switch (msg.type) {
      case 'ready':
        if (this.phase === 'connecting' || this.phase === 'searching') {
          this.send({ type: 'queue' });
        } else if (this.phase === 'playing' && !msg.inMatch && !msg.hasResult) {
          // Back after a dropped connection, but the match is gone.
          this.phase = 'closed';
          this.renderMessage(this.t.connectionError);
        }
        // Otherwise the server resends the match (or its result) by itself.
        break;

      case 'queued':
        this.phase = 'searching';
        this.renderWaiting(this.t.searching, this.t.searchingHint, true);
        break;

      case 'match_found':
        this.onMatchFound(msg);
        break;

      case 'countdown':
        this.countdownEndsAt = performance.now() + msg.ms;
        break;

      case 'state':
        this.onState(msg);
        break;

      case 'point':
        this.setScore(msg.score);
        break;

      case 'opponent_disconnected':
        this.opponentAwayUntil = performance.now() + msg.reconnectMs;
        break;

      case 'opponent_reconnected':
        this.opponentAwayUntil = 0;
        this.setBanner(null);
        break;

      case 'game_over':
        this.onGameOver(msg);
        break;

      case 'error':
        if (msg.code === 'unauthorized') {
          this.phase = 'closed';
          this.renderMessage(this.t.loginRequired);
        } else if (msg.code === 'replaced') {
          this.phase = 'closed';
          this.renderMessage(this.t.replaced);
        } else {
          console.warn('[online] server error:', msg);
        }
        break;
    }
  }

  private onMatchFound(msg: any): void {
    const resumed = this.phase === 'playing';
    this.phase = 'playing';
    this.side = msg.side;
    this.me = msg.you;
    this.opponent = msg.opponent;
    this.field = msg.config;
    this.selfReconnectUntil = 0;
    this.snapshots = [];
    this.clockOffset = null;
    if (!resumed || !this.canvas || !this.canvas.isConnected) {
      this.renderMatch();
    }
    this.setScore(msg.score);
    this.setBanner(null);
  }

  private onState(msg: any): void {
    const now = performance.now();
    const sample = now - msg.t;
    // Messages are only ever late, never early: follow the smallest delay
    // quickly and let the estimate drift up slowly.
    this.clockOffset = this.clockOffset === null
      ? sample
      : Math.min(sample, this.clockOffset + (sample - this.clockOffset) * 0.02);
    this.snapshots.push({ t: msg.t, ball: msg.ball, left: msg.left, right: msg.right, score: msg.score });
    if (this.snapshots.length > 60) this.snapshots.splice(0, this.snapshots.length - 60);
    if (msg.score.left !== this.score.left || msg.score.right !== this.score.right) {
      this.setScore(msg.score);
    }
  }

  private onGameOver(msg: any): void {
    this.phase = 'finished';
    this.setScore(msg.score);
    this.releaseKeys();
    this.renderResult(msg);
    this.ws?.close(1000);
    this.ws = null;
  }

  private handleClose(event: CloseEvent): void {
    this.ws = null;
    if (this.destroyed || this.phase === 'finished' || this.phase === 'closed') return;
    if (event.code === 4401 || event.code === 4000) return; // already explained by an error message

    if (this.phase === 'playing') {
      // Try to get back into the match before the server gives it away.
      const now = performance.now();
      if (!this.selfReconnectUntil) this.selfReconnectUntil = now + RECONNECT_WINDOW_MS;
      if (now < this.selfReconnectUntil) {
        this.setBanner(this.t.reconnecting);
        this.reconnectTimer = window.setTimeout(() => this.connect(), RECONNECT_RETRY_MS);
        return;
      }
    }
    this.phase = 'closed';
    this.renderMessage(this.t.connectionError);
  }

  // ------------------------------------------------------------------- input

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!UP_KEYS.has(event.key) && !DOWN_KEYS.has(event.key)) return;
    if (this.phase !== 'playing') return;
    event.preventDefault(); // stop the arrow keys from scrolling the page
    this.keysDown.add(event.key);
    this.syncInput();
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    if (!this.keysDown.delete(event.key)) return;
    this.syncInput();
  };

  private onBlur = (): void => {
    this.releaseKeys();
  };

  private releaseKeys(): void {
    this.keysDown.clear();
    this.syncInput();
  }

  // Only tell the server when the pressed state actually changes.
  private syncInput(): void {
    const up = [...this.keysDown].some(k => UP_KEYS.has(k));
    const down = [...this.keysDown].some(k => DOWN_KEYS.has(k));
    if (up !== this.sent.up) {
      this.sent.up = up;
      this.send({ type: 'input', key: 'up', pressed: up });
    }
    if (down !== this.sent.down) {
      this.sent.down = down;
      this.send({ type: 'input', key: 'down', pressed: down });
    }
  }

  // ---------------------------------------------------------------- screens

  private shell(body: string, status = ''): void {
    this.stopDrawing();
    this.container.innerHTML = `
      <div class="game-page online-game">
        <div class="game-header">
          <div class="game-controls">
            <button id="online-back-btn" class="game-btn secondary">
              <i class="fas fa-arrow-left"></i>
              ${escapeHtml(this.t.backToGames)}
            </button>
            <div class="game-info">
              <h2 class="game-title">${escapeHtml(this.t.title)}</h2>
              <div class="game-status" id="online-status">${escapeHtml(status)}</div>
            </div>
            <div class="online-header-spacer"></div>
          </div>
        </div>
        <div class="online-body">${body}</div>
      </div>
    `;
    this.container.querySelector('#online-back-btn')?.addEventListener('click', () => this.leave());
  }

  private renderWaiting(title: string, hint = '', showCancel = false): void {
    this.shell(`
      <div class="online-card online-waiting">
        <div class="online-spinner" aria-hidden="true"></div>
        <h3>${escapeHtml(title)}</h3>
        ${hint ? `<p>${escapeHtml(hint)}</p>` : ''}
        ${showCancel ? `<button id="online-cancel-btn" class="game-btn primary">${escapeHtml(this.t.cancel)}</button>` : ''}
      </div>
    `);
    this.container.querySelector('#online-cancel-btn')?.addEventListener('click', () => {
      this.send({ type: 'cancel' });
      this.leave();
    });
  }

  private renderMessage(text: string): void {
    this.shell(`
      <div class="online-card">
        <h3>${escapeHtml(text)}</h3>
        <button id="online-msg-back" class="game-btn primary">${escapeHtml(this.t.backToGames)}</button>
      </div>
    `);
    this.container.querySelector('#online-msg-back')?.addEventListener('click', () => this.leave());
  }

  private playerCard(user: PublicUser | null, side: Side): string {
    const isMe = side === this.side;
    const name = user ? (user.alias || user.username) : '';
    return `
      <div class="online-player ${side} ${isMe ? 'is-me' : ''}">
        <img class="online-avatar" src="${escapeHtml(avatarUrl(user?.avatar))}" alt="" onerror="this.src='/uploads/default.jpg'">
        <div class="online-player-text">
          <div class="online-player-name">${escapeHtml(name)}${isMe ? ` <span class="online-you">(${escapeHtml(this.t.you)})</span>` : ''}</div>
          <div class="online-player-score" id="online-score-${side}">0</div>
        </div>
      </div>
    `;
  }

  private renderMatch(): void {
    const leftUser = this.side === 'left' ? this.me : this.opponent;
    const rightUser = this.side === 'right' ? this.me : this.opponent;
    const sideLabel = this.side === 'left' ? this.t.left : this.t.right;
    this.shell(`
      <div class="online-match">
        <div class="online-players">
          ${this.playerCard(leftUser, 'left')}
          <div class="online-vs">VS</div>
          ${this.playerCard(rightUser, 'right')}
        </div>
        <div class="online-canvas-wrap">
          <canvas id="online-canvas" width="${this.field.width}" height="${this.field.height}"></canvas>
          <div class="online-banner" id="online-banner" hidden></div>
        </div>
        <p class="online-hint">${escapeHtml(this.t.yourSide.replace('{side}', sideLabel))} · ${escapeHtml(this.t.controls)}</p>
      </div>
    `, `${this.me?.username ?? ''} vs ${this.opponent?.username ?? ''}`);
    this.canvas = this.container.querySelector('#online-canvas');
    this.ctx = this.canvas?.getContext('2d') ?? null;
    this.startDrawing();
  }

  private renderResult(msg: any): void {
    const won = this.me !== null && msg.winnerId === this.me.id;
    const forfeitText = msg.reason === 'forfeit' ? (won ? this.t.wonByForfeit : this.t.lostByForfeit) : '';
    const myScore = msg.score[this.side];
    const theirScore = msg.score[this.side === 'left' ? 'right' : 'left'];
    this.shell(`
      <div class="online-card online-result ${won ? 'won' : 'lost'}">
        <div class="online-result-players">
          <img class="online-avatar" src="${escapeHtml(avatarUrl(this.me?.avatar))}" alt="" onerror="this.src='/uploads/default.jpg'">
          <span class="online-vs">VS</span>
          <img class="online-avatar" src="${escapeHtml(avatarUrl(this.opponent?.avatar))}" alt="" onerror="this.src='/uploads/default.jpg'">
        </div>
        <h3 class="online-result-title">${escapeHtml(won ? this.t.victory : this.t.defeat)}</h3>
        <p class="online-result-label">${escapeHtml(this.t.finalScore)}</p>
        <div class="online-result-score">
          <span>${escapeHtml(this.me?.username ?? '')}</span>
          <strong>${myScore} - ${theirScore}</strong>
          <span>${escapeHtml(this.opponent?.username ?? '')}</span>
        </div>
        ${forfeitText ? `<p>${escapeHtml(forfeitText)}</p>` : ''}
        ${msg.saved === false ? `<p class="online-warning">${escapeHtml(this.t.notSaved)}</p>` : ''}
        <div class="online-actions">
          <button id="online-again-btn" class="game-btn primary">${escapeHtml(this.t.playAgain)}</button>
          <button id="online-done-btn" class="game-btn secondary">${escapeHtml(this.t.backToGames)}</button>
        </div>
      </div>
    `);
    this.container.querySelector('#online-again-btn')?.addEventListener('click', () => this.playAgain());
    this.container.querySelector('#online-done-btn')?.addEventListener('click', () => this.leave());
    window.dispatchEvent(new Event('reloadDashboardStats'));
  }

  private playAgain(): void {
    this.phase = 'connecting';
    this.me = null;
    this.opponent = null;
    this.score = { left: 0, right: 0 };
    this.snapshots = [];
    this.renderWaiting(this.t.connecting);
    this.connect();
  }

  private setScore(score: Score): void {
    this.score = { left: score.left, right: score.right };
    const left = this.container.querySelector('#online-score-left');
    const right = this.container.querySelector('#online-score-right');
    if (left) left.textContent = String(score.left);
    if (right) right.textContent = String(score.right);
  }

  private setBanner(text: string | null): void {
    const banner = this.container.querySelector('#online-banner') as HTMLElement | null;
    if (!banner) return;
    if (text) {
      banner.textContent = text;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  // ---------------------------------------------------------------- drawing

  private startDrawing(): void {
    this.stopDrawing();
    const loop = () => {
      // The page was replaced (for example by the navigation bar): clean up.
      if (!this.canvas || !this.canvas.isConnected) {
        this.destroy();
        return;
      }
      this.draw();
      this.frame = requestAnimationFrame(loop);
    };
    this.frame = requestAnimationFrame(loop);
  }

  private stopDrawing(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  // Position to draw now, interpolated between the two snapshots around it.
  private currentView(): Snapshot | null {
    const snaps = this.snapshots;
    if (snaps.length === 0 || this.clockOffset === null) return null;
    const renderTime = performance.now() - this.clockOffset - INTERPOLATION_DELAY_MS;

    // Drop snapshots we no longer need (keep one before renderTime).
    while (snaps.length > 2 && snaps[1].t <= renderTime) snaps.shift();

    const [a, b] = snaps;
    if (!b || renderTime <= a.t) return a;
    if (renderTime >= b.t) return b;
    // A point was scored between them: the ball jumped to the middle, don't slide it.
    if (a.score.left !== b.score.left || a.score.right !== b.score.right) return b;
    const k = (renderTime - a.t) / (b.t - a.t);
    return {
      t: renderTime,
      ball: { x: lerp(a.ball.x, b.ball.x, k), y: lerp(a.ball.y, b.ball.y, k) },
      left: lerp(a.left, b.left, k),
      right: lerp(a.right, b.right, k),
      score: b.score
    };
  }

  // Draw at the canvas's on-screen size times the screen's pixel density so the field stays sharp.
  // Everything below still draws in field units (field.width x field.height); only the pixel grid changes.
  private fitCanvasToScreen(ctx: CanvasRenderingContext2D, f: { width: number; height: number }): void {
    const canvas = ctx.canvas;
    const dpr = window.devicePixelRatio || 1;
    const shownWidth = canvas.clientWidth || f.width;
    const scale = Math.min(2, Math.max(1, (shownWidth / f.width) * dpr));
    const width = Math.round(f.width * scale);
    const height = Math.round(f.height * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const f = this.field;
    this.fitCanvasToScreen(ctx, f);
    const view = this.currentView();

    // Background and center line (same look as the local game)
    ctx.fillStyle = '#080820';
    ctx.fillRect(0, 0, f.width, f.height);
    ctx.strokeStyle = '#00fff7';
    ctx.lineWidth = 3;
    ctx.setLineDash([15, 10]);
    ctx.beginPath();
    ctx.moveTo(f.width / 2, 0);
    ctx.lineTo(f.width / 2, f.height);
    ctx.stroke();
    ctx.setLineDash([]);

    const leftY = view ? view.left : f.height / 2 - f.paddleHeight / 2;
    const rightY = view ? view.right : f.height / 2 - f.paddleHeight / 2;
    this.drawPaddle(f.paddleWidth, leftY, this.side === 'left');
    this.drawPaddle(f.width - f.paddleWidth * 2, rightY, this.side === 'right');
    if (view) this.drawBall(view.ball.x, view.ball.y);

    const now = performance.now();
    if (now < this.countdownEndsAt) {
      const seconds = Math.ceil((this.countdownEndsAt - now) / 1000);
      ctx.save();
      ctx.fillStyle = 'rgba(8, 8, 32, 0.55)';
      ctx.fillRect(0, 0, f.width, f.height);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.shadowColor = '#ff00ea';
      ctx.shadowBlur = 25;
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 96px Orbitron, monospace';
      ctx.fillText(String(seconds), f.width / 2, f.height / 2 - 10);
      ctx.font = '20px Orbitron, monospace';
      ctx.shadowBlur = 10;
      ctx.fillText(this.t.getReady, f.width / 2, f.height / 2 + 60);
      ctx.restore();
    }

    if (this.opponentAwayUntil > now) {
      const seconds = Math.ceil((this.opponentAwayUntil - now) / 1000);
      this.setBanner(this.t.opponentDisconnected.replace('{seconds}', String(seconds)));
    }
  }

  private drawPaddle(x: number, y: number, isMine: boolean): void {
    const ctx = this.ctx!;
    const { paddleWidth: w, paddleHeight: h } = this.field;
    ctx.save();
    ctx.shadowColor = isMine ? '#00fff7' : '#ff00ea';
    ctx.shadowBlur = isMine ? 35 : 25;
    const gradient = ctx.createLinearGradient(x, y, x + w, y + h);
    gradient.addColorStop(0, '#00fff7');
    gradient.addColorStop(0.5, '#fff');
    gradient.addColorStop(1, '#ff00ea');
    ctx.fillStyle = gradient;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 0.3;
    ctx.fillStyle = '#222';
    ctx.fillRect(x + 2, y + 2, w - 4, h - 4);
    ctx.restore();
  }

  private drawBall(x: number, y: number): void {
    const ctx = this.ctx!;
    const r = this.field.ballSize;
    ctx.save();
    ctx.shadowColor = '#ff00ea';
    ctx.shadowBlur = 25 + 10 * Math.abs(Math.sin(Date.now() * 0.005));
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, '#fff');
    gradient.addColorStop(0.4, '#ff00ea');
    gradient.addColorStop(1, '#00fff7');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // ---------------------------------------------------------------- leaving

  private leave(): void {
    if (this.phase === 'playing' && !window.confirm(this.t.leaveConfirm)) return;
    this.destroy();
    this.onBack();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.phase === 'searching') this.send({ type: 'cancel' });
    this.phase = 'closed';
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.watchdog !== null) clearInterval(this.watchdog);
    this.stopDrawing();
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    if (this.ws) {
      this.ws.close(1000);
      this.ws = null;
    }
  }
}

export function createOnlineGamePage(container: HTMLElement, onBack: () => void): OnlineGamePage {
  const page = new OnlineGamePage(container, onBack);
  page.start();
  return page;
}
