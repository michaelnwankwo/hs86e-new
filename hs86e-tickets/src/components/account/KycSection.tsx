"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck, Smartphone, Loader2, BadgeCheck, Check, Lock } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

type KycStatus = "unverified" | "pending" | "verified" | "rejected";

type KycState = {
  ok: boolean;
  kycStatus: KycStatus;
  kycVerifiedAt: string | null;
  phoneE164: string | null;
  phoneVerifiedAt: string | null;
  twoFaMethod: "totp" | "sms" | "email" | null;
  require2faOnDeposits: boolean;
  hasTotpSecret: boolean;
};

const LABEL: Record<KycStatus, string> = {
  unverified: "Not verified",
  pending: "Under review",
  verified: "Verified",
  rejected: "Action needed",
};

/** Two-factor methods offered in the method pill group (spec order). */
const TWO_FA_OPTIONS = [
  { value: "email", label: "Email (Default)" },
  { value: "sms", label: "SMS (Phone)" },
  { value: "totp", label: "App (TOTP)" },
] as const;

const NG_PREFIX = "+234";

/** Strip the Nigerian trunk 0 and keep at most the 10 significant digits. */
function localDigits(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("234")) digits = digits.slice(3);
  if (digits.startsWith("0")) digits = digits.slice(1);
  return digits.slice(0, 10);
}

export function KycSection() {
  const [state, setState] = useState<KycState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [otpauth, setOtpauth] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  /** True while a KYC submission is in flight. */
  const [submitting, setSubmitting] = useState(false);
  /** Phone verification flow state. */
  const [phone, setPhone] = useState("");
  const [phoneStep, setPhoneStep] = useState<"idle" | "sent" | "code">("idle");
  const [phoneChallengeId, setPhoneChallengeId] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [phoneSent, setPhoneSent] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/account/kyc", { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.ok) setState(body as KycState);
    } catch {
      /* keep previous state; next load retries */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function begin() {
    setError("");
    setDone(false);
    setBusy(true);
    try {
      const res = await fetch("/api/account/totp/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "begin" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body.error === "already_enabled") {
          setError("2FA is already enabled.");
        } else if (body.error === "totp_not_configured") {
          setError("App-based 2FA is not available on this account yet. Contact support if this keeps happening.");
        } else {
          setError("Could not start setup. Try again, or contact support if it persists.");
        }
        return;
      }
      setSecret(body.secret as string);
      setOtpauth(body.otpauth as string);
    } catch {
      setError("Could not start setup. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submitId() {
    setError("");
    setSubmitting(true);
    try {
      const res = await fetch("/api/account/kyc/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentType: "other" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          res.status === 401
            ? "Your session expired. Sign in again, then try once more."
            : "Could not submit KYC. Please try again.",
        );
        return;
      }
      setDone(true);
      await load();
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function confirm() {
    if (!/^\d{6}$/.test(code)) return;
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/account/totp/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "confirm", code }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          body.error === "invalid_code"
            ? "That code did not match. Try the current 6-digit code."
            : "Could not enable 2FA. Try again.",
        );
        return;
      }
      setSecret(null);
      setOtpauth(null);
      setCode("");
      setDone(true);
      await load();
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function switchMethod(method: "totp" | "sms" | "email") {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/account/2fa/method", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // email needs no code; sms/totp require a verified challenge which the
        // phone/TOTP flows have already confirmed server-side.
        body: JSON.stringify({ method }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          body.error === "phone_challenge_required"
            ? "Verify your phone number before choosing SMS."
            : body.error === "totp_challenge_required"
              ? "Confirm your app code before choosing the authenticator app."
              : body.error === "kyc_pending"
                ? "Your ID is still under review."
                : "Could not change the 2FA method. Try again.",
        );
        return;
      }
      setDone(true);
      await load();
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function sendPhoneCode() {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/account/phone/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Send the fully-qualified number: the local field holds 10 digits.
        body: JSON.stringify({ action: "send", phone: `${NG_PREFIX}${localDigits(phone)}` }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          body.error === "resend_cooldown"
            ? "Please wait a minute before requesting another code."
            : body.error === "sms_rate_limit" || body.error === "sms_daily_limit"
              ? "Too many codes sent. Please try again later."
              : body.error === "invalid_phone"
                ? "Enter a valid Nigerian phone number."
                : body.error === "termii_not_configured"
                  ? "SMS verification is not enabled yet. Use email verification for now."
                  : "Could not send the code. Try again.",
        );
        return;
      }
      setPhoneSent(true);
      setPhoneChallengeId(body.challengeId as string);
      setPhoneStep("code");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmPhoneCode() {
    if (!/^\d{6}$/.test(phoneCode)) return;
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/account/phone/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "confirm",
          phone: `${NG_PREFIX}${localDigits(phone)}`,
          challengeId: phoneChallengeId,
          code: phoneCode,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          body.error === "invalid_code"
            ? "That code did not match. Try the current code."
            : body.error === "too_many_attempts"
              ? "Too many attempts. Request a new code."
              : "Could not verify the code. Try again.",
        );
        return;
      }
      setPhone("");
      setPhoneSent(false);
      setPhoneStep("idle");
      setDone(true);
      await load();
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="rounded-2xl border border-gold/20 bg-[#111111]/85 p-5 sm:p-6">
        <p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Identity &amp; 2FA</p>
        <div className="mt-3 flex items-center gap-2 text-sm text-ink-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
        </div>
      </section>
    );
  }

  if (!state) return null;

  const needsKyc = state.kycStatus !== "verified";
  const phoneDigits = localDigits(phone);
  const phoneReady = phoneDigits.length === 10;

  return (
    <section className="rounded-2xl border border-gold/20 bg-[#111111]/85 p-4 sm:p-6">
      {/* ---------------------------------------------------------------- */}
      {/* Panel header                                                     */}
      {/* ---------------------------------------------------------------- */}
      <div className="flex items-start gap-3">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-gold" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-lg text-ink">Identity &amp; two-factor</h2>
          <p className="mt-1 text-sm leading-relaxed text-ink-muted">
            A verified ID and 2FA protect every withdrawal. You can verify with an email code right
            away — no QR code needed.
          </p>
        </div>
      </div>

      {/* ================================================================ */}
      {/* TOP ZONE — status list (7 cols) + Verify ID callout (5 cols)      */}
      {/* ================================================================ */}
      <div className="mt-4 grid grid-cols-1 items-center gap-4 lg:grid-cols-12">
        <div className="space-y-3 lg:col-span-7">
          <dl className="divide-y divide-gold/10">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
              <dt className="text-sm text-ink-muted">ID verification</dt>
              <dd className="flex items-center gap-2">
                <span
                  className={
                    state.kycStatus === "verified"
                      ? "text-sm font-semibold text-emerald-400"
                      : state.kycStatus === "rejected"
                        ? "text-sm font-semibold text-danger-bright"
                        : "text-sm font-semibold text-gold"
                  }
                >
                  {LABEL[state.kycStatus]}
                </span>
                {state.kycStatus === "verified" && (
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-label="Verified" />
                )}
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
              <dt className="text-sm text-ink-muted">Phone on file</dt>
              <dd className="min-w-0 break-words text-sm text-ink-muted">
                {state.phoneE164 ?? "Not added"}
              </dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
              <dt className="text-sm text-ink-muted">Two-factor</dt>
              <dd className="flex items-center gap-2 text-sm text-ink-muted">
                {state.twoFaMethod === "totp"
                  ? "App (TOTP) enabled"
                  : state.twoFaMethod === "sms"
                    ? "SMS enabled"
                    : state.twoFaMethod === "email"
                      ? "Email enabled"
                      : "Not enabled"}
                {state.twoFaMethod ? (
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                ) : null}
              </dd>
            </div>
          </dl>

          {state.kycStatus === "rejected" && (
            <p role="alert" className="rounded-xl border border-danger-bright/40 bg-danger/10 px-4 py-3 text-sm text-danger-bright">
              Your ID verification needs attention. Contact support with your reference so we can
              finish it.
            </p>
          )}
        </div>

        {needsKyc ? (
          <div className="lg:col-span-5">
            <div className="rounded-xl border border-gold/25 bg-gold/5 p-4 sm:p-5">
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[.18em] text-gold">
                <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden />
                Verify ID
              </p>
              <p className="mt-2 text-sm leading-relaxed text-ink">
                {state.kycStatus === "pending"
                  ? "Your ID is under review. Withdrawals unlock the moment it clears."
                  : "Verify your ID to unlock withdrawals."}
              </p>
              <button
                type="button"
                onClick={() => void submitId()}
                disabled={submitting || state.kycStatus === "pending"}
                className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-gold px-4 text-sm font-semibold text-[#111111] transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Submitting…
                  </>
                ) : state.kycStatus === "pending" ? (
                  "Under review"
                ) : (
                  "Verify ID"
                )}
              </button>
              <p className="mt-2 text-center text-[11px] leading-relaxed text-ink-muted">
                Takes 1 minute — free &amp; secure
              </p>
            </div>
          </div>
        ) : (
          <div className="lg:col-span-5">
            <div className="rounded-xl border border-emerald-400/25 bg-emerald-500/5 p-4 sm:p-5">
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[.18em] text-emerald-400">
                <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
                ID verified
              </p>
              <p className="mt-2 text-sm leading-relaxed text-ink-muted">
                Withdrawals are unlocked
                {state.kycVerifiedAt
                  ? ` since ${new Date(state.kycVerifiedAt).toLocaleDateString()}.`
                  : "."}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* ================================================================ */}
      {/* BOTTOM ZONE — two-factor method | phone verification (2 cols)     */}
      {/* ================================================================ */}
      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Left sub-panel — two-factor method */}
        <div className="rounded-xl border border-gold/15 bg-[#0b0b0b]/60 p-4 sm:p-5">
          <h3 className="text-xs font-semibold uppercase tracking-[.18em] text-gold">
            Two-factor method
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-ink-muted">
            Choose where your login and withdrawal codes are sent.
          </p>

          <div role="group" aria-label="Two-factor method" className="mt-3 flex flex-wrap gap-2.5">
            {TWO_FA_OPTIONS.map((opt) => {
              const active = state.twoFaMethod === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void switchMethod(opt.value)}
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

          {!state.twoFaMethod && !secret && (
            <>
              <button
                type="button"
                onClick={() => void begin()}
                disabled={busy}
                className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-gold/30 px-4 py-2.5 text-sm font-semibold text-gold transition-colors hover:bg-gold/10 disabled:opacity-40"
              >
                <Smartphone className="h-4 w-4 shrink-0" aria-hidden />
                {busy ? "Starting…" : "Set up app (TOTP)"}
              </button>
              <p className="mt-2 text-[11px] leading-relaxed text-ink-muted">
                Scan a QR code once, then enter the 6-digit code your authenticator shows. Works
                offline and needs no SMS.
              </p>
            </>
          )}

          {state.twoFaMethod === "totp" && (
            <p className="mt-3 flex items-center gap-2 text-[11px] leading-relaxed text-ink-muted">
              <Lock className="h-3.5 w-3.5 shrink-0 text-gold" aria-hidden />
              Authenticator app is your active second factor.
            </p>
          )}
        </div>

        {/* Right sub-panel — phone verification */}
        <div className="rounded-xl border border-gold/15 bg-[#0b0b0b]/60 p-4 sm:p-5">
          <h3 className="text-xs font-semibold uppercase tracking-[.18em] text-gold">
            Phone Verification
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-ink-muted">
            {state.phoneVerifiedAt
              ? `Verified ${new Date(state.phoneVerifiedAt).toLocaleDateString()} — SMS 2FA is ready.`
              : "Add a Nigerian number to receive SMS 2FA codes"}
          </p>

          {phoneStep === "code" ? (
            <div className="mt-3 space-y-2.5">
              <label
                className="block text-xs font-semibold uppercase tracking-wider text-gold"
                htmlFor="phone-code"
              >
                6-digit code
              </label>
              <input
                id="phone-code"
                inputMode="numeric"
                maxLength={6}
                autoFocus
                value={phoneCode}
                onChange={(e) => setPhoneCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="000000"
                className="min-h-11 w-full rounded-xl border border-gold/25 bg-[#111111] px-4 py-2.5 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
              />
              <div className="flex flex-col gap-2.5 sm:flex-row">
                <button
                  type="button"
                  onClick={() => void confirmPhoneCode()}
                  disabled={busy || !/^\d{6}$/.test(phoneCode)}
                  className="min-h-11 w-full whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40 sm:w-auto"
                >
                  {busy ? "Checking…" : "Verify phone"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPhoneStep("sent");
                    setPhoneCode("");
                    setError("");
                  }}
                  className="min-h-11 w-full whitespace-nowrap rounded-xl border border-gold/25 px-4 py-2.5 text-sm text-ink-muted sm:w-auto"
                >
                  Change number
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
              <div className="flex min-h-11 min-w-0 flex-1 items-stretch overflow-hidden rounded-xl border border-gold/25 bg-[#111111] focus-within:border-gold/60">
                <span className="flex shrink-0 items-center border-r border-gold/20 px-2.5 text-sm font-semibold text-gold sm:px-3">
                  {NG_PREFIX}
                </span>
                <input
                  type="tel"
                  inputMode="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="803 123 4567"
                  aria-label="Nigerian phone number"
                  className="min-h-11 min-w-0 flex-1 bg-transparent px-3 text-ink outline-none placeholder:text-ink-dim"
                />
              </div>
              <button
                type="button"
                onClick={() => void sendPhoneCode()}
                disabled={busy || !phoneReady}
                className="min-h-11 shrink-0 whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40"
              >
                {busy ? "Sending…" : phoneSent ? "Send another code" : "Send code"}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ================================================================ */}
      {/* TOTP enrolment — full-width, only while a secret is pending       */}
      {/* ================================================================ */}
      {secret && otpauth && (
        <div className="mt-4 rounded-xl border border-gold/25 bg-[#0b0b0b] p-4 sm:p-5">
          <p className="text-xs font-semibold uppercase tracking-wider text-gold">
            Scan with your authenticator app
          </p>
          <div className="mt-3 flex flex-col items-start gap-4 sm:flex-row">
            <div className="shrink-0 rounded-lg bg-[#0b0b0b] p-1">
              <QRCodeSVG value={otpauth} size={144} bgColor="#0b0b0b" fgColor="#e8c46a" />
            </div>
            <div className="w-full min-w-0 flex-1">
              <p className="text-xs text-ink-muted">Or enter this key:</p>
              <p className="mt-1 break-all font-mono text-sm text-ink">{secret}</p>
              <label
                className="mt-3 block text-xs font-semibold uppercase tracking-wider text-gold"
                htmlFor="totp-code"
              >
                Enter the 6-digit code from your app
              </label>
              <input
                id="totp-code"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="000000"
                className="mt-2 min-h-11 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 py-2.5 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
              />
              <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
                <button
                  type="button"
                  onClick={() => void confirm()}
                  disabled={busy || !/^\d{6}$/.test(code)}
                  className="min-h-11 w-full whitespace-nowrap rounded-xl bg-gold px-4 py-2.5 text-sm font-semibold text-[#111111] disabled:opacity-40 sm:w-auto"
                >
                  {busy ? "Checking…" : "Enable 2FA"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSecret(null);
                    setOtpauth(null);
                    setCode("");
                    setError("");
                  }}
                  className="min-h-11 w-full whitespace-nowrap rounded-xl border border-gold/25 px-4 py-2.5 text-sm text-ink-muted sm:w-auto"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-4 rounded-xl border border-danger-bright/30 bg-danger/10 px-4 py-3 text-sm text-danger-bright">
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="mt-4 rounded-xl border border-emerald-400/25 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-400">
          {state.kycStatus === "verified"
            ? "Your ID is verified."
            : state.kycStatus === "pending"
              ? "Verification submitted. We will update your status when it is reviewed."
              : "Saved. Your security settings are up to date."}
        </p>
      )}
    </section>
  );
}
