// Aggregate summary pushed to Home Assistant (contract: schema 1).
// Totals only: no entry, note, receipt or income is sent line by line,
// except the optional last_entry the user switches on.
// Plain module (no React Native imports) so the node self-check can run it.
import { getMonthStartDay, monthBounds, monthKey } from '../db/month.js';

export const HA_SCHEMA = 1;
export const HA_MAX_BYTES = 16 * 1024;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const cap = (s, n = 60) => String(s ?? '').slice(0, n);

/** @param repo createRepo() result */
export async function buildHaSummary(repo, { includeLastEntry = false, now = new Date() } = {}) {
  const key = monthKey(now);
  const [from, to] = monthBounds(key);
  const prevKey = monthKey(new Date(from.getTime() - 1)); // last moment of the previous cycle
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);

  const [sum, prev, lists, today, fuel, currency, last] = await Promise.all([
    repo.summary({ month: key }),
    repo.summary({ month: prevKey }),
    repo.lists.all({ month: key }),
    repo.entries.inRange(dayStart, dayEnd),
    repo.fuel(now),
    repo.settings.get('currency'),
    includeLastEntry ? repo.entries.latest() : null,
  ]);

  const todayByList = new Map();
  for (const e of today) todayByList.set(e.spending_list_id, (todayByList.get(e.spending_list_id) || 0) + e.amount);
  const f = fuel.stats;

  const payload = {
    app: 'kharcha',
    schema: HA_SCHEMA,
    sent_at: now.toISOString(),
    currency: currency || null,
    month: {
      key,
      from: from.toISOString(),
      to: new Date(to.getTime() - 1).toISOString(), // inclusive end, as in the contract
      start_day: getMonthStartDay(),
    },
    totals: {
      month: r2(sum.grand_total),
      today: r2(today.reduce((s, e) => s + e.amount, 0)),
      last_month: r2(prev.grand_total),
      income_month: r2(sum.income_total),
      entries_month: lists.data.reduce((s, l) => s + (l.month_entries_count || 0), 0),
    },
    lists: lists.data.filter((l) => l.is_active).map((l) => ({
      id: l.id,
      name: cap(l.name),
      type: l.type,
      budget: l.monthly_budget ?? null,
      month: r2(l.month_total),
      today: r2(todayByList.get(l.id)),
    })),
    categories: sum.by_category.slice(0, 10).map((c) => ({ name: cap(c.category_name), month: r2(c.total) })),
    fuel: f.total_records ? {
      month_amount: r2(f.month_spent),
      month_liters: r2(f.month_liters),
      last_fill_at: f.last_fill_date,
      km_per_liter: f.avg_km_per_liter,
    } : null,
  };
  if (includeLastEntry && last) {
    payload.last_entry = {
      item: cap(last.item_name, 80),
      amount: r2(last.amount),
      list: last.spending_list?.name ? cap(last.spending_list.name) : null,
      at: last.purchased_at,
    };
  }
  return payload;
}

/**
 * Validates the Home Assistant address and returns its origin (no trailing slash).
 * Plain http:// is only accepted for home-network hosts; anything else must be https://.
 */
export function checkHaAddress(input) {
  const m = /^(https?):\/\/([^/?#\s:]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?\/?$/i.exec(String(input || '').trim());
  if (!m) throw new Error('Enter the address like http://192.168.1.10:8123');
  const [, scheme, host, port] = m;
  if (scheme.toLowerCase() === 'http' && !isLocalHost(host)) {
    throw new Error('Use https:// for addresses outside your home network.');
  }
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${port ? `:${port}` : ''}`;
}

export function isLocalHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || h.startsWith('fe80:')) return true;
  if (!h.includes('.')) return !h.includes(':'); // single-label LAN name, e.g. "homeassistant"
  if (/\.(local|lan|home|internal|home\.arpa)$/.test(h)) return true;
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127); // CGNAT range, used by Tailscale
}

export const checkWebhookId = (id) => {
  const v = String(id || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw new Error('The webhook ID can only have letters, numbers, - and _.');
  return v;
};

// ---------------------------------------------------------------------------
// kharcha://add?item=…&amount=…&list=…&category=…&date=YYYY-MM-DD&notes=…
// Every value is untrusted: unknown keys dropped, strings trimmed and capped.

const clean = (v, n) => {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
  return s || null;
};

export function parseAddLink(query, now = new Date()) {
  const q = {};
  for (const part of String(query || '').replace(/^\?/, '').split('&')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    try {
      q[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' '));
    } catch { /* bad escape: skip this pair */ }
  }
  const amount = q.amount != null && q.amount.trim() !== '' ? Number(q.amount) : NaN;
  let date = null;
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(q.date || '');
  if (d) {
    const day = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), now.getHours(), now.getMinutes());
    const real = day.getMonth() === Number(d[2]) - 1 && day.getDate() === Number(d[3]);
    if (real && day <= now && Number(d[1]) >= 2000) date = day.toISOString();
  }
  return {
    item: clean(q.item, 80),
    amount: Number.isFinite(amount) && amount >= 0 && amount < 1e10 ? Math.round(amount * 100) / 100 : null,
    list: clean(q.list, 60),
    category: clean(q.category, 60),
    date,
    notes: clean(q.notes, 255),
  };
}
