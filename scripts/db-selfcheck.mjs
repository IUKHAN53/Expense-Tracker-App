// Self-check for src/db: runs the real schema + repo against Node's built-in
// SQLite (no encryption here — SQLCipher only exists in the native build).
//   node scripts/db-selfcheck.mjs
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db/schema.js';
import { createRepo } from '../src/db/repo.js';
import { buildFuel, previewFill } from '../src/db/fuel.js';
import { dayKey, monthBounds, monthKey, monthRange, setMonthStartDay, toIso } from '../src/db/month.js';
import {
  decryptBackup, encryptBackup, fromBase64, readBackupFile, toBase64, utf8Decode, utf8Encode,
} from '../src/backup/format.js';
import { snapshotToCsv } from '../src/backup/csv.js';
import { evaluate, isExpr } from '../src/support/calc.js';
import { computeSplit, splitByWeights } from '../src/db/split.js';
import { applyFilters, buildReport, change, cumulative, UNCATEGORISED } from '../src/db/report.js';
import { PRO_GRACE_MS, withinGrace, withTimeout } from '../src/support/proState.js';
import { buildHaSummary, checkHaAddress, parseAddLink } from '../src/integrations/haSummary.js';

// Remembered Pro: kept through a trip offline, dropped after the grace period.
{
  const now = Date.now();
  assert.equal(withinGrace(null, now), false);
  assert.equal(withinGrace({ at: now }, now), false);
  assert.equal(withinGrace({ token: 't', at: now - PRO_GRACE_MS + 1000 }, now), true);
  assert.equal(withinGrace({ token: 't', at: now - PRO_GRACE_MS }, now), false);
  assert.equal(withinGrace({ token: 't', at: now + PRO_GRACE_MS }, now), false); // clock moved back
  assert.equal(await withTimeout(Promise.resolve(1), 50), 1);
  await assert.rejects(withTimeout(new Promise(() => {}), 10), /timeout/);
}

// Minimal expo-sqlite-shaped adapter.
function adapter() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  return {
    execAsync: async (sql) => raw.exec(sql),
    runAsync: async (sql, params = []) => {
      const r = raw.prepare(sql).run(...params);
      return { lastInsertRowId: Number(r.lastInsertRowid), changes: r.changes };
    },
    getAllAsync: async (sql, params = []) => raw.prepare(sql).all(...params).map((o) => ({ ...o })),
    getFirstAsync: async (sql, params = []) => {
      const o = raw.prepare(sql).get(...params);
      return o ? { ...o } : null;
    },
    withTransactionAsync: async (fn) => {
      raw.exec('BEGIN');
      try { await fn(); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}

const sql = adapter();
await migrate(sql);
await migrate(sql); // idempotent
const db = createRepo(sql, { uuid: randomUUID });

// Seeds
const { data: lists } = await db.lists.all({ month: '2026-11' });
assert.deepEqual(lists.map((l) => l.name), ['Home', 'Car']);
const home = lists[0];
const car = lists[1];
const { data: cats } = await db.categories.all();
assert.equal(cats.length, 11);
const groceries = cats.find((c) => c.name === 'Groceries');

// Create / validate
const me = (await db.lists.create({ name: ' Me ', type: 'person', monthly_budget: 30000 })).data;
assert.equal(me.name, 'Me');
await assert.rejects(db.entries.create({ spending_list_id: home.id, item_name: '', amount: 5 }), /Item name/);
await assert.rejects(db.entries.create({ spending_list_id: home.id, item_name: 'x', amount: -1 }), /Amount/);
await assert.rejects(db.entries.create({ spending_list_id: home.id, item_name: 'x', amount: 1, purchased_at: 'nope' }), /Invalid date/);
await assert.rejects(db.entries.create({ spending_list_id: 999, item_name: 'x', amount: 1 }), /FOREIGN KEY/);

const e1 = (await db.entries.create({
  spending_list_id: home.id, category_id: groceries.id, item_name: 'Rice', amount: '2150.456',
  purchased_at: '2026-11-08 10:00:00',
})).data;
assert.equal(e1.amount, 2150.46);
assert.equal(e1.category.name, 'Groceries');
assert.equal(e1.spending_list.name, 'Home');
assert.equal(e1.quantity, 1);
assert.equal(e1.source, 'manual');

// Split
const split = await db.entries.create({
  spending_list_ids: [home.id, String(me.id)], item_name: 'Dinner', amount: 1001, purchased_at: '2026-11-05 20:00:00',
});
assert.equal(split.data.length, 2);
assert.deepEqual(split.split_amounts, [500.5, 500.5]);
assert.ok(split.data.every((e) => e.split_group_id === split.split_group_id));
await assert.rejects(db.entries.create({ spending_list_ids: [home.id, home.id], item_name: 'x', amount: 1 }), /different lists/);

// createMany (scanned receipts): all or nothing.
const countBefore = (await db.entries.list({})).data.length;
await assert.rejects(db.entries.createMany([
  { spending_list_id: home.id, item_name: 'Milk', amount: 300, source: 'scan' },
  { spending_list_id: 999, item_name: 'Bad list', amount: 1, source: 'scan' },
]), /FOREIGN KEY/);
assert.equal((await db.entries.list({})).data.length, countBefore);
await assert.rejects(db.entries.createMany([{ item_name: 'No list', amount: 1 }]), /needs a list/);
const many = await db.entries.createMany([
  { spending_list_id: home.id, item_name: 'Eggs', amount: 360, source: 'scan', purchased_at: '2026-11-03 10:00:00' },
  { spending_list_id: home.id, item_name: 'Bread', amount: 180, source: 'scan', purchased_at: '2026-11-03 10:00:00' },
]);
assert.equal(many.count, 2);
for (const e of (await db.entries.list({})).data.filter((x) => x.source === 'scan')) await db.entries.remove(e.id);
assert.equal((await db.entries.list({})).data.length, countBefore);

// Out-of-month entry must not count
await db.entries.create({ spending_list_id: home.id, item_name: 'Oct thing', amount: 999, purchased_at: '2026-10-31 23:59:00' });

// List + summary
const nov = await db.entries.list({ month: '2026-11' });
assert.equal(nov.data.length, 3);
assert.equal(nov.total, 2150.46 + 1001);
assert.equal(nov.data[0].item_name, 'Rice'); // newest first
const searched = await db.entries.list({ search: '100%_' });
assert.equal(searched.data.length, 0); // wildcards escaped

const s = await db.summary({ month: '2026-11' });
assert.equal(s.grand_total, 3151.46);
assert.equal(s.to, '2026-11-30');
const meRow = s.lists.find((l) => l.id === me.id);
assert.equal(meRow.total, 500.5);
assert.equal(meRow.budget_remaining, 29499.5);
assert.equal(s.by_category[0].category_name, 'Groceries');
assert.equal(s.by_category.find((c) => c.category_id === null).category_name, 'Uncategorised');

// Update (partial) + whitelisting
const upd = (await db.entries.update(e1.id, { amount: 2000, id: 777, account_id: 3 })).data;
assert.equal(upd.amount, 2000);
assert.equal(upd.id, e1.id);
assert.equal(upd.item_name, 'Rice');

// Delete category → entry kept, uncategorised
await db.categories.remove(groceries.id);
assert.equal((await db.entries.get(e1.id)).data.category, null);

// Delete list → its entries cascade
await db.lists.remove(me.id);
assert.equal((await db.entries.list({ month: '2026-11' })).data.length, 2);

// Fuel
await db.entries.create({ spending_list_id: car.id, item_name: 'Fuel', amount: 8240, fuel_liters: 28.4, odometer: 47318, fuel_type: 'E95', is_full_tank: true, purchased_at: '2026-10-09 09:00:00' });
await db.entries.create({ spending_list_id: car.id, item_name: 'Fuel', amount: 8400, fuel_liters: 30, odometer: 47735, purchased_at: '2026-10-24 09:00:00' });
await db.entries.create({ spending_list_id: car.id, item_name: 'Fuel', amount: 9100, fuel_liters: 32.5, odometer: 48210, purchased_at: '2026-11-07 09:00:00' });
const f = await db.fuel(new Date(2026, 10, 15));
assert.equal(f.records.length, 3);
assert.equal(f.records[0].km_since_last, 475);
assert.equal(f.records[0].km_per_liter, 14.62);
assert.equal(f.records[2].km_per_liter, null); // first fill has nothing to chain from
assert.equal(f.records[2].is_full_tank, true);
assert.equal(f.stats.month_spent, 9100);
assert.equal(f.stats.avg_km_per_liter, Math.round(((475 / 32.5) + (417 / 30)) / 2 * 100) / 100);
assert.deepEqual(buildFuel([]).records, []);

// Full-to-full km/L: a top-up's litres roll into the next full fill.
const fills = buildFuel([
  { id: 1, fuel_liters: 30, odometer: 1000, amount: 9000, is_full_tank: 1, purchased_at: '2026-10-01T00:00:00.000Z' },
  { id: 2, fuel_liters: 10, odometer: 1200, amount: 3000, is_full_tank: 0, purchased_at: '2026-10-05T00:00:00.000Z' },
  { id: 3, fuel_liters: 20, odometer: 1500, amount: 6000, is_full_tank: 1, purchased_at: '2026-10-09T00:00:00.000Z' },
], new Date(2026, 9, 15)).records;
assert.equal(fills[0].km_per_liter, 16.67); // (1500-1000) / (10+20)
assert.equal(fills[0].rs_per_km, 18); // (3000+6000) / 500
assert.equal(fills[1].km_per_liter, null); // top-up: no km/L of its own
assert.equal(fills[1].km_since_last, 200);
assert.equal(fills[1].is_full_tank, false);
const draft = { date: '2026-10-20T00:00:00.000Z', odometer: 1800, liters: 25, amount: 7500, full: true };
assert.deepEqual(
  (({ kmSince, kmpl, perKm, lastOdometer }) => ({ kmSince, kmpl, perKm, lastOdometer }))(previewFill(fills, draft)),
  { kmSince: 300, kmpl: 12, perKm: 25, lastOdometer: 1500 },
);
assert.equal(previewFill(fills, { ...draft, full: false }).kmpl, null);
assert.equal(previewFill(fills, { ...draft, full: false }).kmSince, 300);
assert.equal(previewFill(fills, { ...draft, odometer: 1400 }).lowerThanLast, true);
// Editing the middle top-up previews against fills before it, not itself.
assert.equal(previewFill(fills, { id: 2, date: '2026-10-05T00:00:00.000Z', odometer: 1200, liters: 10, full: true }).kmpl, 20);

// Settings
await db.settings.set('currency', 'PKR');
assert.equal(await db.settings.get('currency'), 'PKR');
assert.equal(await db.settings.get('missing', 'x'), 'x');

// Month helpers
const [from, to] = monthRange('2026-12');
assert.ok(from < to && new Date(to).getMonth() === 0);
assert.throws(() => toIso('garbage'));

// ---- Backup: codecs ----
const sample = 'Rs ₨ — نان 🍞 "quotes"\n';
assert.equal(utf8Decode(utf8Encode(sample)), sample);
assert.deepEqual(Buffer.from(utf8Encode(sample)), Buffer.from(sample, 'utf8'));
for (const n of [0, 1, 2, 3, 31, 1000]) {
  const b = randomBytes(n);
  assert.equal(toBase64(b), Buffer.from(b).toString('base64'));
  assert.deepEqual(Buffer.from(fromBase64(toBase64(b))), Buffer.from(b));
}
assert.throws(() => fromBase64('abc'), /damaged/);

// ---- Backup: export → encrypt → decrypt → restore round trip ----
const snap = await db.exportAll();
assert.equal(snap.app, 'kharcha');
assert.equal(snap.currency, 'PKR');
const file = await encryptBackup(snap, 'correct horse', (n) => new Uint8Array(randomBytes(n)));
assert.ok(!file.includes('Rice')); // nothing readable in the file
const parsed = readBackupFile(file);
assert.equal(parsed.encrypted, true);
await assert.rejects(decryptBackup(parsed.envelope, 'wrong password'), /Wrong password/);
const tampered = JSON.parse(file);
tampered.kdf.salt = toBase64(randomBytes(16));
await assert.rejects(decryptBackup(tampered, 'correct horse'), /Wrong password/);
const hostile = { ...JSON.parse(file), kdf: { ...JSON.parse(file).kdf, N: 2 ** 24 } };
await assert.rejects(decryptBackup(hostile, 'correct horse'), /can’t open/);
await assert.rejects(encryptBackup(snap, 'short', randomBytes), /at least 8/);
assert.deepEqual(await decryptBackup(parsed.envelope, 'correct horse'), snap);
assert.throws(() => readBackupFile('not json'), /isn’t a Kharcha backup/);
assert.throws(() => readBackupFile('{"hello":1}'), /isn’t a Kharcha backup/);

// Restore into a fresh database
const sql2 = adapter();
await migrate(sql2);
const db2 = createRepo(sql2, { uuid: randomUUID });
const counts = await db2.replaceAll(await decryptBackup(parsed.envelope, 'correct horse'));
assert.equal(counts.entries, snap.entries.length);
assert.deepEqual(await db2.summary({ month: '2026-11' }), await db.summary({ month: '2026-11' }));
assert.deepEqual((await db2.fuel(new Date(2026, 10, 15))).stats, (await db.fuel(new Date(2026, 10, 15))).stats);
assert.equal(await db2.settings.get('currency'), 'PKR');

// Validation rejects bad files and leaves existing data untouched
const before = await db2.exportAll();
const bad = structuredClone(snap);
bad.entries[0].spending_list_id = 424242;
await assert.rejects(db2.replaceAll(bad), /missing list/);
const bad2 = structuredClone(snap);
bad2.entries[0].amount = 'lots';
await assert.rejects(db2.replaceAll(bad2), /not a valid number/);
await assert.rejects(db2.replaceAll({ app: 'kharcha', schema: 99 }), /unsupported version/);
const after = await db2.exportAll();
assert.deepEqual({ ...after, exported_at: 0 }, { ...before, exported_at: 0 });

// Plain snapshot (server export path) is accepted, unknown category → null
const plain = readBackupFile(JSON.stringify({ ...snap, categories: [] }));
assert.equal(plain.encrypted, false);
await db2.replaceAll(plain.snapshot);
assert.ok((await db2.entries.list({})).data.every((e) => e.category_id === null));

// ---- CSV ----
const csv = snapshotToCsv({
  lists: [{ id: 1, name: 'Home' }],
  categories: [],
  entries: [
    { spending_list_id: 1, item_name: '=HYPERLINK("x")', amount: 5, purchased_at: '2026-11-02T00:00:00.000Z' },
    { spending_list_id: 1, item_name: 'Eggs, "large"', amount: -0, notes: 'a\nb', purchased_at: '2026-11-01T00:00:00.000Z' },
  ],
});
const lines = csv.split('\r\n');
assert.match(lines[0], /^date,list,category,item,amount/);
assert.ok(lines[1].includes('"Eggs, ""large"""')); // oldest first, quotes escaped
assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`)); // formula neutralised

// ---- Reports ----
{
  const L = (await db.lists.all()).data;
  const C = (await db.categories.all()).data;
  const home = L.find((l) => l.name === 'Home'); const car = L.find((l) => l.type === 'vehicle');
  const groc = C.find((c) => c.name === 'Groceries') || (await db.categories.create({ name: 'Groceries' })).data;
  const from = new Date(2027, 0, 1), mid = new Date(2027, 1, 15, 1, 0), to = new Date(2027, 2, 1);
  await db.entries.createMany([
    { spending_list_id: home.id, category_id: groc.id, item_name: 'Milk', amount: 300, purchased_at: new Date(2027, 0, 3) },
    { spending_list_id: home.id, category_id: groc.id, item_name: 'milk ', amount: 200, purchased_at: new Date(2027, 1, 1, 0, 30) },
    { spending_list_id: car.id, item_name: 'Car wash', amount: 500, notes: 'shell', purchased_at: mid },
    { spending_list_id: home.id, item_name: 'Outside', amount: 999, purchased_at: new Date(2027, 2, 1) },
  ]);
  const rows = await db.entries.inRange(from, to);
  assert.equal(rows.length, 3, 'inRange excludes the end bound');
  const rep = buildReport(rows, from, to);
  assert.equal(rep.total, 1000);
  assert.equal(rep.days, 59);
  assert.deepEqual(rep.byMonth.map((m) => [m.key, m.total]), [['2027-01', 300], ['2027-02', 700]]); // local-month buckets
  assert.equal(rep.topItems[0].name, 'Car wash'); assert.equal(rep.topItems[1].total, 500); // "Milk" + "milk " merged
  assert.equal(rep.byCategory.find((c) => c.key === UNCATEGORISED).total, 500);
  assert.equal(rep.largest.item_name, 'Car wash');
  assert.equal(applyFilters(rows, { listIds: [car.id] }).length, 1);
  assert.equal(applyFilters(rows, { categoryIds: [UNCATEGORISED] }).length, 1);
  assert.equal(applyFilters(rows, { search: 'SHELL' }).length, 1);
  assert.equal(applyFilters(rows, { listIds: [home.id], categoryIds: [groc.id], search: 'milk' }).length, 2);
  assert.equal(buildReport([], from, to).total, 0);
  assert.equal(buildReport(rows, from, to, new Date(2027, 0, 11)).days, 10); // in progress: days elapsed so far
  assert.equal(change(120, 100), 0.2); assert.equal(change(5, 0), null);
  assert.equal(rep.byDay.length, 59);
  assert.deepEqual(rep.byDay.filter((d) => d.total).map((d) => [d.key, d.total]), [['2027-01-03', 300], ['2027-02-01', 200], ['2027-02-15', 500]]);
  assert.equal(cumulative(rep.byDay).at(-1), 1000);
  // Weekday averages: 3 Jan 2027 is a Sunday (index 6); January–February has 9 Sundays.
  assert.equal(rep.byWeekday[6].average, 33.33);
  const live = buildReport(rows, from, to, new Date(2027, 0, 11));
  assert.equal(live.byDay.filter((d) => !d.future).length, 10);
}

// ---- Amount calculator ----
assert.equal(evaluate('250+180'), 430);
assert.equal(evaluate('3*450-50'), 1300);
assert.equal(evaluate('1200/3'), 400);
assert.equal(evaluate('10+2*3'), 16);
assert.equal(evaluate('100÷3'), 33.33);
assert.equal(evaluate('99.5'), 99.5);
assert.equal(evaluate('5/0'), null);
assert.equal(evaluate('12+'), null);
assert.equal(evaluate(''), null);
assert.ok(isExpr('250+180') && !isExpr('250') && !isExpr('250+'));

// ---- Undo delete + recent items ----
{
  const L = (await db.lists.all()).data;
  const home = L.find((l) => l.name === 'Home');
  const made = await db.entries.create({ spending_list_ids: [home.id, L.find((l) => l.id !== home.id).id], item_name: 'Pizza', amount: 1000 });
  const one = made.data[0];
  const gone = await db.entries.remove(one.id);
  await assert.rejects(db.entries.get(one.id), /not found/);
  const back = await db.entries.restore(gone.row);
  assert.equal(back.data.id, one.id);
  assert.equal(back.data.split_group_id, made.split_group_id);
  assert.equal(back.data.amount, 500);
  const recent = await db.entries.recentItems(50);
  assert.equal(recent.filter((e) => e.item_name.toLowerCase() === 'pizza').length, 1, 'recent items are distinct');
  assert.ok(recent.every((e) => !e.fuel_liters));
  await assert.rejects(db.entries.restore(null), /Nothing to restore/);
}

// ---- Uneven splits ----
assert.deepEqual(splitByWeights(100, [1, 1, 1]), [33.34, 33.33, 33.33]); // parts sum to the bill exactly
assert.deepEqual(splitByWeights(1000, [2, 1, 1]), [500, 250, 250]);
assert.equal(splitByWeights(0, [1, 1]), null);
assert.deepEqual(computeSplit(1000, 'equal', [0, 0]).amounts, [500, 500]);
assert.deepEqual(computeSplit(1000, 'percent', [60, 40]).amounts, [600, 400]);
assert.match(computeSplit(1000, 'percent', [60, 30]).error, /90%/);
assert.deepEqual(computeSplit(999, 'shares', [2, 1]).amounts, [666, 333]);
assert.deepEqual(computeSplit(1000, 'amounts', [700, 300]).amounts, [700, 300]);
assert.equal(computeSplit(1000, 'amounts', [700, 200]).remaining, 100);
assert.match(computeSplit(1000, 'amounts', [700, 400]).error, /more than the bill/);
assert.match(computeSplit(1000, 'equal', [0]).error, /at least two/);
{
  const L = (await db.lists.all()).data;
  const [a, b] = [L[0].id, L[1].id];
  const r = await db.entries.create({ spending_list_ids: [a, b], split_amounts: [750, 250], item_name: 'Rent share', amount: 1000 });
  assert.deepEqual(r.data.map((e) => e.amount), [750, 250]);
  assert.ok(r.data.every((e) => e.split_group_id === r.split_group_id));
  await assert.rejects(db.entries.create({ spending_list_ids: [a, b], split_amounts: [750, 200], item_name: 'x', amount: 1000 }), /add up/);
  await assert.rejects(db.entries.create({ spending_list_ids: [a, b], split_amounts: [1000], item_name: 'x', amount: 1000 }), /every list/);
  const c = L[2]?.id ?? (await db.lists.create({ name: 'Split test', type: 'person' })).data.id;
  const odd = await db.entries.create({ spending_list_ids: [a, b, c], item_name: 'Cake', amount: 100 });
  assert.equal(odd.data.reduce((s, e) => s + e.amount, 0), 100);
  for (const e of [...r.data, ...odd.data]) await db.entries.remove(e.id);
}

// ---- Month start day (pay cycles) ----
{
  setMonthStartDay(1);
  assert.equal(monthKey(new Date(2026, 10, 30)), '2026-11');
  assert.deepEqual(monthBounds('2026-11').map(dayKey), ['2026-11-01', '2026-12-01']);
  setMonthStartDay(25);
  assert.equal(monthKey(new Date(2026, 10, 24, 23, 59)), '2026-10', 'day before payday is the previous cycle');
  assert.equal(monthKey(new Date(2026, 10, 25, 0, 0)), '2026-11', 'midnight on payday starts the new cycle');
  assert.equal(monthKey(new Date(2027, 0, 10)), '2026-12', 'cycle crosses the year end');
  assert.deepEqual(monthBounds('2026-12').map(dayKey), ['2026-12-25', '2027-01-25']);
  assert.deepEqual(monthBounds('2027-01').map(dayKey), ['2027-01-25', '2027-02-25']);
  assert.equal(new Date(monthRange('2026-11')[0]).getDate(), 25);
  // Entries land in the right cycle and the report buckets by cycle.
  const L = (await db.lists.all()).data;
  const made = await db.entries.createMany([
    { spending_list_id: L[0].id, item_name: 'Before payday', amount: 100, purchased_at: new Date(2026, 10, 24, 20) },
    { spending_list_id: L[0].id, item_name: 'On payday', amount: 200, purchased_at: new Date(2026, 10, 25, 9) },
  ]);
  const nov = await db.entries.list({ month: '2026-11', search: 'payday' });
  assert.deepEqual(nov.data.map((e) => e.item_name), ['On payday']);
  const sum = await db.summary({ month: '2026-11' });
  assert.equal(sum.from, '2026-11-25'); assert.equal(sum.to, '2026-12-24');
  const rows = await db.entries.inRange(new Date(2026, 9, 25), new Date(2026, 11, 25));
  const rep = buildReport(rows.filter((e) => /payday/.test(e.item_name)), new Date(2026, 9, 25), new Date(2026, 11, 25));
  assert.deepEqual(rep.byMonth.map((m) => [m.key, m.total]), [['2026-10', 100], ['2026-11', 200]]);
  for (const e of (await db.entries.list({ search: 'payday' })).data) await db.entries.remove(e.id);
  assert.equal(made.count, 2);
  setMonthStartDay(99); // out of range falls back to calendar months
  assert.equal(monthKey(new Date(2026, 10, 2)), '2026-11');
  setMonthStartDay(1);
}

// ---- Income ----
{
  const L = (await db.lists.all()).data;
  const before = (await db.summary({ month: '2026-11' })).grand_total;
  const sal = await db.incomes.create({ amount: 120000, source: 'Salary', received_at: new Date(2026, 10, 25, 10) });
  await db.incomes.create({ amount: 5000, source: ' Freelance ', spending_list_id: L[0].id, received_at: new Date(2026, 10, 28) });
  await assert.rejects(db.incomes.create({ amount: 0, source: 'Salary' }), /amount/);
  await assert.rejects(db.incomes.create({ amount: 10, source: '  ' }), /came from/);
  const nov = await db.incomes.list({ month: '2026-11' });
  assert.equal(nov.total, 125000);
  assert.equal(nov.data.find((i) => i.source === 'Freelance').spending_list.name, L[0].name); // trimmed, list joined
  const s = await db.summary({ month: '2026-11' });
  assert.equal(s.income_total, 125000);
  assert.equal(s.grand_total, before, 'income never counts as spending');
  const up = await db.incomes.update(sal.data.id, { amount: 121000 });
  assert.equal(up.data.amount, 121000);
  const gone = await db.incomes.remove(sal.data.id);
  assert.equal((await db.incomes.list({ month: '2026-11' })).total, 5000);
  await db.incomes.restore(gone.row);
  assert.equal((await db.incomes.list({ month: '2026-11' })).total, 126000);

  // Backups carry income and the month start day; old (v1) backups still restore.
  await db.settings.set('month_start_day', '25');
  const snap2 = await db.exportAll();
  assert.equal(snap2.schema, 2); assert.equal(snap2.month_start_day, 25); assert.equal(snap2.incomes.length, 2);
  const csv2 = snapshotToCsv(snap2);
  assert.ok(csv2.split('\r\n')[0].endsWith(',type'));
  assert.equal(csv2.split('\r\n').filter((r) => r.endsWith(',income')).length, 2);
  const db3 = db2; // restore into the second test database
  const res = await db3.replaceAll(snap2);
  assert.equal(res.incomes, 2);
  const v1 = { ...snap2, schema: 1 }; delete v1.incomes; delete v1.month_start_day;
  assert.equal((await db3.replaceAll(v1)).incomes, 0);
  await assert.rejects(db3.replaceAll({ ...snap2, incomes: [{ amount: -5, source: 'x', received_at: '2026-11-01' }] }), /amount/);
  await db3.replaceAll(snap2); // leave the shared db as it was
  await db.settings.set('month_start_day', '1');
}

// Home Assistant summary: fixed entries on a 25th-of-the-month cycle.
{
  const sqlH = adapter();
  await migrate(sqlH);
  const h = createRepo(sqlH, { uuid: randomUUID });
  await h.settings.set('currency', 'PKR');
  setMonthStartDay(25);
  const { data: [hHome, hCar] } = await h.lists.all();
  await h.lists.update(hHome.id, { monthly_budget: 60000 });
  const irfan = (await h.lists.create({ name: 'Irfan', type: 'person' })).data;
  const groc = (await h.categories.all()).data.find((c) => c.name === 'Groceries');
  const at = (y, m, d, hh, mm = 0) => new Date(y, m - 1, d, hh, mm).toISOString();
  await h.entries.create({ spending_list_id: hHome.id, item_name: 'Rent eve', amount: 1000, purchased_at: at(2026, 11, 24, 23) });
  await h.entries.create({ spending_list_id: hHome.id, item_name: 'Payday', amount: 2000, purchased_at: at(2026, 11, 25, 0, 30), notes: 'secret note' });
  await h.entries.create({ spending_list_id: hHome.id, category_id: groc.id, item_name: 'Milk', amount: 500, purchased_at: at(2026, 12, 8, 9) });
  await h.entries.create({ spending_list_id: irfan.id, item_name: 'Snacks', amount: 300, purchased_at: at(2026, 12, 8, 8) });
  await h.incomes.create({ amount: 50000, source: 'Salary', received_at: at(2026, 11, 30, 10) });
  const now = new Date(2026, 11, 8, 10);

  const s = await buildHaSummary(h, { now });
  assert.equal(s.app, 'kharcha'); assert.equal(s.schema, 1); assert.equal(s.currency, 'PKR');
  assert.deepEqual(s.month, {
    key: '2026-11', from: new Date(2026, 10, 25).toISOString(),
    to: new Date(new Date(2026, 11, 25).getTime() - 1).toISOString(), start_day: 25,
  });
  assert.deepEqual(s.totals, { month: 2800, today: 800, last_month: 1000, income_month: 50000, entries_month: 3 });
  assert.deepEqual(s.lists.map((l) => [l.name, l.budget, l.month, l.today]), [
    ['Home', 60000, 2500, 500], ['Irfan', null, 300, 300], ['Car', null, 0, 0], // app's sort order
  ]);
  assert.equal(s.lists.find((l) => l.id === hCar.id).type, 'vehicle');
  assert.ok(s.categories.some((c) => c.name === 'Groceries' && c.month === 500));
  assert.equal(s.fuel, null);
  assert.equal('last_entry' in s, false);
  const json = JSON.stringify(s);
  assert.ok(!json.includes('secret note') && !json.includes('Salary') && json.length < 16384);

  const withLast = await buildHaSummary(h, { now, includeLastEntry: true });
  assert.deepEqual(withLast.last_entry, { item: 'Snacks', amount: 300, list: 'Irfan', at: at(2026, 12, 8, 8) });

  await h.lists.update(irfan.id, { is_active: 0 });
  assert.equal((await buildHaSummary(h, { now })).lists.length, 2); // inactive lists left out
  setMonthStartDay(1);
  assert.equal((await buildHaSummary(h, { now })).totals.month, 800); // calendar December only
}

// kharcha://add link parsing and HA address rules.
{
  const now = new Date(2026, 11, 8, 12);
  const full = parseAddLink('item=Milk&amount=250&list=Home&category=Groceries&date=2026-12-08&notes=from%20shopping%20list&source=ha', now);
  assert.deepEqual({ ...full, date: !!full.date }, {
    item: 'Milk', amount: 250, list: 'Home', category: 'Groceries', date: true, notes: 'from shopping list',
  });
  assert.equal(new Date(full.date).getDate(), 8);
  assert.deepEqual(parseAddLink('item=Bread+roll', now), { item: 'Bread roll', amount: null, list: null, category: null, date: null, notes: null });
  const junk = parseAddLink(`amount=-5&date=2026-02-30&item=${'x'.repeat(500)}&list=%E0%A4&category=%00%01&evil=1`, now);
  assert.deepEqual({ ...junk, item: junk.item.length }, { item: 80, amount: null, list: null, category: null, date: null, notes: null });
  assert.equal(parseAddLink('amount=Infinity', now).amount, null);
  assert.equal(parseAddLink('amount=abc', now).amount, null);
  assert.equal(parseAddLink('amount=12.345', now).amount, 12.35);
  assert.equal(parseAddLink('date=2099-01-01', now).date, null);
  assert.deepEqual(parseAddLink('', now).item, null);

  assert.equal(checkHaAddress(' http://192.168.1.10:8123/ '), 'http://192.168.1.10:8123');
  assert.equal(checkHaAddress('http://homeassistant.local:8123'), 'http://homeassistant.local:8123');
  assert.equal(checkHaAddress('http://100.101.1.2:8123'), 'http://100.101.1.2:8123');
  assert.equal(checkHaAddress('https://ha.example.com'), 'https://ha.example.com');
  assert.throws(() => checkHaAddress('http://ha.example.com'), /https/);
  assert.throws(() => checkHaAddress('http://8.8.8.8:8123'), /https/);
  assert.throws(() => checkHaAddress('ftp://192.168.1.10'), /address/);
  assert.throws(() => checkHaAddress('http://192.168.1.10:8123/api/webhook/x'), /address/);
}

console.log('db self-check: all assertions passed');
