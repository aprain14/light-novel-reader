// Keeps the screen on while you read. If you fall asleep, the phone can lock as usual after a while.
import { settings } from './store.js';

const IDLE = 10 * 60 * 1000;
let lock = null;
let asking = false;
let wanted = false;
let idleTimer;

/** Call this whenever the reader is touched or scrolled. */
export async function keepAwake() {
  if (!settings.awake || !navigator.wakeLock || document.hidden) return;
  wanted = true;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(letSleep, IDLE);
  // The phone drops the lock by itself when the app goes into the background.
  if (asking || (lock && !lock.released)) return;
  asking = true;
  try {
    lock = await navigator.wakeLock.request('screen');
    if (!wanted) letSleep();
  } catch {
    // Refused, for example in Low Power Mode. The next touch tries again.
  } finally {
    asking = false;
  }
}

export function letSleep() {
  wanted = false;
  clearTimeout(idleTimer);
  lock?.release().catch(() => {});
  lock = null;
}
