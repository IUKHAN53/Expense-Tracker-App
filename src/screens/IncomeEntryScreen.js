import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import DateTimePicker from '@react-native-community/datetimepicker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getDb } from '../db';
import { INCOME_SOURCES } from '../db/schema';
import { errorMessage } from '../support/errors';
import { grouped } from '../support/currency';
import { cleanExpr, evaluate, isExpr } from '../support/calc';
import { emit, EVENTS } from '../support/events';
import { colors, fonts, type } from '../theme';
import { useCurrency } from '../hooks/useMoney';
import { Caps, dayLabel } from '../components/kit';
import { Loading } from '../components/ui';
import { useToast } from '../components/Toast';

/** Add or edit money coming in (salary, freelance…). Kept apart from expenses. */
export default function IncomeEntryScreen({ route, navigation }) {
  const insets = useSafeAreaInsets();
  const ccy = useCurrency();
  const toast = useToast();
  const editing = route.params?.income || null;
  const amountRef = useRef(null);

  const [lists, setLists] = useState(null);
  const [amount, setAmount] = useState(editing ? String(editing.amount) : '');
  const [source, setSource] = useState(editing?.source ?? 'Salary');
  const [listId, setListId] = useState(editing?.spending_list_id ?? null);
  const [notes, setNotes] = useState(editing?.notes ?? '');
  const [date, setDate] = useState(editing ? new Date(editing.received_at) : new Date());
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useLayoutEffect(() => {
    navigation.setOptions({ title: editing ? 'Edit income' : 'New income' });
  }, [navigation, editing]);

  useEffect(() => {
    getDb().then((db) => db.lists.all()).then((l) => setLists(l.data)).catch(() => setLists([]));
  }, []);

  const sum = isExpr(amount);
  const value = sum ? (evaluate(amount) ?? 0) : Number(amount);
  const sources = INCOME_SOURCES.includes(source) ? INCOME_SOURCES : [...INCOME_SOURCES, source];

  const save = async () => {
    if (!(value > 0)) return setError('Enter an amount.');
    setSaving(true);
    setError('');
    const row = { amount: value, source, spending_list_id: listId, notes: notes.trim() || null, received_at: date };
    try {
      const db = await getDb();
      if (editing) await db.incomes.update(editing.id, row);
      else await db.incomes.create(row);
      emit(EVENTS.ENTRIES_CHANGED);
      toast.success(editing ? 'Income updated.' : 'Income saved.');
      navigation.goBack();
    } catch (e) {
      setError(errorMessage(e, 'Could not save the income.'));
      setSaving(false);
    }
  };

  const remove = async () => {
    try {
      const db = await getDb();
      const { row } = await db.incomes.remove(editing.id);
      emit(EVENTS.ENTRIES_CHANGED);
      toast.undo('Income deleted.', async () => {
        try {
          await db.incomes.restore(row);
          emit(EVENTS.ENTRIES_CHANGED);
        } catch (err) {
          toast.error(errorMessage(err, 'Couldn’t restore it.'));
        }
      });
      navigation.goBack();
    } catch (e) {
      toast.error(errorMessage(e, 'Could not delete the income.'));
    }
  };

  if (!lists) return <Loading />;

  return (
    <KeyboardAvoidingView style={styles.screen} behavior="padding">
      <ScrollView contentContainerStyle={{ paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
        {!editing ? (
          <View style={styles.switchRow}>
            <Pressable onPress={() => navigation.replace('AddEntry', {})} style={styles.switchOff} accessibilityRole="tab">
              <Text style={styles.switchText}>Expense</Text>
            </Pressable>
            <View style={styles.switchOn} accessibilityRole="tab" accessibilityState={{ selected: true }}>
              <Text style={[styles.switchText, { color: colors.white }]}>Income</Text>
            </View>
          </View>
        ) : null}

        <Pressable style={styles.amountWrap} onPress={() => amountRef.current?.focus()}>
          <View style={styles.amountRow}>
            <Text style={styles.symbol}>{ccy.symbol}</Text>
            <TextInput
              ref={amountRef}
              value={amount}
              onChangeText={(t) => setAmount(cleanExpr(t))}
              placeholder="0"
              placeholderTextColor={colors.rule}
              keyboardType="decimal-pad"
              autoFocus={!editing}
              cursorColor={colors.good}
              style={[styles.amountInput, sum && { fontSize: 44 }]}
              accessibilityLabel="Amount"
            />
          </View>
          {sum ? <Text style={styles.sumPreview}>= {ccy.symbol} {grouped(value)}</Text> : null}
          <Pressable onPress={() => setPicking(true)} style={styles.chip} accessibilityRole="button">
            <Ionicons name="calendar-outline" size={14} color={colors.ink} />
            <Text style={styles.chipText}>{dayLabel(date.toISOString())}</Text>
          </Pressable>
        </Pressable>

        <View style={styles.group}>
          <Caps>From</Caps>
          <View style={styles.wrap}>
            {sources.map((s) => (
              <Pressable
                key={s}
                onPress={() => setSource(s)}
                style={[styles.pill, s === source ? styles.pillOn : styles.pillOff]}
                accessibilityState={{ selected: s === source }}
              >
                <Text style={[styles.pillText, s === source && { color: colors.white }]}>{s}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        <View style={styles.group}>
          <Caps>For (optional)</Caps>
          <View style={styles.wrap}>
            {[{ id: null, name: 'Everyone' }, ...lists.filter((l) => l.type !== 'vehicle')].map((l) => (
              <Pressable
                key={String(l.id)}
                onPress={() => setListId(l.id)}
                style={[styles.cat, l.id === listId && { backgroundColor: colors.ink }]}
                accessibilityState={{ selected: l.id === listId }}
              >
                <Text style={[styles.catText, l.id === listId && { color: colors.white }]}>{l.name}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        <View style={{ paddingHorizontal: 20 }}>
          <TextInput
            value={notes}
            onChangeText={setNotes}
            placeholder="Note (optional)"
            placeholderTextColor={colors.inkSoft}
            cursorColor={colors.ink}
            style={styles.note}
            maxLength={255}
          />
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </ScrollView>

      <View style={[styles.bar, { paddingBottom: 16 + insets.bottom }]}>
        {editing ? (
          <Pressable onPress={remove} style={styles.deleteBtn} accessibilityLabel="Delete income">
            <Ionicons name="trash-outline" size={22} color={colors.bad} />
          </Pressable>
        ) : null}
        <Pressable
          onPress={save}
          disabled={saving}
          style={({ pressed }) => [styles.save, (!(value > 0) || saving) && { opacity: 0.5 }, pressed && { opacity: 0.85 }]}
        >
          <Text style={styles.saveText}>{saving ? 'Saving…' : value > 0 ? `Save · ${ccy.symbol} ${grouped(value)}` : 'Save'}</Text>
        </Pressable>
      </View>

      {picking ? (
        <DateTimePicker
          value={date}
          mode="date"
          maximumDate={new Date()}
          onChange={(event, picked) => {
            setPicking(false);
            if (event.type === 'set' && picked) setDate(picked);
          }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  switchRow: { flexDirection: 'row', gap: 4, marginHorizontal: 20, marginTop: 12, padding: 4, borderRadius: 14, backgroundColor: colors.soft },
  switchOff: { flex: 1, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  switchOn: { flex: 1, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.good },
  switchText: { fontFamily: fonts.sansMedium, fontSize: 14, color: colors.ink },
  amountWrap: { alignItems: 'center', gap: 10, paddingTop: 28, paddingBottom: 28 },
  amountRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6, paddingHorizontal: 20 },
  symbol: { fontFamily: fonts.sansMedium, fontSize: 24, color: colors.good },
  amountInput: { fontFamily: fonts.display, fontSize: 72, letterSpacing: -3.5, color: colors.good, minWidth: 60, padding: 0, includeFontPadding: false },
  sumPreview: { fontFamily: fonts.mono, fontSize: 18, color: colors.inkSoft },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 32, paddingHorizontal: 12, borderRadius: 16, backgroundColor: colors.soft },
  chipText: { fontFamily: fonts.sansMedium, fontSize: 14, color: colors.ink },
  group: { paddingHorizontal: 20, paddingBottom: 24, gap: 12 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pill: { height: 44, paddingHorizontal: 18, borderRadius: 22, justifyContent: 'center' },
  pillOn: { backgroundColor: colors.ink },
  pillOff: { borderWidth: 1.5, borderColor: colors.rule },
  pillText: { fontFamily: fonts.sansMedium, fontSize: 15, color: colors.ink },
  cat: { height: 40, paddingHorizontal: 14, borderRadius: 10, justifyContent: 'center', backgroundColor: colors.soft },
  catText: { fontFamily: fonts.sansMedium, fontSize: 14, color: colors.ink },
  note: { height: 52, borderBottomWidth: 1.5, borderBottomColor: colors.rule, fontFamily: fonts.sans, fontSize: 15, color: colors.ink, paddingHorizontal: 0 },
  error: { fontFamily: fonts.sans, fontSize: 14, color: colors.bad, paddingHorizontal: 20, paddingTop: 14 },
  bar: { flexDirection: 'row', gap: 10, paddingHorizontal: 20, paddingTop: 12, backgroundColor: colors.bg },
  deleteBtn: { width: 56, height: 56, borderRadius: 14, backgroundColor: colors.soft, alignItems: 'center', justifyContent: 'center' },
  save: { flex: 1, height: 56, borderRadius: 14, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontFamily: fonts.display, fontSize: 17, letterSpacing: -0.3, color: colors.ink },
});
