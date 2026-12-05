import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { getDb } from '../db';
import { errorMessage } from '../support/errors';
import { grouped } from '../support/currency';
import { on, EVENTS } from '../support/events';
import { colors, currentMonthKey, fonts, monthLabel, shiftMonth, type } from '../theme';
import { useCurrency } from '../hooks/useMoney';
import { ActionBar, Caps, dayLabel, PrimaryAction } from '../components/kit';
import { EmptyState, Loading } from '../components/ui';

/** Income for one month cycle, with month switching; tap a row to edit it. */
export default function IncomesScreen({ route, navigation }) {
  const ccy = useCurrency();
  const [month, setMonth] = useState(route.params?.month || currentMonthKey());
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [spent, setSpent] = useState(0);
  const [error, setError] = useState('');
  const isCurrent = month === currentMonthKey();

  const load = useCallback(async () => {
    try {
      setError('');
      const db = await getDb();
      const [inc, sum] = await Promise.all([db.incomes.list({ month }), db.summary({ month })]);
      setRows(inc.data);
      setTotal(inc.total);
      setSpent(sum.grand_total);
    } catch (e) {
      setError(errorMessage(e));
      setRows([]);
    }
  }, [month]);

  useFocusEffect(useCallback(() => { load(); }, [load]));
  useEffect(() => on(EVENTS.ENTRIES_CHANGED, load), [load]);

  if (!rows) return <Loading />;
  const left = total - spent;

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={{ paddingBottom: 140 }}>
        <View style={styles.hero}>
          <View style={styles.monthRow}>
            <Pressable onPress={() => setMonth((m) => shiftMonth(m, -1))} hitSlop={10} accessibilityLabel="Previous month" style={styles.monthBtn}>
              <Ionicons name="chevron-back" size={16} color={colors.ink} />
            </Pressable>
            <Caps>Income · {monthLabel(month)}</Caps>
            <Pressable
              onPress={() => setMonth((m) => shiftMonth(m, 1))}
              disabled={isCurrent}
              hitSlop={10}
              accessibilityLabel="Next month"
              style={[styles.monthBtn, isCurrent && { opacity: 0.25 }]}
            >
              <Ionicons name="chevron-forward" size={16} color={colors.ink} />
            </Pressable>
          </View>
          <View style={styles.heroRow}>
            <Text style={styles.symbol}>{ccy.symbol}</Text>
            <Text style={[type.hero, { fontSize: 52, lineHeight: 56, color: colors.good }]} numberOfLines={1} adjustsFontSizeToFit>{grouped(total)}</Text>
          </View>
          <Text style={type.bodySoft}>
            Spent {ccy.symbol} {grouped(spent)} ·{' '}
            <Text style={{ color: left >= 0 ? colors.good : colors.bad, fontFamily: fonts.sansMedium }}>
              {left >= 0 ? 'left' : 'over'} {ccy.symbol} {grouped(Math.abs(left))}
            </Text>
          </Text>
        </View>

        {error ? <EmptyState icon="alert-circle-outline" title="Couldn’t load" subtitle={error} /> : null}

        <View style={{ paddingHorizontal: 20 }}>
          {rows.length ? rows.map((r, i) => (
            <Pressable
              key={r.id}
              onPress={() => navigation.navigate('IncomeEntry', { income: r })}
              style={({ pressed }) => [styles.row, i < rows.length - 1 && styles.rule, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
            >
              <View style={styles.badge}><Ionicons name="arrow-down" size={16} color={colors.good} /></View>
              <View style={{ flex: 1 }}>
                <Text style={styles.name} numberOfLines={1}>{r.source}{r.notes ? ` · ${r.notes}` : ''}</Text>
                <Text style={type.bodySoft}>{r.spending_list?.name || 'Everyone'} · {dayLabel(r.received_at)}</Text>
              </View>
              <Text style={styles.amount}>+{grouped(r.amount)}</Text>
            </Pressable>
          )) : (
            <EmptyState icon="wallet-outline" title="No income yet" subtitle="Add your salary or other money coming in to see what's left." />
          )}
        </View>
      </ScrollView>

      <ActionBar>
        <PrimaryAction title="Add income" onPress={() => navigation.navigate('IncomeEntry', {})} />
      </ActionBar>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  hero: { paddingHorizontal: 20, paddingTop: 20, paddingBottom: 24, gap: 10 },
  monthRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  monthBtn: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.soft, alignItems: 'center', justifyContent: 'center' },
  heroRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  symbol: { fontFamily: fonts.sansMedium, fontSize: 20, color: colors.inkSoft },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
  rule: { borderBottomWidth: 1, borderBottomColor: colors.rule },
  badge: { width: 40, height: 40, borderRadius: 12, backgroundColor: '#E8F4EC', alignItems: 'center', justifyContent: 'center' },
  name: { fontFamily: fonts.sansMedium, fontSize: 16, color: colors.ink },
  amount: { fontFamily: fonts.mono, fontSize: 16, color: colors.good },
});
