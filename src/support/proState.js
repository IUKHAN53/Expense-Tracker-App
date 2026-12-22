// Decides whether a remembered Pro subscription still counts. Plain module so the node self-check can run it.
// Offline, Play can answer "owns nothing" from an empty cache, so one empty answer isn't proof it ended.
// This only drives the UI: the scan server checks every token with Google itself.
export const PRO_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** @param saved { token, at } from the last time Play confirmed Pro, or null */
export const withinGrace = (saved, now = Date.now()) => !!saved?.token
  && now - saved.at < PRO_GRACE_MS && now >= saved.at - 24 * 60 * 60 * 1000; // allow small clock changes

/** Rejects when `promise` takes longer than `ms`, so a dead connection can't leave a spinner running. */
export function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
