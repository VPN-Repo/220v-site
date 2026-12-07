import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { apiGet, apiPost } from "@/lib/api";
import type { BillingPaymentMethod } from "@/lib/paymentMethods";
import { isPromoUnsupportedMethod, promoCheckoutFields } from "@/lib/promo";
import { usePromo } from "@/hooks/usePromo";
import PromoCheckoutNotice from "@/components/PromoCheckoutNotice";
import DashboardSidebar from "@/components/DashboardSidebar";
import { useDashboardSidebarItems } from "@/hooks/useDashboardSidebarItems";
import LandingShell from "@/pages/landing/LandingShell";
import LandingFooter from "@/pages/landing/LandingFooter";
import { isActivePaidSubscription, subscriptionMsLeft } from "@/lib/lteTraffic";
import { track } from "@/lib/funnel";
import { autoRenewMethod, autoRenewPeriodText, useAutoRenewEnabled } from "@/lib/autoRenew";

type BillingMeta = {
  payments?: BillingPaymentMethod[];
  products?: { product_key: string; price: number | null; auto_renew?: boolean }[];
};

const TARIFF_PRODUCT_KEY: Record<number, string> = {
  1: "sub_1m",
  6: "sub_6m",
  12: "sub_12m",
};

const MONTHS_LABEL: Record<number, string> = {
  1: "1 месяц",
  6: "6 месяцев",
  12: "1 год",
};

const DEFAULT_PAYMENTS: BillingPaymentMethod[] = [
  { id: 2, type: "sbp", label: "СБП (QR-код)" },
  { id: 11, type: "card", label: "Оплата картой" },
  { id: 13, type: "crypto", label: "Криптовалюта" },
];

const TariffPay = () => {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const months = Number(params.get("months") ?? "");
  const productKey = TARIFF_PRODUCT_KEY[months];

  const {
    email,
    items,
    handleLogout,
    userUuid,
    userLoading,
    userError,
    user,
  } = useDashboardSidebarItems();

  const [billingMeta, setBillingMeta] = useState<BillingMeta | null>(null);
  const [billingLoading, setBillingLoading] = useState(true);
  const [billingError, setBillingError] = useState<string | null>(null);
  const [paymentLoading, setPaymentLoading] = useState<number | null>(null);
  const [autoRenew, setAutoRenew] = useState(false);
  // Cashera SBP opens its own step: pay once or with auto-renewal.
  const [sbpStep, setSbpStep] = useState(false);
  const autoRenewEnabled = useAutoRenewEnabled();
  const { activePromo, refreshActivePromo } = usePromo();
  useEffect(() => {
    if (!productKey) {
      navigate("/tariff", { replace: true });
    }
  }, [productKey, navigate]);

  useEffect(() => {
    if (!productKey) return;
    let cancelled = false;
    setBillingLoading(true);
    setBillingError(null);
    (async () => {
      try {
        const { data, error } = await apiGet<BillingMeta>("/billing/meta");
        if (cancelled) return;
        if (error) {
          setBillingError(error.message ?? "Не удалось загрузить тарифы");
          return;
        }
        if (data && typeof data === "object") {
          setBillingMeta(data);
        }
      } catch (err) {
        if (!cancelled) {
          setBillingError(
            err instanceof Error ? err.message : "Ошибка загрузки данных",
          );
        }
      } finally {
        if (!cancelled) setBillingLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [productKey]);

  const paymentMethods = billingMeta?.payments?.length ? billingMeta.payments : DEFAULT_PAYMENTS;

  const product = useMemo(
    () => billingMeta?.products?.find((p) => p.product_key === productKey),
    [billingMeta, productKey],
  );
  const price = typeof product?.price === "number" ? product.price : null;
  // The choice appears after SBP is picked, only while SBP goes through Cashera and RMW says the tariff can renew.
  const renewMethod = billingMeta?.payments?.length ? autoRenewMethod(billingMeta.payments) : null;
  const canAutoRenew = Boolean(renewMethod && product?.auto_renew && price != null && !autoRenewEnabled);
  const autoRenewOn = canAutoRenew && autoRenew && !activePromo;

  const handlePayment = async (paymentMethod: number, withAutoRenew = false) => {
    if (!userUuid || !productKey) return;
    setPaymentLoading(paymentMethod);
    try {
      track("checkout_click");
      const { data, error: fnError } = await apiPost<{ payment_url?: string }>("/checkout", {
        product_key: productKey,
        payment_method: paymentMethod,
        ...(withAutoRenew ? { auto_renew: true, auto_renew_consent: true } : promoCheckoutFields(activePromo)),
      });
      if (fnError) throw fnError;
      const paymentUrl =
        data &&
        typeof data === "object" &&
        "payment_url" in data &&
        typeof (data as { payment_url: unknown }).payment_url === "string"
          ? (data as { payment_url: string }).payment_url
          : "";
      if (paymentUrl) {
        window.location.href = paymentUrl;
      } else {
        toast.error("Не удалось получить ссылку на оплату");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Ошибка при создании платежа";
      toast.error(message);
    } finally {
      setPaymentLoading(null);
      // A refused or consumed discount must disappear from the screen.
      await refreshActivePromo();
    }
  };

  const handlePaymentMethodClick = (method: BillingPaymentMethod) => {
    if (isPromoUnsupportedMethod(method, activePromo)) {
      toast.error("С промокодом этот способ оплаты недоступен");
      return;
    }
    void handlePayment(method.id);
  };

  const loading = userLoading || billingLoading;
  const error = userError ?? billingError;
  const isRenewal = !userLoading && !userError && isActivePaidSubscription(user, subscriptionMsLeft(user));

  return (
    <LandingShell className="landing-root--with-sidebar">
      <DashboardSidebar items={items} onLogout={handleLogout} email={email || undefined} />

      <main>
        <section className="price-page">
          <div className="container">
            <div className="price-page__head">
              <h1 className="price-page__title">{isRenewal ? "Продление подписки" : "Оплата тарифа"}</h1>
              <p className="price-page__subtitle">
                {productKey
                  ? `Подписка на ${MONTHS_LABEL[months]}${
                      price != null ? ` — ${price.toLocaleString("ru-RU")} ₽` : ""
                    }${isRenewal ? ". Месяцы прибавятся к вашей текущей подписке" : ""}`
                  : "Тариф не выбран"}
              </p>
            </div>

            <div className="pay-page">
              <button
                type="button"
                className="pay-page__back"
                onClick={() => navigate("/tariff")}
              >
                ← К выбору тарифа
              </button>

              <div className="pay-page__card">
                {loading ? (
                  <div className="pay-page__loading">
                    <Loader2 className="pay-page__spinner" aria-label="Загрузка" />
                  </div>
                ) : error ? (
                  <div className="pay-page__error">
                    <p>{error}</p>
                    <button
                      type="button"
                      className="btn btn--ghost btn--wide"
                      onClick={() => navigate("/tariff")}
                    >
                      Вернуться к тарифам
                    </button>
                  </div>
                ) : (
                  <>
                    <PromoCheckoutNotice promo={activePromo} />
                    {sbpStep && renewMethod && canAutoRenew && !activePromo && price != null ? (
                      <>
                        <span className="plan__eyebrow">Оплата по СБП</span>
                        <div className="pay-page__autorenew">
                          <label className="pay-page__autorenew-check">
                            <input
                              type="checkbox"
                              checked={autoRenewOn}
                              disabled={Boolean(activePromo) || paymentLoading !== null}
                              onChange={(e) => setAutoRenew(e.target.checked)}
                            />
                            <span>
                              Продлевать автоматически: {price.toLocaleString("ru-RU")} ₽{" "}
                              {autoRenewPeriodText("monthly", months)}, пока вы не отключите. Согласен с{" "}
                              <Link to="/terms" target="_blank" rel="noopener noreferrer">
                                условиями автоплатежа
                              </Link>
                              .
                            </span>
                          </label>
                          <p className="pay-page__autorenew-note">
                            {activePromo
                              ? "С промокодом автопродление не подключается."
                              : `Первое списание сейчас, дальше ${autoRenewPeriodText("monthly", months)}. Отключить можно в личном кабинете в один клик.`}
                          </p>
                        </div>
                        <div className="pay-page__methods">
                          <button
                            type="button"
                            className="btn btn--ghost btn--wide pay-page__method"
                            disabled={paymentLoading !== null || !userUuid}
                            onClick={() => void handlePayment(renewMethod.id, autoRenewOn)}
                          >
                            {paymentLoading === renewMethod.id ? (
                              <Loader2 className="pay-page__spinner pay-page__spinner--sm" aria-label="Загрузка" />
                            ) : autoRenewOn ? (
                              `Оплатить ${price.toLocaleString("ru-RU")} ₽ с автопродлением`
                            ) : (
                              `Оплатить ${price.toLocaleString("ru-RU")} ₽`
                            )}
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--wide"
                            disabled={paymentLoading !== null}
                            onClick={() => setSbpStep(false)}
                          >
                            Другой способ оплаты
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <span className="plan__eyebrow">Способ оплаты</span>
                        <div className="pay-page__methods">
                          {paymentMethods.map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              className="btn btn--ghost btn--wide pay-page__method"
                              disabled={paymentLoading !== null || !userUuid || isPromoUnsupportedMethod(m, activePromo)}
                              onClick={() =>
                                canAutoRenew && !activePromo && renewMethod?.id === m.id ? setSbpStep(true) : handlePaymentMethodClick(m)
                              }
                            >
                              {paymentLoading === m.id ? (
                                <Loader2 className="pay-page__spinner pay-page__spinner--sm" aria-label="Загрузка" />
                              ) : (
                                <>
                                  {m.label}
                                  {isPromoUnsupportedMethod(m, activePromo) ? (
                                    <span className="pay-page__method-note">· не работает с промокодом</span>
                                  ) : null}
                                </>
                              )}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />

    </LandingShell>
  );
};

export default TariffPay;
