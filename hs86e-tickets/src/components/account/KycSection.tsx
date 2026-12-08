"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck, Smartphone, Loader2 } from "lucide-react";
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

export function KycSection() {
  const [state, setState] = useState<KycState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [otpauth, setOtpauth] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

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
        setError(body.error === "already_enabled" ? "2FA is already enabled." : "Could not start setup. Try again.");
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

  if (loading) {
    return (
      <section className="rounded-2xl border border-gold/20 bg-[#111111]/85 p-5">
        <p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Identity &amp; 2FA</p>
        <div className="mt-3 flex items-center gap-2 text-sm text-ink-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
        </div>
      </section>
    );
  }

  if (!state) return null;

  return (
    <section className="rounded-2xl border border-gold/20 bg-[#111111]/85 p-5 sm:p-6">
      <div className="flex items-start gap-3">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-gold" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-lg text-ink">Identity &amp; two-factor</h2>
          <p className="mt-1 text-sm text-ink-muted">
            A verified ID and 2FA protect every withdrawal. You can verify with an email code right away — no QR
            code needed.
          </p>

          <dl className="mt-4 space-y-2 text-sm">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">ID verification</dt>
              <dd className="flex items-center gap-2">
                <span
                  className={
                    state.kycStatus === "verified"
                      ? "text-emerald-400"
                      : state.kycStatus === "rejected"
                        ? "text-danger-bright"
                        : "text-gold"
                  }
                >
                  {LABEL[state.kycStatus]}
                </span>
                {state.kycStatus === "verified" && (
                  <ShieldCheck className="h-4 w-4 text-emerald-400" aria-label="Verified" />
                )}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">Phone on file</dt>
              <dd className="text-ink-muted">{state.phoneE164 ?? "Not added"}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">Two-factor</dt>
              <dd className="text-ink-muted">
                {state.twoFaMethod === "totp"
                  ? "App (TOTP) enabled"
                  : state.twoFaMethod === "sms"
                    ? "SMS enabled"
                    : state.twoFaMethod === "email"
                      ? "Email enabled"
                      : "Not enabled"}
              </dd>
            </div>
          </dl>

          {state.kycStatus === "unverified" && (
            <div className="mt-4 rounded-xl border border-gold/25 bg-gold/5 p-3">
              <p className="text-sm text-ink">
                You can complete your first withdrawal now with an email code. Verify your ID when the wallet asks;
                verification is free and nothing is charged.
              </p>
            </div>
          )}
          {state.kycStatus === "rejected" && (
            <p role="alert" className="mt-4 text-sm text-danger-bright">
              Your ID verification needs attention. Contact support with your reference so we can finish it.
            </p>
          )}

          <div className="mt-4">
            {!state.twoFaMethod && !secret && (
              <button
                type="button"
                onClick={() => void begin()}
                disabled={busy}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-gold/30 px-4 text-sm font-semibold text-gold transition-colors hover:bg-gold/10 disabled:opacity-40"
              >
                <Smartphone className="h-4 w-4" aria-hidden />
                {busy ? "Starting…" : "Set up app (TOTP)"}
              </button>
            )}

            {secret && otpauth && (
              <div className="mt-3 rounded-xl border border-gold/25 bg-[#0b0b0b] p-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-gold">Scan with your authenticator app</p>
                <div className="mt-3 flex flex-col items-start gap-3 sm:flex-row">
                  <QRCodeSVG value={otpauth} size={144} bgColor="#0b0b0b" fgColor="#e8c46a" />
                  <div className="min-w-0 flex-1">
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
                      className="mt-2 min-h-11 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 font-mono text-lg tracking-widest text-ink outline-none focus:border-gold/60"
                    />
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void confirm()}
                        disabled={busy || !/^\d{6}$/.test(code)}
                        className="min-h-11 rounded-xl bg-gold px-4 font-semibold text-[#111111] disabled:opacity-40"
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
                        className="min-h-11 rounded-xl border border-gold/25 px-4 text-sm text-ink-muted"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {error && <p role="alert" className="mt-3 text-sm text-danger-bright">{error}</p>}
          {done && <p role="status" className="mt-3 text-sm text-emerald-400">App-based 2FA is now on.</p>}
        </div>
      </div>
      </section>
  );
}
