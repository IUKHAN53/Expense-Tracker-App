// Local replacement for the REST API. Every method resolves to the same JSON
// body the old endpoint returned, so a screen swaps
//   (await api.get('/entries', { params })).data   →   await db.entries.list(params)
// Table/column names are only ever taken from the whitelists below; values
// always go through bound parameters.

import { dayKey, monthKey, monthRange, toIso } from './month.js';
import { splitByWeights } from './split.js';
import { buildFuel } from './fuel.js';
import { SNAPSHOT_SCHEMA, validateSnapshot } from './snapshot.js';

const r2 = (n) => Math.round(n * 100) / 100;
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const LIST_COLS = ['name', 'type', 'color', 'icon', 'monthly_budget', 'sort_order', 'is_active'];
const CAT_COLS = ['name', 'icon', 'color'];
const INCOME_COLS = ['amount', 'source', 'spending_list_id', 'received_at', 'notes'];
const ENTRY_COLS = [
  'spending_list_id', 'category_id', 'item_name', 'amount', 'original_amount', 'original_currency',
  'fx_rate', 'quantity', 'unit', 'purchased_at', 'source', 'notes', 'fuel_liters', 'fuel_rate',
  'odometer', 'fuel_type', 'is_full_tank',
];

/** Keep whitelisted keys only; booleans → 0/1 (SQLite has no bool). */
function pick(data, cols) {
  const out = {};
  for (const c of cols) {
    if (data?.[c] === undefined) continue;
    out[c] = typeof data[c] === 'boolean' ? Number(data[c]) : data[c];
  }
  return out;
}

function checkEntry(row, partial) {
  if (!partial || 'item_name' in row) {
    const name = String(row.item_name ?? '').trim();
    if (!name) throw new Error('Item name is required.');
    row.item_name = name.slice(0, 255);
  }
  if (!partial || 'amount' in row) {
    const a = Number(row.amount);
    if (!Number.isFinite(a) || a < 0) throw new Error('Amount must be zero or more.');
    row.amount = r2(a);
  }
  if (!partial || 'purchased_at' in row) row.purchased_at = toIso(row.purchased_at);
}

function checkName(row, partial) {
  if (!partial || 'name' in row) {
    const name = String(row.name ?? '').trim();
    if (!name) throw new Error('Name is required.');
    row.name = name.slice(0, 100);
  }
}

const ENTRY_SELECT = `
  SELECT e.*, l.name AS l_name, l.type AS l_type, l.color AS l_color,
         c.name AS c_name, c.color AS c_color
  FROM entries e
  JOIN spending_lists l ON l.id = e.spending_list_id
  LEFT JOIN categories c ON c.id = e.category_id`;

function presentEntry(e) {
  return {
    id: e.id,
    spending_list_id: e.spending_list_id,
    spending_list: { id: e.spending_list_id, name: e.l_name, type: e.l_type, color: e.l_color },
    category_id: e.category_id,
    category: e.category_id ? { id: e.category_id, name: e.c_name, color: e.c_color } : null,
    item_name: e.item_name,
    amount: e.amount,
    original_amount: e.original_amount,
    original_currency: e.original_currency,
    fx_rate: e.fx_rate,
    quantity: e.quantity,
    unit: e.unit,
    purchased_at: e.purchased_at,
    source: e.source,
    notes: e.notes,
    fuel_liters: e.fuel_liters,
    fuel_rate: e.fuel_rate,
    odometer: e.odometer,
    fuel_type: e.fuel_type,
    is_full_tank: e.is_full_tank == null ? null : !!e.is_full_tank,
    split_group_id: e.split_group_id,
  };
}

function presentList(l) {
  const total = r2(l.month_total ?? 0);
  return {
    id: l.id,
    name: l.name,
    type: l.type,
    color: l.color,
    icon: l.icon,
    monthly_budget: l.monthly_budget,
    sort_order: l.sort_order,
    is_active: !!l.is_active,
    month_total: total,
    month_entries_count: l.month_entries_count ?? 0,
    budget_remaining: l.monthly_budget != null ? r2(l.monthly_budget - total) : null,
  };
}

/**
 * @param db  an expo-sqlite SQLiteDatabase (or anything with the same async API)
 * @param opts.uuid  () => string, used to link split entries
 */
export function createRepo(db, { uuid }) {
  async function insert(table, row) {
    const cols = Object.keys(row);
    const res = await db.runAsync(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      cols.map((c) => row[c] ?? null),
    );
    return res.lastInsertRowId;
  }

  async function patch(table, id, row) {
    const cols = Object.keys(row);
    if (!cols.length) return;
    await db.runAsync(
      `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ${NOW_SQL} WHERE id = ?`,
      [...cols.map((c) => row[c] ?? null), id],
    );
  }

  async function mustExist(table, id, label) {
    const row = await db.getFirstAsync(`SELECT id FROM ${table} WHERE id = ?`, [id]);
    if (!row) throw new Error(`${label} not found.`);
  }

  const getEntry = async (id) => {
    const row = await db.getFirstAsync(`${ENTRY_SELECT} WHERE e.id = ?`, [id]);
    if (!row) throw new Error('Entry not found.');
    return presentEntry(row);
  };

  const getList = async (id, month) => {
    const [from, to] = monthRange(month);
    const row = await db.getFirstAsync(
      `SELECT l.*,
         (SELECT SUM(amount) FROM entries WHERE spending_list_id = l.id AND purchased_at >= ? AND purchased_at < ?) AS month_total,
         (SELECT COUNT(*) FROM entries WHERE spending_list_id = l.id AND purchased_at >= ? AND purchased_at < ?) AS month_entries_count
       FROM spending_lists l WHERE l.id = ?`,
      [from, to, from, to, id],
    );
    if (!row) throw new Error('List not found.');
    return presentList(row);
  };

  const lists = {
    async all({ month } = {}) {
      const [from, to] = monthRange(month);
      const rows = await db.getAllAsync(
        `SELECT l.*, SUM(e.amount) AS month_total, COUNT(e.id) AS month_entries_count
         FROM spending_lists l
         LEFT JOIN entries e ON e.spending_list_id = l.id AND e.purchased_at >= ? AND e.purchased_at < ?
         GROUP BY l.id ORDER BY l.sort_order, l.id`,
        [from, to],
      );
      return { data: rows.map(presentList), month: month || monthKey() };
    },
    async create(data) {
      const row = pick(data, LIST_COLS);
      checkName(row, false);
      const id = await insert('spending_lists', row);
      return { data: await getList(id) };
    },
    async update(id, data) {
      await mustExist('spending_lists', id, 'List');
      const row = pick(data, LIST_COLS);
      checkName(row, true);
      await patch('spending_lists', id, row);
      return { data: await getList(id) };
    },
    async remove(id) {
      await db.runAsync('DELETE FROM spending_lists WHERE id = ?', [id]); // entries cascade
      return { message: 'List deleted.' };
    },
  };

  const categories = {
    async all() {
      const data = await db.getAllAsync(
        'SELECT id, name, icon, color FROM categories ORDER BY name COLLATE NOCASE',
      );
      return { data };
    },
    async create(data) {
      const row = pick(data, CAT_COLS);
      checkName(row, false);
      const id = await insert('categories', row);
      return { data: await db.getFirstAsync('SELECT id, name, icon, color FROM categories WHERE id = ?', [id]) };
    },
    async update(id, data) {
      await mustExist('categories', id, 'Category');
      const row = pick(data, CAT_COLS);
      checkName(row, true);
      await patch('categories', id, row);
      return { data: await db.getFirstAsync('SELECT id, name, icon, color FROM categories WHERE id = ?', [id]) };
    },
    async remove(id) {
      await db.runAsync('DELETE FROM categories WHERE id = ?', [id]); // entries keep, category → null
      return { message: 'Category deleted.' };
    },
  };

  const entries = {
    async list(f = {}) {
      const where = [];
      const args = [];
      if (f.spending_list_id) { where.push('e.spending_list_id = ?'); args.push(f.spending_list_id); }
      if (f.category_id) { where.push('e.category_id = ?'); args.push(f.category_id); }
      if (f.source) { where.push('e.source = ?'); args.push(f.source); }
      if (f.search) {
        where.push("e.item_name LIKE ? ESCAPE '\\'");
        args.push(`%${String(f.search).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      }
      if (f.month) {
        const [from, to] = monthRange(f.month);
        where.push('e.purchased_at >= ? AND e.purchased_at < ?');
        args.push(from, to);
      } else {
        if (f.from) { where.push('e.purchased_at >= ?'); args.push(toIso(f.from)); }
        if (f.to) { where.push('e.purchased_at <= ?'); args.push(toIso(f.to)); }
      }
      const limit = Math.min(Math.max(parseInt(f.limit, 10) || 500, 1), 1000);
      const rows = await db.getAllAsync(
        `${ENTRY_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY e.purchased_at DESC, e.id DESC LIMIT ${limit}`,
        args,
      );
      const data = rows.map(presentEntry);
      return { data, total: r2(data.reduce((s, e) => s + e.amount, 0)) };
    },

    /** Every entry with from <= purchased_at < to, newest first (no row cap: reports need all of them). */
    async inRange(from, to) {
      const rows = await db.getAllAsync(
        `${ENTRY_SELECT} WHERE e.purchased_at >= ? AND e.purchased_at < ? ORDER BY e.purchased_at DESC, e.id DESC`,
        [toIso(from), toIso(to)],
      );
      return rows.map(presentEntry);
    },

    /** The most recently added entry, or null. */
    async latest() {
      const row = await db.getFirstAsync(`${ENTRY_SELECT} ORDER BY e.id DESC LIMIT 1`);
      return row ? presentEntry(row) : null;
    },

    async get(id) {
      return { data: await getEntry(id) };
    },

    /** Single list id, or `spending_list_ids` to split the amount equally. */
    async create(input) {
      const listIds = (input.spending_list_ids ?? [input.spending_list_id]).map(Number);
      if (!listIds.length || listIds.length > 10 || listIds.some((v) => !Number.isInteger(v))
        || new Set(listIds).size !== listIds.length) {
        throw new Error('Pick between 1 and 10 different lists.');
      }
      const row = pick(input, ENTRY_COLS);
      delete row.spending_list_id;
      checkEntry(row, false);
      row.quantity = row.quantity ?? 1;
      row.source = row.source ?? 'manual';

      if (listIds.length === 1) {
        const id = await insert('entries', { ...row, spending_list_id: listIds[0] });
        return { data: await getEntry(id) };
      }

      // Uneven split: split_amounts lines up with spending_list_ids and must add up to the bill.
      // Without it the bill is split evenly; either way the parts sum to the paisa.
      let parts;
      if (input.split_amounts != null) {
        parts = input.split_amounts.map(Number);
        const cents = parts.map((v) => Math.round(v * 100));
        if (parts.length !== listIds.length || parts.some((v) => !Number.isFinite(v) || v < 0)) {
          throw new Error('Give every list in the split an amount.');
        }
        if (cents.reduce((s, c) => s + c, 0) !== Math.round(row.amount * 100)) {
          throw new Error('The split doesn’t add up to the bill.');
        }
        parts = cents.map((c) => c / 100);
      } else {
        parts = splitByWeights(row.amount, listIds.map(() => 1));
        if (!parts) throw new Error('Enter an amount to split.');
      }
      const groupId = uuid();
      const ids = [];
      await db.withTransactionAsync(async () => {
        for (let i = 0; i < listIds.length; i += 1) {
          ids.push(await insert('entries', {
            ...row, spending_list_id: listIds[i], amount: parts[i], split_group_id: groupId,
          }));
        }
      });
      return {
        data: await Promise.all(ids.map(getEntry)),
        split_group_id: groupId,
        split_amounts: parts,
      };
    },

    /** Several single-list entries (e.g. a scanned receipt), all or nothing. */
    async createMany(inputs) {
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 200) throw new Error('Nothing to save.');
      const rows = inputs.map((input) => {
        const row = pick(input, ENTRY_COLS);
        if (!Number.isInteger(Number(row.spending_list_id))) throw new Error('Every item needs a list.');
        checkEntry(row, false);
        row.quantity = row.quantity ?? 1;
        row.source = row.source ?? 'manual';
        return row;
      });
      const ids = [];
      await db.withTransactionAsync(async () => {
        for (const row of rows) ids.push(await insert('entries', row));
      });
      return { count: ids.length };
    },

    async update(id, input) {
      await mustExist('entries', id, 'Entry');
      const row = pick(input, ENTRY_COLS);
      checkEntry(row, true);
      await patch('entries', id, row);
      return { data: await getEntry(id) };
    },

    /** Deletes one entry and returns its raw row, so the UI can offer Undo. */
    async remove(id) {
      const row = await db.getFirstAsync('SELECT * FROM entries WHERE id = ?', [id]);
      await db.runAsync('DELETE FROM entries WHERE id = ?', [id]);
      return { message: 'Entry deleted.', row };
    },

    /** Put back a row returned by remove() exactly as it was (same id, split link). */
    async restore(row) {
      if (!row?.id) throw new Error('Nothing to restore.');
      await mustExist('spending_lists', row.spending_list_id, 'List');
      await insert('entries', row);
      return { data: await getEntry(row.id) };
    },

    /** Recent distinct items (not refills) for quick re-entry, newest first. */
    async recentItems(limit = 8) {
      const rows = await db.getAllAsync(
        `${ENTRY_SELECT} WHERE e.fuel_liters IS NULL ORDER BY e.purchased_at DESC, e.id DESC LIMIT 200`,
      );
      const seen = new Set();
      const out = [];
      for (const e of rows.map(presentEntry)) {
        const k = e.item_name.trim().toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(e);
        if (out.length >= limit) break;
      }
      return out;
    },
  };

  /** Income validation: positive amount, a source, optional list, a real date. */
  function checkIncome(row, partial) {
    if (!partial || 'amount' in row) {
      const a = Number(row.amount);
      if (!Number.isFinite(a) || a <= 0) throw new Error('Enter an amount.');
      row.amount = r2(a);
    }
    if (!partial || 'source' in row) {
      const s = String(row.source ?? '').trim();
      if (!s) throw new Error('Pick where the money came from.');
      row.source = s.slice(0, 100);
    }
    if ('spending_list_id' in row && row.spending_list_id != null) row.spending_list_id = Number(row.spending_list_id);
    if (!partial || 'received_at' in row) row.received_at = toIso(row.received_at);
  }

  const INCOME_SELECT = `SELECT i.*, l.name AS l_name FROM incomes i LEFT JOIN spending_lists l ON l.id = i.spending_list_id`;
  const presentIncome = (i) => ({
    id: i.id, amount: i.amount, source: i.source, notes: i.notes, received_at: i.received_at,
    spending_list_id: i.spending_list_id, spending_list: i.spending_list_id ? { id: i.spending_list_id, name: i.l_name } : null,
  });

  const incomes = {
    /** Incomes in a month cycle ({ month }) or a range ({ from, to }), newest first. */
    async list(f = {}) {
      const [from, to] = f.month || !(f.from && f.to) ? monthRange(f.month) : [toIso(f.from), toIso(f.to)];
      const rows = await db.getAllAsync(
        `${INCOME_SELECT} WHERE i.received_at >= ? AND i.received_at < ? ORDER BY i.received_at DESC, i.id DESC`,
        [from, to],
      );
      const data = rows.map(presentIncome);
      return { data, total: r2(data.reduce((s, i) => s + i.amount, 0)) };
    },
    async create(input) {
      const row = pick(input, INCOME_COLS);
      checkIncome(row, false);
      const id = await insert('incomes', row);
      return { data: presentIncome(await db.getFirstAsync(`${INCOME_SELECT} WHERE i.id = ?`, [id])) };
    },
    async update(id, input) {
      await mustExist('incomes', id, 'Income');
      const row = pick(input, INCOME_COLS);
      checkIncome(row, true);
      await patch('incomes', id, row);
      return { data: presentIncome(await db.getFirstAsync(`${INCOME_SELECT} WHERE i.id = ?`, [id])) };
    },
    async remove(id) {
      const row = await db.getFirstAsync('SELECT * FROM incomes WHERE id = ?', [id]);
      await db.runAsync('DELETE FROM incomes WHERE id = ?', [id]);
      return { message: 'Income deleted.', row };
    },
    async restore(row) {
      if (!row?.id) throw new Error('Nothing to restore.');
      await insert('incomes', row);
      return { data: presentIncome(await db.getFirstAsync(`${INCOME_SELECT} WHERE i.id = ?`, [row.id])) };
    },
  };

  async function summary({ month } = {}) {
    const key = /^\d{4}-\d{2}$/.test(month || '') ? month : monthKey();
    const [from, to] = monthRange(key);
    const { data: listRows } = await lists.all({ month: key });
    const byCategory = await db.getAllAsync(
      `SELECT e.category_id, COALESCE(c.name, CASE WHEN e.category_id IS NULL THEN 'Uncategorised' ELSE 'Unknown' END) AS category_name,
              SUM(e.amount) AS total, COUNT(*) AS count
       FROM entries e LEFT JOIN categories c ON c.id = e.category_id
       WHERE e.purchased_at >= ? AND e.purchased_at < ?
       GROUP BY e.category_id ORDER BY total DESC`,
      [from, to],
    );
    return {
      month: key,
      from: dayKey(new Date(from)),
      to: dayKey(new Date(new Date(to) - 86400000)),
      grand_total: r2(listRows.reduce((s, l) => s + l.month_total, 0)),
      lists: listRows.map(({ id, name, type, color, monthly_budget, month_total, budget_remaining }) => ({
        id, name, type, color, monthly_budget, total: month_total, budget_remaining,
      })),
      by_category: byCategory.map((c) => ({ ...c, total: r2(c.total) })),
      income_total: r2((await db.getFirstAsync(
        'SELECT COALESCE(SUM(amount), 0) AS t FROM incomes WHERE received_at >= ? AND received_at < ?', [from, to],
      )).t),
    };
  }

  async function fuel(now = new Date()) {
    const car = await db.getFirstAsync(
      "SELECT id FROM spending_lists WHERE type = 'vehicle' ORDER BY sort_order, id LIMIT 1",
    );
    if (!car) return buildFuel([], now);
    const rows = await db.getAllAsync(
      `SELECT * FROM entries WHERE spending_list_id = ? AND fuel_liters > 0
       ORDER BY purchased_at, id`,
      [car.id],
    );
    return buildFuel(rows, now);
  }

  const settings = {
    async get(key, fallback = null) {
      const row = await db.getFirstAsync('SELECT value FROM settings WHERE key = ?', [key]);
      return row ? JSON.parse(row.value) : fallback;
    },
    async set(key, value) {
      await db.runAsync(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, JSON.stringify(value)],
      );
    },
  };

  /** Whole ledger as a plain snapshot (see snapshot.js). */
  async function exportAll() {
    const [listRows, catRows, entryRows, incomeRows] = await Promise.all([
      db.getAllAsync(`SELECT id, ${LIST_COLS.join(', ')} FROM spending_lists ORDER BY id`),
      db.getAllAsync(`SELECT id, ${CAT_COLS.join(', ')} FROM categories ORDER BY id`),
      db.getAllAsync(`SELECT id, ${ENTRY_COLS.join(', ')}, split_group_id FROM entries ORDER BY id`),
      db.getAllAsync(`SELECT id, ${INCOME_COLS.join(', ')} FROM incomes ORDER BY id`),
    ]);
    return {
      app: 'kharcha',
      schema: SNAPSHOT_SCHEMA,
      exported_at: new Date().toISOString(),
      currency: await settings.get('currency'),
      month_start_day: Number(await settings.get('month_start_day')) || 1,
      lists: listRows,
      categories: catRows,
      entries: entryRows,
      incomes: incomeRows,
    };
  }

  /**
   * Replace everything with a backup. Validates first; the wipe + insert is one
   * transaction, so a failure leaves the current data untouched.
   */
  async function replaceAll(raw) {
    const snap = validateSnapshot(raw);
    await db.withTransactionAsync(async () => {
      await db.execAsync('DELETE FROM entries; DELETE FROM incomes; DELETE FROM spending_lists; DELETE FROM categories;');
      for (const l of snap.lists) await insert('spending_lists', l);
      for (const c of snap.categories) await insert('categories', c);
      for (const e of snap.entries) await insert('entries', e);
      for (const i of snap.incomes) await insert('incomes', i);
      if (snap.currency) await settings.set('currency', snap.currency);
      if (snap.month_start_day) await settings.set('month_start_day', String(snap.month_start_day));
    });
    return {
      lists: snap.lists.length,
      categories: snap.categories.length,
      entries: snap.entries.length,
      incomes: snap.incomes.length,
      currency: snap.currency,
    };
  }

  return { lists, categories, entries, incomes, summary, fuel, settings, exportAll, replaceAll };
}
