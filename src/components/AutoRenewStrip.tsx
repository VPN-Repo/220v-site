import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { apiGet, apiPost } from "@/lib/api";
import { autoRenewPeriodText, type AutoRenewState } from "@/lib/autoRenew";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

function formatDay(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
}

/** Cabinet strip: auto-renewal state and the off switch. Renders nothing while auto-renewal is off. */
const AutoRenewStrip = () => {
  const [state, setState] = useState<AutoRenewState | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const { data } = await apiGet<{ auto_renew?: AutoRenewState }>("/me/auto-renew");
    setState(data?.auto_renew ?? null);
  };

  useEffect(() => {
    void load();
  }, []);

  if (!state?.status) return null;

  const cancel = async () => {
    setBusy(true);
    try {
      const { error } = await apiPost("/me/auto-renew/cancel");
      if (error) throw error;
      toast.success("Автопродление отключено. Оплаченный срок остаётся.");
      setConfirmOpen(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Не получилось отключить автопродление");
    } finally {
      setBusy(false);
    }
  };

  const amount = typeof state.amount === "number" ? `${state.amount.toLocaleString("ru-RU")} ₽` : "";
  const period = autoRenewPeriodText(state.interval ?? "monthly", state.interval_count ?? 1);
  const next = formatDay(state.next_charge_at);

  let text: string;
  switch (state.status) {
    case "active":
      text = `Автопродление включено: ${amount} ${period}.${next ? ` Следующее списание ${next}.` : ""}`;
      break;
    case "past_due":
      text = "Не получилось списать оплату продления. Повторим попытку сами; проверьте, что на счёте хватает денег.";
      break;
    case "pending_agreement":
      text = "Автопродление ждёт подтверждения в приложении банка.";
      break;
    default:
      text = "Подключаем автопродление, это займёт пару минут.";
  }

  return (
    <section className="dash-autorenew">
      <RefreshCw className="dash-autorenew__icon h-5 w-5" aria-hidden="true" />
      <p className="dash-autorenew__text">{text}</p>
      <div className="dash-autorenew__actions">
        {state.status === "pending_agreement" && state.confirmation_url ? (
          <a className="dash-autorenew__btn" href={state.confirmation_url}>
            Подтвердить
          </a>
        ) : null}
        <button type="button" className="dash-autorenew__btn dash-autorenew__btn--ghost" onClick={() => setConfirmOpen(true)}>
          Отключить
        </button>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="dash-modal sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Отключить автопродление?</DialogTitle>
            <DialogDescription>
              Списаний больше не будет. Оплаченный срок сохранится, продлить можно будет вручную.
            </DialogDescription>
          </DialogHeader>
          <div className="dash-modal__stack dash-modal__actions">
            <button type="button" className="dash-modal-btn dash-modal-btn--primary" disabled={busy} onClick={() => void cancel()}>
              {busy ? "Отключаем..." : "Отключить"}
            </button>
            <button type="button" className="dash-modal-btn dash-modal-btn--ghost" disabled={busy} onClick={() => setConfirmOpen(false)}>
              Оставить
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
};

export default AutoRenewStrip;
