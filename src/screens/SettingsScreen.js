import React, { useCallback, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../context/AppContext';
import { usePro } from '../context/ProContext';
import { getDb } from '../db';
import { useBackupFlows } from '../backup/useBackupFlows';
import { useCurrency } from '../hooks/useMoney';
import { Caps } from '../components/kit';
import { ShareSheet } from '../components/ShareSheet';
import { colors, fonts, formatDate, type } from '../theme';
import { emit, EVENTS } from '../support/events';
import { expo } from '../../app.json';

export default function SettingsScreen() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { currency, monthStart, setMonthStart } = useApp();
  const [pickingDay, setPickingDay] = useState(false);
  const ccy = useCurrency();
  const { pro, manage } = usePro();
  const [lastBackup, setLastBackup] = useState(null);
  const [shareOpen, setShareOpen] = useState(false);

  const [haOn, setHaOn] = useState(false);
  const loadLastBackup = useCallback(() => {
    getDb().then((db) => db.settings.get('last_backup_at')).then(setLastBackup).catch(() => {});
    getDb().then((db) => db.settings.get('ha_enabled', false)).then((v) => setHaOn(!!v)).catch(() => {});
  }, []);
  useFocusEffect(loadLastBackup);
  const { startBackup, startRestore, exportCsv, ui } = useBackupFlows({ onBackedUp: loadLastBackup });

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={{ paddingBottom: 40 + insets.bottom }}>
        <Text style={[type.title, styles.title]}>Settings</Text>

        <Group title="Kharcha Pro">
          <Row title={pro ? 'Pro is active' : 'Get Kharcha Pro'} value={pro ? 'Manage' : 'Receipt scans'} onPress={() => (pro ? manage() : navigation.navigate('Paywall'))} last />
        </Group>

        <Group title="Your data">
          <Row title="Back up to a file" value={lastBackup ? `Last: ${formatDate(lastBackup)}` : 'Never'} warn={!lastBackup} onPress={startBackup} />
          <Row title="Restore from a file" onPress={startRestore} />
          <Row title="Export CSV" onPress={exportCsv} last />
        </Group>

        <Group title="Privacy & app">
          <Row title="Currency" value={`${currency} · ${ccy.symbol}`} onPress={() => navigation.navigate('CurrencyPicker', { isChange: true })} />
          <Row title="Month starts on" value={monthStart === 1 ? '1st (calendar)' : `${ordinal(monthStart)} (payday)`} onPress={() => setPickingDay(true)} />
          <Row title="Lists" onPress={() => navigation.navigate('ManageLists')} />
          <Row title="Categories" onPress={() => navigation.navigate('ManageCategories')} />
          <Row title="Home Assistant" value={haOn ? 'On' : 'Off'} onPress={() => navigation.navigate('HomeAssistant')} />
          <Row title="Share Kharcha" onPress={() => setShareOpen(true)} last />
        </Group>

        <View style={styles.foot}>
          <Ionicons name="lock-closed-outline" size={16} color={colors.inkSoft} />
          <Text style={styles.footText}>Encrypted on this phone. No account, no server.</Text>
        </View>
        <Text style={[styles.footText, { paddingHorizontal: 20, paddingTop: 6 }]}>Version {expo.version}</Text>
      </ScrollView>
      {ui}
      <ShareSheet visible={shareOpen} onClose={() => setShareOpen(false)} />
      <Modal visible={pickingDay} transparent animationType="slide" onRequestClose={() => setPickingDay(false)}>
        <Pressable style={styles.backdrop} onPress={() => setPickingDay(false)} />
        <View style={[styles.sheet, { paddingBottom: 20 + insets.bottom }]}>
          <Text style={[type.title, { fontSize: 22 }]}>Month starts on</Text>
          <Text style={[type.bodySoft, { paddingTop: 4, paddingBottom: 14 }]}>
            Pick the day you get paid. Home, lists, budgets and reports will run from that day to the day before it next month.
          </Text>
          <View style={styles.days}>
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
              <Pressable
                key={d}
                onPress={async () => {
                  await setMonthStart(d);
                  emit(EVENTS.ENTRIES_CHANGED);
                  setPickingDay(false);
                }}
                style={[styles.day, d === monthStart && styles.dayOn]}
                accessibilityRole="button"
                accessibilityState={{ selected: d === monthStart }}
                accessibilityLabel={`Day ${d}`}
              >
                <Text style={[styles.dayText, d === monthStart && { color: colors.white }]}>{d}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      </Modal>
    </View>
  );
}

function Group({ title, children }) {
  return (
    <View style={styles.group}>
      <Caps style={{ paddingBottom: 4 }}>{title}</Caps>
      {children}
    </View>
  );
}

function Row({ title, value, onPress, last, warn }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.row, !last && styles.rule, pressed && { opacity: 0.6 }]}
    >
      <Text style={styles.rowTitle}>{title}</Text>
      {value ? <Text style={[styles.rowValue, warn && { color: colors.bad }]}>{value}</Text> : null}
      <Ionicons name="chevron-forward" size={16} color={colors.muted} />
    </Pressable>
  );
}

const ordinal = (n) => `${n}${[, 'st', 'nd', 'rd'][(n % 100 >> 3) ^ 1 && n % 10] || 'th'}`;

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { backgroundColor: colors.bg, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20 },
  days: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  day: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.soft, alignItems: 'center', justifyContent: 'center' },
  dayOn: { backgroundColor: colors.ink },
  dayText: { fontFamily: fonts.mono, fontSize: 15, color: colors.ink },
  screen: { flex: 1, backgroundColor: colors.bg },
  title: { paddingHorizontal: 20, paddingTop: 4, paddingBottom: 20 },
  group: { paddingHorizontal: 20, paddingBottom: 20 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, height: 56 },
  rule: { borderBottomWidth: 1, borderBottomColor: colors.rule },
  rowTitle: { flex: 1, fontFamily: fonts.sansMedium, fontSize: 16, color: colors.ink },
  rowValue: { fontFamily: fonts.sans, fontSize: 14, color: colors.inkSoft },
  foot: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 20, paddingTop: 8 },
  footText: { fontFamily: fonts.sans, fontSize: 13, color: colors.inkSoft },
});
