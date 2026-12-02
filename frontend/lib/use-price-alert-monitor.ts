"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  fetchPriceAlerts,
  triggerPriceAlert,
  type PriceAlert,
} from "@/lib/api";
import { getMarketWsMux, type MuxHandle } from "@/lib/market-ws-mux";
import { subscribePriceAlertRefresh } from "@/lib/price-alert-sync";

export type TriggeredAlert = PriceAlert & { trigger_price?: number };

type Options = {
  enabled?: boolean;
  onTriggered?: (alert: TriggeredAlert) => void;
};

function crossed(
  prev: number,
  current: number,
  target: number,
  direction: string,
): boolean {
  if (direction === "above") return prev < target && current >= target;
  if (direction === "below") return prev > target && current <= target;
  return (
    (prev < target && current >= target) || (prev > target && current <= target)
  );
}

function directionLabel(direction: string) {
  if (direction === "above") return "rose above";
  if (direction === "below") return "fell below";
  return "crossed";
}

export function usePriceAlertMonitor({
  enabled = true,
  onTriggered,
}: Options = {}) {
  const [alerts, setAlerts] = useState<PriceAlert[]>([]);
  const alertsRef = useRef<PriceAlert[]>([]);
  const prevPrices = useRef<Record<string, number>>({});
  const onTriggeredRef = useRef(onTriggered);
  onTriggeredRef.current = onTriggered;

  const loadAlerts = useCallback(async () => {
    try {
      const list = await fetchPriceAlerts();
      alertsRef.current = list;
      setAlerts(list);
    } catch {
      alertsRef.current = [];
      setAlerts([]);
    }
  }, []);

  // NOTE: there is deliberately no second load loop here. This hook used to run
  // one, duplicating the 30s refresh in the effect below — two fetches of the
  // same list in the same second, every 30s, which is what showed up in the
  // backend log as the /api/price-alerts cadence. That effect already does the
  // initial load (before subscribing) and the periodic refresh, and it owns
  // updating the mux symbol set when alerts change.
  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let handle: MuxHandle | null = null;

    function syncSubscription() {
      if (!handle) return;
      const symbols = [...new Set(alertsRef.current.map((a) => a.symbol))];
      handle.setSymbols(symbols);
    }

    async function refreshAlerts() {
      await loadAlerts();
      if (!cancelled) syncSubscription();
    }

    function handleTrigger(alert: PriceAlert, current: number) {
      const payload: TriggeredAlert = { ...alert, trigger_price: current };
      onTriggeredRef.current?.(payload);

      if (
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        new Notification(`${alert.symbol} price alert`, {
          body: `${directionLabel(alert.direction)} ${alert.price.toFixed(2)} (now ${current.toFixed(2)})`,
        });
      }

      triggerPriceAlert(alert.id).catch(() => {});
      alertsRef.current = alertsRef.current.filter((a) => a.id !== alert.id);
      setAlerts([...alertsRef.current]);
    }

    function onPrice(symbol: string, price: number) {
      const prev = prevPrices.current[symbol];
      if (prev === undefined) {
        prevPrices.current[symbol] = price;
        return;
      }
      if (prev === price) return;

      for (const alert of alertsRef.current) {
        if (alert.symbol !== symbol) continue;
        if (crossed(prev, price, alert.price, alert.direction)) {
          handleTrigger(alert, price);
        }
      }
      prevPrices.current[symbol] = price;
    }

    loadAlerts().then(() => {
      if (cancelled) return;
      const symbols = [...new Set(alertsRef.current.map((a) => a.symbol))];
      handle = getMarketWsMux().subscribe({
        symbols,
        onQuotes: (quotes) => {
          for (const [sym, quote] of Object.entries(quotes)) {
            if (typeof quote.price === "number" && quote.price > 0) {
              onPrice(sym, quote.price);
            }
          }
        },
        onQuote: (sym, frame) => {
          if (typeof frame.price === "number" && frame.price > 0) {
            onPrice(sym, frame.price);
          }
        },
      });
    });

    const refresh = setInterval(() => {
      void refreshAlerts();
    }, 30_000);
    const unsubscribeRefresh = subscribePriceAlertRefresh(() => {
      void refreshAlerts();
    });

    return () => {
      cancelled = true;
      clearInterval(refresh);
      unsubscribeRefresh();
      handle?.unsubscribe();
    };
  }, [enabled, loadAlerts]);

  return { alerts, reload: loadAlerts };
}

export async function requestAlertNotifications() {
  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  const result = await Notification.requestPermission();
  return result === "granted";
}
