// Pushes the aggregate summary (haSummary.js) to a Home Assistant webhook.
// Off by default; while off nothing here touches the network.
// Every send is the full current summary, so a missed one costs nothing: no retries, no outbox.
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { getDb } from '../db';
import { on, EVENTS } from '../support/events';
import { buildHaSummary, checkHaAddress, checkWebhookId, HA_MAX_BYTES } from './haSummary';

const SECRET_KEY = 'ha_webhook_id'; // the webhook ID is the only secret, so it lives in the keystore
const DEBOUNCE_MS = 3000;
const TIMEOUT_MS = 5000;

export async function loadHaConfig() {
  const db = await getDb();
  return {
    enabled: !!(await db.settings.get('ha_enabled', false)),
    address: (await db.settings.get('ha_address', '')) || '',
    includeLast: !!(await db.settings.get('ha_include_last', false)),
    last: await db.settings.get('ha_last', null), // { ok, at, message }
    webhookId: (await SecureStore.getItemAsync(SECRET_KEY)) || '',
  };
}

/** Validates and stores the settings. Throws a user-facing Error when something's off. */
export async function saveHaConfig({ enabled, address, webhookId, includeLast }) {
  const db = await getDb();
  const addr = address.trim() ? checkHaAddress(address) : '';
  const id = webhookId.trim() ? checkWebhookId(webhookId) : '';
  if (enabled && (!addr || !id)) throw new Error('Add the address and webhook ID first.');
  await db.settings.set('ha_address', addr);
  await db.settings.set('ha_include_last', !!includeLast);
  await db.settings.set('ha_enabled', !!enabled);
  if (id) await SecureStore.setItemAsync(SECRET_KEY, id);
  else await SecureStore.deleteItemAsync(SECRET_KEY);
  return { address: addr, webhookId: id };
}

let queue = Promise.resolve();

/** Sends now (even when the switch is off, for "Send now" while setting up). Never throws. */
export function sendHaSummary() {
  queue = queue.then(sendOnce, sendOnce); // one at a time, newest summary last
  return queue;
}

async function sendOnce() {
  let result;
  try {
    const cfg = await loadHaConfig();
    if (!cfg.address || !cfg.webhookId) throw new Error('Add the address and webhook ID first.');
    const db = await getDb();
    const body = JSON.stringify(await buildHaSummary(db, { includeLastEntry: cfg.includeLast }));
    if (body.length > HA_MAX_BYTES) throw new Error('Summary is too large to send.');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${checkHaAddress(cfg.address)}/api/webhook/${encodeURIComponent(cfg.webhookId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new Error(ctrl.signal.aborted ? 'No answer in 5 seconds. Is the address right?' : 'Couldn’t reach Home Assistant.');
    } finally {
      clearTimeout(timer);
    }
    // HA answers 200 for a known webhook; it returns 200 even for an unknown ID, so check HA's log if nothing shows up.
    if (!res.ok) throw new Error(`Home Assistant answered ${res.status}.`);
    result = { ok: true, at: new Date().toISOString(), message: 'Sent' };
  } catch (e) {
    result = { ok: false, at: new Date().toISOString(), message: e?.message || 'Send failed.' };
  }
  try { await (await getDb()).settings.set('ha_last', result); } catch {}
  return result;
}

let timer = null;
async function sendIfEnabled() {
  try {
    const db = await getDb();
    if (await db.settings.get('ha_enabled', false)) await sendHaSummary();
  } catch {}
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(sendIfEnabled, DEBOUNCE_MS);
}

/** Starts the triggers: data changes and coming back to the app. Returns a stop function. */
export function startHomeAssistantSync() {
  const offs = [
    on(EVENTS.ENTRIES_CHANGED, schedule),
    on(EVENTS.LISTS_CHANGED, schedule),
    on(EVENTS.CATEGORIES_CHANGED, schedule),
  ];
  const sub = AppState.addEventListener('change', (s) => { if (s === 'active') schedule(); });
  schedule(); // app start counts as becoming active
  return () => {
    offs.forEach((off) => off());
    sub.remove();
    clearTimeout(timer);
  };
}
