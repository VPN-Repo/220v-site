import { useEffect, useState } from "react";

import { apiGet } from "@/lib/api";
import type { BillingPaymentMethod } from "@/lib/paymentMethods";

/** Auto-renewal runs through a Cashera SBP subscription, so only Cashera methods offer it. */
export function autoRenewMethod(methods: BillingPaymentMethod[]): BillingPaymentMethod | null {
  const cashera = methods.filter((m) => m.provider === "cashera");
  return cashera.find((m) => m.type === "sbp") ?? cashera[0] ?? null;
}

/** "каждый месяц", "каждые 6 месяцев", "каждый год" for a Cashera period or a tariff length in months. */
export function autoRenewPeriodText(interval: string, count: number): string {
  if (interval === "yearly") {
    return count === 1 ? "каждый год" : `каждые ${count} ${count < 5 ? "года" : "лет"}`;
  }
  if (count <= 1) return "каждый месяц";
  if (count === 12) return "каждый год";
  return `каждые ${count} ${count < 5 ? "месяца" : "месяцев"}`;
}

export type AutoRenewState = {
  enabled: boolean;
  status?: string;
  amount?: number | null;
  interval?: string;
  interval_count?: number;
  next_charge_at?: string | null;
  confirmation_url?: string | null;
};

/** True while auto-renewal is already on: then the box is hidden (RMW would refuse with 409). */
export function useAutoRenewEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let alive = true;
    void apiGet<{ auto_renew?: { enabled?: boolean } }>("/me/auto-renew").then(({ data }) => {
      if (alive) setEnabled(Boolean(data?.auto_renew?.enabled));
    });
    return () => {
      alive = false;
    };
  }, []);
  return enabled;
}
