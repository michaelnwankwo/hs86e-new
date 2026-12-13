"use client";

/**
 * ManageTwoFactorModal — the "Manage two-factor" dialog from modal-375.png.
 *
 * The parent owns every piece of state and every API call (TOTP begin/confirm,
 * 2FA method switch, Termii SMS send/confirm) — this component is presentation
 * plus accessibility only, so the existing request contracts are untouched.
 *
 * Accessibility / behaviour:
 *   · role="dialog" aria-modal + aria-labelledby/aria-describedby
 *   · focus moves to the dialog on open, Tab is trapped inside it, and focus
 *     returns to the trigger element on close
 *   · Escape, the × button, the Done button and a backdrop click all close
 *   · page scroll is locked while open (reference-counted hook)
 *
 * Viewport behaviour: bottom sheet on phones (rounded-t-2xl, max-h-[90dvh]) and
 * a centred dialog from 640px up. The container scrolls, so on a short viewport
 * the header stays reachable and the Done footer is one scroll away — it is
 * never clipped.
 *
 * z-index: z-[75] — above the floating bottom dock (z-30), page modals (z-50),
 * the gallery lightbox (z-60), transfer modal (z-70) and the header/loader
 * (z-40 / z-50), but below toasts (z-[80]) so confirmations still surface.
 */

import { useCallback, useEffect, useId, useRef, type ReactNode } from "react";
import { Loader2, Lock, ShieldCheck, Smartphone, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useScrollLock } from "@/hooks/useScrollLock";

export type TwoFaOption = { value: "email" | "sms" | "totp"; label: string };

type ManageTwoFactorModalProps = {
  open: boolean;
  onClose: () => void;
  /** Closed element that should regain focus (usually the trigger button). */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /** Active method, or null when 2FA is off. */
  method: "email" | "sms" | "totp" | null;
  options: readonly TwoFaOption[];
  busy: boolean;
  error: string;
  done: boolean;
  doneMessage: string;
  /** TOTP enrolment payload — present only while a secret is pending. */
  totp: { secret: string | null; otpauth: string | null; code: string } | null;
  onTotpCodeChange: (code: string) => void;
  onTotpBegin: () => void;
  onTotpConfirm: () => void;
  onTotpCancel: () => void;
  onSelectMethod: (method: "email" | "sms" | "totp") => void;
  /** Proof of control asked for when switching the saved method to the app. */
  totpSwitch: { needed: boolean; code: string };
  onTotpSwitchCodeChange: (code: string) => void;
  onTotpSwitchConfirm: () => void;
  /** Phone verification sub-flow. */
  phone: {
    step: "idle" | "sent" | "code";
    localDigits: string;
    ready: boolean;
    verifiedAt: string | null;
    sent: boolean;
    challengeCode: string;
  };
  onPhoneChange: (value: string) => void;
  onPhoneCodeChange: (value: string) => void;
  onSendPhoneCode: () => void;
  onConfirmPhoneCode: () => void;
  onChangePhoneNumber: () => void;
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function SectionCard({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-gold/25 bg-[#0b0b0b] p-4">{children}</div>;
}

export function ManageTwoFactorModal({
  open,
  onClose,
  returnFocusRef,
  method,
  options,
  busy,
  error,
  done,
  doneMessage,
  totp,
  onTotpCodeChange,
  onTotpBegin,
  onTotpConfirm,
  onTotpCancel,
  onSelectMethod,
  totpSwitch,
  onTotpSwitchCodeChange,
  onTotpSwitchConfirm,
  phone,
  onPhoneChange,
  onPhoneCodeChange,
  onSendPhoneCode,
  onConfirmPhoneCode,
  onChangePhoneNumber,
}: ManageTwoFactorModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstFieldRef = useRef<HTMLButtonElement | null>(null);

  useScrollLock(open);

  const close = useCallback(() => {
    onClose();
    // Restore focus AFTER the dialog unmounts (next frame) so the browser does
    // not bounce focus back onto a hidden node.
    requestAnimationFrame(() => returnFocusRef?.current?.focus());
  }, [onClose, returnFocusRef]);

  // Escape closes; Tab is trapped inside the dialog.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const node = dialogRef.current;
      if (!node) return;
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  // Move focus into the dialog once it is mounted.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      (firstFieldRef.current ?? dialogRef.current)?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!open) return null;

  const totpPending = Boolean(totp?.secret && totp?.otpauth);

  return (
    <div className="fixed inset-0 z-[75] flex items-end justify-center sm:items-center">
      {/* Backdrop — a button so a tap/click anywhere closes the dialog. */}
      <button
        type="button"
        aria-label="Close dialog"
        tabIndex={-1}
        onClick={close}
        className="absolute inset-0 cursor-default bg-black/70 backdrop-blur-sm"
      />

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="relative flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-gold/25 bg-[#141414] shadow-[0_-10px_50px_rgba(0,0,0,0.6)] sm:max-h-[88dvh] sm:rounded-2xl sm:shadow-[0_24px_80px_-12px_rgba(0,0,0,0.85),0_0_0_1px_rgba(212,175,55,0.18)]"
      >
        {/* Header — fixed, never scrolls away */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gold/10 p-5 sm:p-6 sm:pb-4">
          <div className="min-w-0">
            <h2 id={titleId} className="font-display text-xl text-ink">
              Manage two-factor
            </h2>
            <p id={descriptionId} className="mt-1 text-sm leading-relaxed text-ink-muted">
              Choose how you confirm withdrawals and deposits.
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="-mr-1 -mt-1 shrink-0 rounded-full p-2 text-ink-muted transition-colors hover:bg-white/5 hover:text-ink"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-5 pt-4 sm:p-6 sm:pt-4">
          {/* ---------------------------------------------------------- */}
          {/* Section 1 — Two-factor method                              */}
          {/* ---------------------------------------------------------- */}
          <SectionCard>
            <p className="text-xs font-semibold uppercase tracking-wider text-gold">
              Two-factor method
            </p>

            <div role="group" aria-label="Two-factor method" className="mt-2.5 flex flex-wrap gap-2.5">
              {options.map((opt, index) => {
                const active = method === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={index === 0 ? firstFieldRef : undefined}
                    type="button"
                    onClick={() => onSelectMethod(opt.value)}
                    disabled={busy}
                    aria-pressed={active}
                    className={
                      active
                        ? "min-h-11 whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] transition-opacity disabled:opacity-40"
                        : "min-h-11 whitespace-nowrap rounded-xl border border-gold/30 px-4 py-2.5 text-sm font-semibold text-gold transition-colors hover:bg-gold/10 disabled:opacity-40"
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {!method && !totpPending && (
              <>
                <button
                  type="button"
                  onClick={onTotpBegin}
                  disabled={busy}
                  className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-gold/30 px-4 py-2.5 text-sm font-semibold text-gold transition-colors hover:bg-gold/10 disabled:opacity-40"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
                  ) : (
                    <Smartphone className="h-4 w-4 shrink-0" aria-hidden />
                  )}
                  {busy ? "Starting…" : "Set up app (TOTP)"}
                </button>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
                  Use an authenticator app for 6-digit codes.
                </p>
              </>
            )}

            {method === "totp" && !totpPending && (
              <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-ink-muted">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gold" aria-hidden />
                Authenticator app is your active second factor.
              </p>
            )}
          </SectionCard>

          {/* Proof for a method switch to the app — the seed already exists. */}
          {totpSwitch.needed && !totpPending && (
            <SectionCard>
              <p className="text-xs font-semibold uppercase tracking-wider text-gold">
                Confirm with your authenticator app
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                Enter the current 6-digit code to make the app your active method.
              </p>
              <input
                id="modal-totp-switch-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                value={totpSwitch.code}
                onChange={(e) => onTotpSwitchCodeChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="000000"
                aria-label="Authenticator app code"
                className="mt-3 min-h-11 w-full rounded-xl border border-gold/25 bg-[#111111] px-4 py-2.5 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
              />
              <button
                type="button"
                onClick={onTotpSwitchConfirm}
                disabled={busy || !/^\d{6}$/.test(totpSwitch.code)}
                className="mt-2.5 min-h-11 w-full whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40"
              >
                {busy ? "Checking…" : "Use the app"}
              </button>
            </SectionCard>
          )}

          {/* TOTP enrolment — only while a secret is pending */}
          {totpPending && totp && (
            <SectionCard>
              <p className="text-xs font-semibold uppercase tracking-wider text-gold">
                Scan with your authenticator app
              </p>
              <div className="mt-3 flex flex-col items-start gap-4 sm:flex-row">
                <div className="shrink-0 rounded-lg bg-[#0b0b0b] p-1">
                  <QRCodeSVG value={totp.otpauth as string} size={132} bgColor="#0b0b0b" fgColor="#e8c46a" />
                </div>
                <div className="w-full min-w-0 flex-1">
                  <p className="text-xs text-ink-muted">Or enter this key:</p>
                  <p className="mt-1 break-all font-mono text-sm text-ink">{totp.secret}</p>
                  <label
                    className="mt-3 block text-xs font-semibold uppercase tracking-wider text-gold"
                    htmlFor="modal-totp-code"
                  >
                    Enter the 6-digit code from your app
                  </label>
                  <input
                    id="modal-totp-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={totp.code}
                    onChange={(e) => onTotpCodeChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    placeholder="000000"
                    className="mt-2 min-h-11 w-full rounded-xl border border-gold/25 bg-[#111111] px-4 py-2.5 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
                  />
                  <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
                    <button
                      type="button"
                      onClick={onTotpConfirm}
                      disabled={busy || !/^\d{6}$/.test(totp.code)}
                      className="min-h-11 w-full whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40 sm:w-auto"
                    >
                      {busy ? "Checking…" : "Enable 2FA"}
                    </button>
                    <button
                      type="button"
                      onClick={onTotpCancel}
                      className="min-h-11 w-full whitespace-nowrap rounded-xl border border-gold/25 px-4 py-2.5 text-sm text-ink-muted transition-colors hover:text-ink sm:w-auto"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            </SectionCard>
          )}

          {/* ---------------------------------------------------------- */}
          {/* Section 2 — Phone verification                             */}
          {/* ---------------------------------------------------------- */}
          <SectionCard>
            <p className="text-xs font-semibold uppercase tracking-wider text-gold">
              Phone Verification
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
              {phone.verifiedAt
                ? `Verified ${new Date(phone.verifiedAt).toLocaleDateString()} — SMS 2FA is ready.`
                : "Add a Nigerian number to receive SMS 2FA codes"}
            </p>

            {phone.step === "code" ? (
              <div className="mt-3 space-y-2.5">
                <label
                  className="block text-xs font-semibold uppercase tracking-wider text-gold"
                  htmlFor="modal-phone-code"
                >
                  6-digit code
                </label>
                <input
                  id="modal-phone-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={phone.challengeCode}
                  onChange={(e) => onPhoneCodeChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="000000"
                  className="min-h-11 w-full rounded-xl border border-gold/25 bg-[#111111] px-4 py-2.5 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
                />
                <div className="flex flex-col gap-2.5 sm:flex-row">
                  <button
                    type="button"
                    onClick={onConfirmPhoneCode}
                    disabled={busy || !/^\d{6}$/.test(phone.challengeCode)}
                    className="min-h-11 w-full whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40 sm:w-auto"
                  >
                    {busy ? "Checking…" : "Verify phone"}
                  </button>
                  <button
                    type="button"
                    onClick={onChangePhoneNumber}
                    className="min-h-11 w-full whitespace-nowrap rounded-xl border border-gold/25 px-4 py-2.5 text-sm text-ink-muted transition-colors hover:text-ink sm:w-auto"
                  >
                    Change number
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
                <div className="flex min-h-11 min-w-0 flex-1 items-stretch overflow-hidden rounded-xl border border-gold/25 bg-[#111111] focus-within:border-gold/60">
                  <span className="flex shrink-0 items-center border-r border-gold/20 px-2.5 text-sm font-semibold text-gold sm:px-3">
                    +234
                  </span>
                  <input
                    type="tel"
                    inputMode="tel"
                    value={phone.localDigits}
                    onChange={(e) => onPhoneChange(e.target.value)}
                    placeholder="803 123 4567"
                    aria-label="Nigerian phone number"
                    className="min-h-11 min-w-0 flex-1 bg-transparent px-3 text-ink outline-none placeholder:text-ink-dim"
                  />
                </div>
                <button
                  type="button"
                  onClick={onSendPhoneCode}
                  disabled={busy || !phone.ready}
                  className="min-h-11 shrink-0 whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40"
                >
                  {busy ? "Sending…" : phone.sent ? "Send another code" : "Send code"}
                </button>
              </div>
            )}
          </SectionCard>

          {error && (
            <p
              role="alert"
              className="rounded-xl border border-danger-bright/30 bg-danger/10 px-4 py-3 text-sm text-danger-bright"
            >
              {error}
            </p>
          )}
          {done && !error && (
            <p
              role="status"
              className="flex items-start gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-400"
            >
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              {doneMessage}
            </p>
          )}
        </div>

        {/* Footer — fixed, always reachable */}
        <div className="shrink-0 border-t border-gold/10 bg-[#141414] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-6 sm:pt-4">
          <button
            type="button"
            onClick={close}
            className="min-h-11 w-full rounded-xl border border-gold/20 px-4 py-2.5 text-sm font-semibold text-ink-muted transition-colors hover:border-gold/40 hover:text-ink"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
