"use client";

import { useEffect } from "react";

import type { ServerNotification } from "@/lib/api";
import { getMarketWsMux } from "@/lib/market-ws-mux";
import {
  isPriceAlertsChangedMessage,
  requestPriceAlertRefresh,
} from "@/lib/price-alert-sync";
import { requestAlertNotifications } from "@/lib/use-price-alert-monitor";

import {
  mapServerNotification,
  useNotificationStore,
} from "./use-notification-store";

type NotificationWsMessage = ServerNotification & { type: "notification" };

type NotificationUpdateWsMessage = {
  type: "notification_update";
  id: string;
  read: boolean;
  dismissed?: boolean;
};

function isNotificationMessage(
  msg: Record<string, unknown>,
): msg is NotificationWsMessage {
  return (
    msg.type === "notification" &&
    typeof msg.id === "string" &&
    typeof msg.kind === "string" &&
    typeof msg.title === "string" &&
    typeof msg.body === "string" &&
    typeof msg.created_at === "string"
  );
}

function isNotificationUpdateMessage(
  msg: Record<string, unknown>,
): msg is NotificationUpdateWsMessage {
  return (
    msg.type === "notification_update" &&
    typeof msg.id === "string" &&
    typeof msg.read === "boolean"
  );
}

export function useNotificationStream({
  enabled = true,
}: { enabled?: boolean } = {}) {
  useEffect(() => {
    if (!enabled) return;

    void requestAlertNotifications();

    const catchUpIfVisible = () => {
      if (document.visibilityState === "visible") requestPriceAlertRefresh();
    };
    document.addEventListener("visibilitychange", catchUpIfVisible);
    window.addEventListener("focus", catchUpIfVisible);

    const handle = getMarketWsMux().subscribe({
      onMessage: (msg) => {
        if (isPriceAlertsChangedMessage(msg)) {
          requestPriceAlertRefresh();
          return;
        }

        if (isNotificationMessage(msg)) {
          useNotificationStore
            .getState()
            .addNotification(mapServerNotification(msg));
          return;
        }

        if (isNotificationUpdateMessage(msg)) {
          useNotificationStore.getState().applyUpdate(msg.id, {
            read: msg.read,
            dismissed: msg.dismissed,
          });
        }
      },
      onOpen: () => {
        // Reconcile anything committed while this client was disconnected.
        requestPriceAlertRefresh();
      },
    });

    return () => {
      document.removeEventListener("visibilitychange", catchUpIfVisible);
      window.removeEventListener("focus", catchUpIfVisible);
      handle.unsubscribe();
    };
  }, [enabled]);
}
