import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { colors, fonts, formatDate, type } from '../theme';
import { ActionBar, Caps, PrimaryAction } from '../components/kit';
import { Loading } from '../components/ui';
import { useToast } from '../components/Toast';
import { loadHaConfig, saveHaConfig, sendHaSummary } from '../integrations/homeAssistant';

const timeOf = (iso) => formatDate(iso, true);

/** Push monthly totals to a Home Assistant webhook. Off by default. */
export default function HomeAssistantScreen() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    loadHaConfig().then(setCfg).catch((e) => setError(e.message));
  }, []);

  if (!cfg) return error ? <Text style={styles.error}>{error}</Text> : <Loading />;
  const set = (patch) => { setError(''); setCfg((c) => ({ ...c, ...patch })); };

  const save = async (next = cfg) => {
    try {
      const saved = await saveHaConfig(next);
      setCfg((c) => ({ ...c, ...next, ...saved }));
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    }
  };

  const toggle = async (key, value) => {
    const next = { ...cfg, [key]: value };
    set({ [key]: value });
    if (!(await save(next))) set({ [key]: !value });
  };

  const sendNow = async () => {
    setBusy(true);
    if (await save()) {
      const last = await sendHaSummary();
      set({ last });
      if (last.ok) toast.success('Sent to Home Assistant.');
    }
    setBusy(false);
  };

  return (
    <KeyboardAvoidingView style={styles.screen} behavior="padding">
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40, gap: 22 }} keyboardShouldPersistTaps="handled">
        <Text style={type.bodySoft}>
          Kharcha sends this month’s totals to your Home Assistant after every change. Totals only: no notes, receipts or
          single purchases, unless you turn on “Include last entry”.
        </Text>

        <View style={styles.switchRow}>
          <Text style={styles.label}>Send to Home Assistant</Text>
          <Switch value={cfg.enabled} onValueChange={(v) => toggle('enabled', v)} trackColor={{ true: colors.ink }} thumbColor={colors.white} />
        </View>

        <View style={styles.field}>
          <Caps>Address</Caps>
          <TextInput
            value={cfg.address}
            onChangeText={(t) => set({ address: t })}
            onEndEditing={() => save()}
            placeholder="http://192.168.1.10:8123"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={styles.input}
          />
        </View>

        <View style={styles.field}>
          <Caps>Webhook ID</Caps>
          <TextInput
            value={cfg.webhookId}
            onChangeText={(t) => set({ webhookId: t })}
            onEndEditing={() => save()}
            placeholder="kharcha_summary"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            style={styles.input}
          />
          <Text style={styles.hint}>Kept in the phone’s secure storage. Anyone with it can post to this webhook.</Text>
        </View>

        <View style={styles.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.label}>Include last entry</Text>
            <Text style={styles.hint}>Adds the latest item, amount and list.</Text>
          </View>
          <Switch value={cfg.includeLast} onValueChange={(v) => toggle('includeLast', v)} trackColor={{ true: colors.ink }} thumbColor={colors.white} />
        </View>

        {error ? <Text style={styles.error}>{error}</Text> : null}
        {cfg.last ? (
          <Text style={[styles.status, { color: cfg.last.ok ? colors.good : colors.bad }]}>
            {cfg.last.ok ? 'Last sent' : 'Last try failed'} · {timeOf(cfg.last.at)}{cfg.last.ok ? '' : `\n${cfg.last.message}`}
          </Text>
        ) : <Text style={styles.status}>Not sent yet.</Text>}
      </ScrollView>
      <ActionBar>
        <PrimaryAction icon="paper-plane-outline" title={busy ? 'Sending…' : 'Send now'} onPress={sendNow} disabled={busy} />
      </ActionBar>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, justifyContent: 'space-between' },
  label: { fontFamily: fonts.sansMedium, fontSize: 16, color: colors.ink },
  field: { gap: 8 },
  input: { height: 52, borderBottomWidth: 1.5, borderBottomColor: colors.rule, fontFamily: fonts.mono, fontSize: 15, color: colors.ink, paddingHorizontal: 0 },
  hint: { fontFamily: fonts.sans, fontSize: 13, color: colors.inkSoft },
  error: { fontFamily: fonts.sans, fontSize: 14, color: colors.bad, padding: 0 },
  status: { fontFamily: fonts.sans, fontSize: 14, color: colors.inkSoft },
});
