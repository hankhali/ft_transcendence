// The glowing ball in the page background: drifts slowly and bounces off the
// screen edges like a pong ball, with a soft trail behind it.
// It lives in .background-animation-container (behind all page content, no
// pointer events) and only changes `transform` and `opacity`, so it never
// triggers layout. It stops while the tab is hidden, and stays still in a
// corner for people who ask for reduced motion.

const SPEED = 50; // px per second
const TRAIL_LENGTH = 6;
const TRAIL_SPACING_MS = 70; // time between two trail dots
const CORNER_MARGIN = 24;

export function startBackgroundBall(): void {
  const ball = document.querySelector<HTMLElement>('.background-animation-container .ball');
  const container = ball?.parentElement;
  if (!ball || !container || ball.dataset.floating === 'true') return;
  ball.dataset.floating = 'true';

  const size = ball.offsetWidth || 30;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Trail: a few fading copies that follow the ball's recent positions
  const trail: HTMLElement[] = [];
  for (let i = 0; i < TRAIL_LENGTH; i++) {
    const dot = document.createElement('div');
    dot.className = 'ball-trail-dot';
    dot.setAttribute('aria-hidden', 'true');
    container.insertBefore(dot, ball);
    trail.push(dot);
  }
  const history: Array<{ x: number; y: number }> = [];
  let sinceLastSample = 0;

  // Start somewhere in the upper half, heading diagonally in a random direction
  // The top edge is the bottom of the fixed navigation bar, so the ball never hides under it
  const bounds = () => {
    const minY = document.querySelector<HTMLElement>('.navbar')?.offsetHeight ?? 0;
    return { minY, maxX: Math.max(0, window.innerWidth - size), maxY: Math.max(minY, window.innerHeight - size) };
  };
  let { minY, maxX, maxY } = bounds();
  let x = maxX * (0.2 + Math.random() * 0.6);
  let y = minY + (maxY - minY) * (0.15 + Math.random() * 0.35);
  const angle = (Math.PI / 4) * (0.8 + Math.random() * 0.4); // about 45 degrees
  let vx = Math.cos(angle) * SPEED * (Math.random() < 0.5 ? -1 : 1);
  let vy = Math.sin(angle) * SPEED * (Math.random() < 0.5 ? -1 : 1);

  let frame: number | null = null;
  let lastTime: number | null = null;

  const place = (el: HTMLElement, px: number, py: number) => {
    el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
  };

  const drawTrail = () => {
    trail.forEach((dot, i) => {
      const point = history[history.length - 1 - i];
      if (!point) {
        dot.style.opacity = '0';
        return;
      }
      const fade = 1 - (i + 1) / (TRAIL_LENGTH + 1);
      dot.style.opacity = (0.45 * fade).toFixed(2);
      dot.style.transform =
        `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0) scale(${(0.35 + 0.55 * fade).toFixed(2)})`;
    });
  };

  const step = (time: number) => {
    frame = requestAnimationFrame(step);
    // A frame that comes late (slow device) moves the ball at most 50 ms worth
    const dt = lastTime === null ? 0 : Math.min(time - lastTime, 50);
    lastTime = time;

    x += (vx * dt) / 1000;
    y += (vy * dt) / 1000;
    if (x <= 0) { x = 0; vx = Math.abs(vx); }
    if (x >= maxX) { x = maxX; vx = -Math.abs(vx); }
    if (y <= minY) { y = minY; vy = Math.abs(vy); }
    if (y >= maxY) { y = maxY; vy = -Math.abs(vy); }
    place(ball, x, y);

    sinceLastSample += dt;
    if (sinceLastSample >= TRAIL_SPACING_MS) {
      sinceLastSample = 0;
      history.push({ x, y });
      if (history.length > TRAIL_LENGTH + 1) history.shift();
    }
    drawTrail();
  };

  const run = () => {
    if (frame !== null || document.hidden || reducedMotion.matches) return;
    lastTime = null;
    frame = requestAnimationFrame(step);
  };

  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };

  // Reduced motion: still, in the bottom-right corner, no trail
  const restInCorner = () => {
    x = Math.max(0, maxX - CORNER_MARGIN);
    y = Math.max(0, maxY - CORNER_MARGIN);
    place(ball, x, y);
    history.length = 0;
    trail.forEach((dot) => { dot.style.opacity = '0'; });
  };

  const applyMotionPreference = () => {
    if (reducedMotion.matches) {
      stop();
      restInCorner();
    } else {
      run();
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else run();
  });

  window.addEventListener('resize', () => {
    ({ minY, maxX, maxY } = bounds());
    x = Math.min(x, maxX);
    y = Math.min(Math.max(y, minY), maxY);
    if (reducedMotion.matches) restInCorner();
    else place(ball, x, y);
  });

  reducedMotion.addEventListener('change', applyMotionPreference);

  place(ball, x, y);
  applyMotionPreference();
}
