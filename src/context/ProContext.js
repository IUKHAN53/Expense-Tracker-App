import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import {
  deepLinkToSubscriptions, endConnection, fetchProducts, finishTransaction, getAvailablePurchases, initConnection,
  purchaseErrorListener, purchaseUpdatedListener, requestPurchase,
} from 'expo-iap';
import { withinGrace, withTimeout } from '../support/proState';

export const PRO_SKU = 'kharcha_pro';
const SAVED_KEY = 'pro_saved'; // { token, at }: last time Play confirmed Pro, so it survives offline launches
const PLAY_TIMEOUT_MS = 15000;
const UNREACHABLE = 'Couldn’t reach Google Play. Check your internet and try again.';

const ProContext = createContext({ pro: false, token: null, plans: [], ready: false, loaded: false });

const isPro = (p) => p?.productId === PRO_SKU && p.purchaseState === 'purchased';
const isPending = (p) => p?.productId === PRO_SKU && p.purchaseState === 'pending';

// Unacknowledged subscriptions are refunded by Play (after 3 days; minutes for test cards).
const acknowledge = (purchase) => (purchase.isAcknowledgedAndroid
  ? Promise.resolve()
  : finishTransaction({ purchase, isConsumable: false }).catch(() => {}));

/** One entry per base plan: the trial offer if Play says the user is eligible, else the plain plan. */
function toPlans(product) {
  const byPlan = new Map();
  for (const o of product?.subscriptionOffers || []) {
    const phases = o.pricingPhasesAndroid?.pricingPhaseList || [];
    const recurring = phases.at(-1);
    if (!o.offerTokenAndroid || !recurring) continue;
    const trial = phases.length > 1 && phases[0].priceAmountMicros === '0';
    const plan = {
      id: o.basePlanIdAndroid || o.id,
      offerToken: o.offerTokenAndroid,
      price: recurring.formattedPrice,
      period: recurring.billingPeriod, // ISO 8601: P1M, P1Y
      trialDays: trial ? Number(phases[0].billingPeriod.match(/P(\d+)D/)?.[1] || 7) : 0,
    };
    const prev = byPlan.get(plan.id);
    if (!prev || plan.trialDays > prev.trialDays) byPlan.set(plan.id, plan);
  }
  // Yearly first: it's the better deal.
  return [...byPlan.values()].sort((a, b) => (b.period === 'P1Y') - (a.period === 'P1Y'));
}

/**
 * Kharcha Pro via Google Play Billing. The purchase token is passed to the
 * scan server, which verifies it with Google; this context only drives the UI.
 */
export function ProProvider({ children }) {
  const [state, setState] = useState({ pro: false, pending: false, token: null, plans: [], ready: false, loaded: false, error: null });
  const waiters = useRef([]);
  const grants = useRef(0); // bumps on every grant, so a slower refresh can't undo a fresh purchase

  const saved = useRef(null);
  const connection = useRef(null);

  const remember = useCallback((value) => {
    saved.current = value;
    (value ? SecureStore.setItemAsync(SAVED_KEY, JSON.stringify(value)) : SecureStore.deleteItemAsync(SAVED_KEY)).catch(() => {});
  }, []);

  /** Connects to Play once; a failed attempt is forgotten so the next call tries again. */
  const connect = useCallback(() => {
    if (!connection.current) {
      const attempt = initConnection();
      connection.current = attempt;
      attempt.catch(() => { if (connection.current === attempt) connection.current = null; });
    }
    return connection.current;
  }, []);

  const grant = useCallback((purchase) => {
    grants.current += 1;
    if (purchase.purchaseToken) remember({ token: purchase.purchaseToken, at: Date.now() });
    setState((s) => ({ ...s, pro: true, pending: false, token: purchase.purchaseToken ?? s.token }));
    waiters.current.splice(0).forEach((w) => w.resolve(true));
  }, [remember]);

  /**
   * Re-reads what Play says this Google account owns. Also catches purchases the listener missed.
   * Resolves true (owned), false (not owned) or null (couldn't ask Play; Pro is left as it was).
   * strict: the server already said this isn't Pro, so don't fall back on the remembered subscription.
   */
  const refresh = useCallback(async ({ strict = false } = {}) => {
    try {
      const seen = grants.current;
      const all = await withTimeout(connect().then(() => getAvailablePurchases()), PLAY_TIMEOUT_MS);
      const owned = all.find(isPro);
      if (owned) {
        grant(owned); // first: acknowledging needs the network and can be slow
        acknowledge(owned);
      } else if (seen === grants.current && !strict && withinGrace(saved.current)) {
        return null;
      } else if (seen === grants.current) {
        remember(null);
        setState((s) => ({ ...s, pro: false, token: null, pending: all.some(isPending) }));
      }
      return !!owned;
    } catch {
      connection.current = null; // may have dropped: reconnect next time
      return null;
    }
  }, [connect, grant, remember]);

  /** Loads prices for the paywall. Safe to call again after a failure. */
  const loadPlans = useCallback(async () => {
    setState((s) => ({ ...s, ready: s.plans.length > 0, error: null }));
    try {
      const products = await withTimeout(connect().then(() => fetchProducts({ skus: [PRO_SKU], type: 'subs' })), PLAY_TIMEOUT_MS);
      setState((s) => ({ ...s, plans: toPlans(products?.[0]), ready: true }));
    } catch {
      setState((s) => ({ ...s, ready: true, error: s.plans.length ? null : UNREACHABLE }));
    }
  }, [connect]);

  useEffect(() => {
    const subs = [
      purchaseUpdatedListener(async (purchase) => {
        if (isPending(purchase)) {
          // Slow/declined-later payment methods: Play sends 'purchased' later (or we find it on refresh).
          setState((s) => ({ ...s, pending: true }));
          waiters.current.splice(0).forEach((w) => w.resolve('pending'));
          return;
        }
        if (!isPro(purchase)) return;
        grant(purchase);
        acknowledge(purchase);
      }),
      purchaseErrorListener(async (err) => {
        // Already subscribed on this Google account (e.g. monthly while picking yearly): just turn Pro on.
        if (err.code === 'already-owned' && (await refresh())) return;
        waiters.current.splice(0).forEach((w) => (err.code === 'user-cancelled' ? w.resolve(false) : w.reject(err)));
      }),
      // Back from Play / the background: pick up finished, pending or expired subscriptions.
      AppState.addEventListener('change', (st) => { if (st === 'active') refresh(); }),
    ];
    (async () => {
      try {
        const last = JSON.parse(await SecureStore.getItemAsync(SAVED_KEY));
        // A purchase or refresh that finished first is newer than what was saved.
        if (last?.token && !grants.current) {
          saved.current = last;
          setState((s) => ({ ...s, pro: true, token: last.token }));
        }
      } catch { /* unreadable: Play is asked below anyway */ }
      setState((s) => ({ ...s, loaded: true }));
      await refresh();
      await loadPlans();
    })();
    return () => {
      connection.current = null;
      subs.forEach((s) => s.remove());
      endConnection().catch(() => {});
    };
  }, [refresh, loadPlans]);

  /** Opens Play's purchase sheet. Resolves true when bought, false when cancelled. */
  const buy = useCallback((plan) => new Promise((resolve, reject) => {
    waiters.current.push({ resolve, reject });
    requestPurchase({
      type: 'subs',
      request: { google: { skus: [PRO_SKU], subscriptionOffers: [{ sku: PRO_SKU, offerToken: plan.offerToken }] } },
    }).catch((e) => {
      waiters.current = waiters.current.filter((w) => w.resolve !== resolve);
      reject(e);
    });
  }), []);

  return (
    <ProContext.Provider value={{ ...state, buy, restore: refresh, loadPlans, manage: () => deepLinkToSubscriptions({ skuAndroid: PRO_SKU, packageNameAndroid: 'com.iukhan.kharcha' }).catch(() => {}) }}>
      {children}
    </ProContext.Provider>
  );
}

export const usePro = () => useContext(ProContext);
