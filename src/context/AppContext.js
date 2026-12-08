import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getDb } from '../db';
import { setMonthStartDay } from '../db/month';
import { startHomeAssistantSync } from '../integrations/homeAssistant';

const AppContext = createContext(null);

/**
 * Replaces the old AuthContext: no accounts any more. Opens the encrypted
 * database once at startup and holds the few app-wide settings.
 */
export function AppProvider({ children }) {
  const [ready, setReady] = useState(false);
  const [dbError, setDbError] = useState(null);
  const [currency, setCurrencyState] = useState(null);
  const [monthStart, setMonthStartState] = useState(1);

  const boot = useCallback(async () => {
    setDbError(null);
    try {
      const db = await getDb();
      setCurrencyState(await db.settings.get('currency'));
      // Month cycles start on this day everywhere (payday); 1 = calendar months.
      const day = Number(await db.settings.get('month_start_day')) || 1;
      setMonthStartDay(day);
      setMonthStartState(day);
    } catch (e) {
      setDbError(e);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    boot();
  }, [boot]);

  // Home Assistant push (does nothing unless switched on in Settings).
  useEffect(() => (ready && !dbError ? startHomeAssistantSync() : undefined), [ready, dbError]);

  const setCurrency = async (code) => {
    const db = await getDb();
    await db.settings.set('currency', code);
    setCurrencyState(code);
  };

  const setMonthStart = async (day) => {
    const db = await getDb();
    await db.settings.set('month_start_day', String(day));
    setMonthStartDay(day);
    setMonthStartState(day);
  };

  return (
    <AppContext.Provider value={{ ready, dbError, retry: boot, currency, setCurrency, monthStart, setMonthStart }}>
      {children}
    </AppContext.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>.');
  return ctx;
}
