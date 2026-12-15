// Things a page must stop when the player leaves it (game loops, keyboard
// listeners, timers). The router runs them before it shows the next page.
type Cleanup = () => void;
const cleanups = new Set<Cleanup>();

export function onPageLeave(cleanup: Cleanup): () => void {
  cleanups.add(cleanup);
  return () => { cleanups.delete(cleanup); };
}

export function runPageCleanups(): void {
  const pending = [...cleanups];
  cleanups.clear();
  for (const cleanup of pending) {
    try { cleanup(); } catch (error) { console.error('Page cleanup failed:', error); }
  }
}

// True when a key press is meant for a text field, not for the game
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}
