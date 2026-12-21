"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ShieldCheck, X } from "lucide-react";
import { formatMoney } from "@/lib/utils";
import { depositsPausedUI } from "@/lib/deposit-ui";
import { BankSelect, type BankOption } from "@/components/wallet/BankSelect";

export const QUICK_AMOUNTS = [100_000, 500_000, 1_000_000, 2_500_000]; // kobo

const KYC_WITHDRAWAL_MESSAGES: Record<string, string> = {
  kyc_required: "Verify your ID before you withdraw. Go to Account, then tap Verify ID.",
  kyc_pending: "Your ID is being checked. You can withdraw after it is approved.",
  kyc_rejected: "Your ID check needs another look. Go to Account, then tap Try again.",
};

function kycWithdrawalMessage(error: unknown): string | null {
  return typeof error === "string" && KYC_WITHDRAWAL_MESSAGES[error]
    ? KYC_WITHDRAWAL_MESSAGES[error]
    : null;
}

/** Client-side preview only — the server computes and books the real fee. */
export function withdrawalFeePreview(amountMinor: number): number {
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) return 0;
  return amountMinor < 1_000_000 ? 10_000 : 20_000;
}

export function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button aria-label="Close" onClick={onClose} className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div className="relative max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-gold/25 bg-[#141414] p-5 sm:rounded-2xl sm:p-6">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-xl text-ink">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close dialog" className="rounded-full p-2 text-ink-muted transition-colors hover:text-ink"><X className="h-5 w-5" /></button>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

function Field({ label, value, onChange, placeholder, mono, className, inputMode }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; className?: string; inputMode?: "numeric" | "text";
}) {
  return (
    <div className={className}>
      <label className="block text-xs font-semibold uppercase tracking-wider text-gold">{label}</label>
      <input type="text" value={value} inputMode={inputMode} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className={`mt-2 min-h-12 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 text-ink outline-none focus:border-gold/60 ${mono ? "font-mono tracking-wider" : ""}`} />
    </div>
  );
}

export function DepositModal({ onClose }: { onClose: () => void }) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [step, setStep] = useState<"amount" | "code">("amount");
  const [challengeId, setChallengeId] = useState("");
  const [channel, setChannel] = useState("email");
  const [code, setCode] = useState("");
  const amountMinor = Math.round(Number(amount || 0) * 100);
  const valid = Number.isInteger(amountMinor) && amountMinor >= 10_000 && amountMinor <= 500_000_000;

  async function start() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/wallet/deposit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountMinor }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body?.error ?? "Could not start deposit. Please try again.");
        setBusy(false);
        return;
      }
      if (body.step === "2fa") {
        setChallengeId(body.challengeId as string);
        setChannel(body.channel ?? "email");
        setStep("code");
        setBusy(false);
        return;
      }
      // Small-deposit exemption: the server returned the payment link directly.
      window.location.assign(body.url as string); // hosted checkout — cards never touch our origin
    } catch {
      setError("Network error. Please try again.");
      setBusy(false);
    }
  }

  async function submitCode() {
    if (!/^\d{6}$/.test(code) || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/wallet/deposit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountMinor, challengeId, code }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          body?.error === "invalid_code" || body?.error === "too_many_attempts"
            ? "That code is wrong or has expired. Try again."
            : body?.error === "amount_mismatch"
              ? "This code was issued for a different amount. Start again."
              : "Could not confirm the code. Try again.",
        );
        setBusy(false);
        return;
      }
      window.location.assign(body.url as string);
    } catch {
      setError("Network error. Please try again.");
      setBusy(false);
    }
  }

  return (
    <ModalShell title="Add money" onClose={onClose}>
      <p className="text-sm text-ink-muted">Pay securely with Flutterwave. Top-ups are free and usually reflect instantly. Intents expire after 30 minutes.</p>
      <label className="mt-4 block text-xs font-semibold uppercase tracking-wider text-gold" htmlFor="deposit-amount">Amount (₦)</label>
      <input id="deposit-amount" type="number" min={100} step={1} inputMode="numeric" placeholder="5,000" value={amount} onChange={(e) => setAmount(e.target.value)}
        className="mt-2 min-h-12 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 text-lg text-ink outline-none focus:border-gold/60" autoFocus />
      <div className="mt-3 flex flex-wrap gap-2">
        {QUICK_AMOUNTS.map((q) => (
          <button key={q} type="button" onClick={() => setAmount(String(q / 100))}
            className="rounded-full border border-gold/30 px-3 py-1.5 text-xs font-semibold text-gold transition-colors hover:bg-gold/10">
            ₦{(q / 100).toLocaleString("en-NG")}
          </button>
        ))}
      </div>
      {step === "code" && (
        <div className="mt-4 rounded-xl border border-gold/25 bg-[#0b0b0b] p-3">
          <p className="text-xs text-ink-muted">
            We sent a 6-digit code to your {channel === "sms" ? "phone" : "email"}. It expires in 5 minutes.
          </p>
          <label className="mt-3 block text-xs font-semibold uppercase tracking-wider text-gold" htmlFor="deposit-otp">6-digit code</label>
          <input id="deposit-otp" inputMode="numeric" maxLength={6} autoFocus value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            className="mt-2 min-h-12 w-full rounded-xl border border-gold/25 bg-[#111111] px-4 text-center font-mono text-xl tracking-[0.4em] text-ink outline-none focus:border-gold/60" />
          <div className="mt-3 flex items-center justify-between">
            <button type="button" onClick={() => { setStep("amount"); setCode(""); setChallengeId(""); setError(""); }}
              className="text-xs font-semibold text-ink-muted underline">Back</button>
            <button type="button" onClick={() => void start()} disabled={busy}
              className="text-xs font-semibold text-gold underline disabled:opacity-40">Restart</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-danger-bright">{error}</p>}
      <button type="button" disabled={!valid || busy} onClick={() => (step === "code" ? void submitCode() : void start())}
        className="mt-5 min-h-12 w-full rounded-xl bg-gold font-semibold text-[#111111] transition-opacity disabled:opacity-40">
        {busy ? (step === "code" ? "Confirming code…" : "Contacting Flutterwave…") : step === "code" ? `Confirm ${formatMoney(amountMinor / 100, "NGN")}` : valid ? `Pay ${formatMoney(amountMinor / 100, "NGN")}` : "Enter at least ₦100"}
      </button>
    </ModalShell>
  );
}

export function WithdrawModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [amount, setAmount] = useState("");
  // Single source of truth: the picker returns name + Flutterwave code together,
  // so the two can never drift apart (the old bug: "GTBank" typed next to "044").
  const [bank, setBank] = useState<BankOption | null>(null);
  const [accountNumber, setAccountNumber] = useState("");
  const [accountName, setAccountName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [kycBlocked, setKycBlocked] = useState(false);
  // Set only from a confirmed server reply (or a timed-out confirm). Drives the
  // receipt screen, so the modal never sits on "Confirming…" without a result.
  const [receipt, setReceipt] = useState<{ ref: string; amountMinor: number; status: string } | null>(null);
  // 2FA step state
  const [step, setStep] = useState<"details" | "code">("details");
  const [challengeId, setChallengeId] = useState("");
  const [channel, setChannel] = useState<string>("email");
  const [available, setAvailable] = useState<{ email: boolean; sms: boolean; totp: boolean }>({
    email: true,
    sms: false,
    totp: false,
  });
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [code, setCode] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);

  const amountMinor = Math.round(Number(amount || 0) * 100);
  const fee = withdrawalFeePreview(amountMinor);
  const nubanOk = /^\d{10}$/.test(accountNumber);
  const valid =
    Number.isInteger(amountMinor) && amountMinor >= 50_000 && nubanOk && Boolean(bank?.code) && accountName.trim();

  // 60s resend cooldown countdown after a challenge is issued.
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => setResendCooldown((c) => (c <= 1 ? 0 : c - 1)), 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const body = () => ({
    amountMinor,
    bankCode: bank?.code ?? "",
    bankName: bank?.name ?? "",
    accountNumber,
    accountName: accountName.trim(),
  });

  /**
   * Ask for a fresh challenge. `nextChannel` switches the method ("try another
   * method"); without it the server picks the saved method. Switching
   * supersedes the previous challenge server-side.
   */
  async function requestChallenge(nextChannel?: "email" | "sms" | "totp") {
    setBusy(true);
    setError("");
    setKycBlocked(false);
    try {
      const res = await fetch("/api/wallet/withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nextChannel ? { ...body(), channel: nextChannel } : body()),
      });
      const b = await res.json().catch(() => ({}));
      if (res.ok && b.step === "2fa") {
        setChallengeId(b.challengeId as string);
        setChannel(b.channel ?? "email");
        setAvailable(b.available ?? { email: true, sms: false, totp: false });
        setCode("");
        setSwitcherOpen(false);
        setStep("code");
        setResendCooldown(60);
        return;
      }
      const kycCopy = kycWithdrawalMessage(b.error);
      if (kycCopy) {
        setKycBlocked(true);
        setError(kycCopy);
      } else if (b.error === "invalid_bank_code" || b.error === "unknown_bank_code") {
        setError(
          typeof b.message === "string" && b.message
            ? b.message
            : "Choose your bank from the list and try again.",
        );
      } else if (b.error === "amount_too_large") {
        setError("That amount is above the ₦100,000 per-withdrawal limit. Split it into smaller requests.");
      } else {
        setError(
          b.error === "insufficient_funds"
            ? "Not enough available balance."
            : b.error === "resend_cooldown"
              ? "Please wait a minute before requesting a new code on this method."
              : b.error === "daily_send_limit" || b.error === "ip_send_limit"
                ? "Too many codes requested today. Try again tomorrow or use another method."
                : b.error === "totp_not_enrolled" || b.error === "totp_not_configured"
                  ? "The authenticator app is not ready on this account. Choose email or phone."
                  : "Could not request withdrawal. Try again.",
        );
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCode() {
    if (!/^\d{6}$/.test(code) || busy) return;
    setBusy(true);
    setError("");
    setKycBlocked(false);
    // The server reserves funds before it replies. If the reply is lost (slow
    // function, dropped connection) the button used to wait forever; a timed
    // request plus the finally block below always ends the "Confirming…" state.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const res = await fetch("/api/wallet/withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body(), challengeId, code }),
        signal: controller.signal,
      });
      const b = await res.json().catch(() => ({}));
      if (res.ok && (b.step === "reserved" || typeof b.ref === "string")) {
        setReceipt({
          ref: typeof b.ref === "string" && b.ref ? b.ref : "Submitted",
          amountMinor,
          status: typeof b.status === "string" ? b.status : "reserved",
        });
        onSuccess();
        return;
      }
      if (res.status === 502 || res.status === 504) {
        // The platform stopped the function after it may have reserved funds.
        // Refresh the history; never claim the code was simply wrong.
        onSuccess();
        setError(
          "The server did not finish the request. It may already be in your history. Check your wallet history before you try again; the code can only be used once.",
        );
        return;
      }
      const kycCopy = kycWithdrawalMessage(b.error);
      if (kycCopy) {
        setKycBlocked(true);
        setError(kycCopy);
        return;
      }
      // The bank + account pair failed Flutterwave's resolve check. The server
      // sends a sentence naming the bank, so show it as-is: it is the only
      // message that tells the customer what to actually correct.
      if (b.error === "account_resolve_failed") {
        setError(
          typeof b.message === "string" && b.message
            ? b.message
            : "We could not confirm that account number with the selected bank. Check the number and the bank, then try again.",
        );
        return;
      }

      const msg =
        b.error === "invalid_code" || b.error === "too_many_attempts"
          ? "That code is wrong or has expired. Request a new one."
          : b.error === "amount_mismatch"
            ? "This code was issued for a different amount. Start again."
            : b.error === "challenge_expired" || b.error === "challenge_consumed"
              ? "That code has expired. Request a new one."
              : b.error === "totp_not_configured" || b.error === "totp_not_enrolled"
                ? "The authenticator app is not ready. Choose email or phone."
                : b.error === "wrong_challenge"
                  ? "This request no longer matches the code. Start the withdrawal again."
                  : "Could not confirm the code. Try again.";
      setError(msg);
    } catch {
      if (controller.signal.aborted) {
        // The hold may already exist even though the reply never arrived.
        // Refresh the history and tell the customer not to re-enter blindly.
        onSuccess();
        setError(
          "No reply from the server. The request may already be in your history. Check your wallet history before you try again; the code can only be used once.",
        );
      } else {
        setError("Network error. Please try again.");
      }
    } finally {
      clearTimeout(timeout);
      setBusy(false);
    }
  }

  async function submit() {
    if (step === "code") {
      await submitCode();
    } else {
      await requestChallenge();
    }
  }


  if (receipt) {
    return (
      <ModalShell title="Withdrawal queued" onClose={onClose}>
        <div className="flex flex-col items-center py-4 text-center">
          <ShieldCheck className="h-12 w-12 text-gold" aria-hidden />
          <p className="mt-3 font-semibold text-ink">Your request is in the review queue.</p>
          <dl className="mt-4 w-full space-y-2 rounded-xl border border-gold/20 bg-[#0b0b0b] p-3 text-left text-sm">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">Reference</dt>
              <dd className="break-all font-mono text-gold">{receipt.ref}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">Amount</dt>
              <dd className="font-semibold text-ink">{formatMoney(receipt.amountMinor / 100, "NGN")}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-muted">Status</dt>
              <dd className="font-semibold uppercase tracking-wide text-gold">{receipt.status}</dd>
            </div>
          </dl>
          <p className="mt-3 text-sm text-ink-muted">
            Funds are held now and will be paid to your bank or returned within 1–3 business days.
          </p>
          <button type="button" onClick={onClose} className="mt-5 min-h-12 w-full rounded-xl bg-gold font-semibold text-[#111111]">
            Done
          </button>
        </div>
      </ModalShell>
    );
  }

  return (
    <ModalShell title={step === "code" ? "Enter your code" : "Withdraw"} onClose={onClose}>
      {step === "details" ? (
        <>
          <p className="text-sm text-ink-muted">
            Manual review for every payout. You&apos;ll confirm with a one-time code from your saved 2FA method
            (authenticator app, phone, or email). Fee is ₦100 under ₦10,000, ₦200 above. Withdrawals are paid within
            1–3 business days.
          </p>
          <label className="mt-4 block text-xs font-semibold uppercase tracking-wider text-gold" htmlFor="withdraw-amount">
            Amount (₦)
          </label>
          <input
            id="withdraw-amount"
            type="number"
            min={500}
            step={1}
            inputMode="numeric"
            placeholder="10,000"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-2 min-h-12 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 text-lg text-ink outline-none focus:border-gold/60"
            autoFocus
          />
          <BankSelect
            value={bank?.code ?? ""}
            onChange={(next) => setBank(next)}
            disabled={busy}
            error={
              accountNumber.length === 10 && !nubanOk
                ? "That account number does not look right."
                : undefined
            }
          />
          <Field
            label="Account number (NUBAN)"
            value={accountNumber}
            onChange={(v) => setAccountNumber(v.replace(/\D/g, "").slice(0, 10))}
            placeholder="0000000000"
            mono
            className="mt-3"
            inputMode="numeric"
          />
          <Field
            label="Account name"
            value={accountName}
            onChange={setAccountName}
            placeholder="Name shown by your bank"
            className="mt-3"
          />
          {amountMinor > 0 && (
            <p className="mt-3 text-xs text-ink-muted">
              Fee {formatMoney(fee / 100, "NGN")} · You receive{" "}
              <span className="font-semibold text-ink">{formatMoney(Math.max(0, amountMinor - fee) / 100, "NGN")}</span>
            </p>
          )}
          {error && <p role="alert" className="mt-3 text-sm text-danger-bright">{error}</p>}
          {kycBlocked && (
            <Link
              href="/account"
              className="mt-2 inline-flex min-h-10 items-center text-xs font-semibold text-gold underline underline-offset-2 hover:text-gold-champagne"
            >
              Open Account
            </Link>
          )}
          <button
            type="button"
            disabled={!valid || busy}
            onClick={() => void submit()}
            className="mt-5 min-h-12 w-full rounded-xl bg-gold font-semibold text-[#111111] transition-opacity disabled:opacity-40"
          >
            {busy ? "Reserving funds…" : "Request withdrawal"}
          </button>
        </>
      ) : (
        <>
          <p className="text-sm text-ink-muted">
            {channel === "totp"
              ? "Open your authenticator app and enter the current 6-digit code. It expires in 5 minutes."
              : `We sent a 6-digit code to your ${channel === "sms" ? "phone" : "email"}. It expires in 5 minutes and can be used once.`}
          </p>
          <label className="mt-4 block text-xs font-semibold uppercase tracking-wider text-gold" htmlFor="otp-code">
            6-digit code
          </label>
          <input
            id="otp-code"
            inputMode="numeric"
            maxLength={6}
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            className="mt-2 min-h-12 w-full rounded-xl border border-gold/25 bg-[#0b0b0b] px-4 text-center font-mono text-2xl tracking-[0.4em] text-ink outline-none focus:border-gold/60"
          />
          {error && <p role="alert" className="mt-3 text-sm text-danger-bright">{error}</p>}
          {kycBlocked && (
            <Link
              href="/account"
              className="mt-2 inline-flex min-h-10 items-center text-xs font-semibold text-gold underline underline-offset-2 hover:text-gold-champagne"
            >
              Open Account
            </Link>
          )}
          <button
            type="button"
            disabled={!/^\d{6}$/.test(code) || busy}
            onClick={() => void submitCode()}
            className="mt-5 min-h-12 w-full rounded-xl bg-gold font-semibold text-[#111111] transition-opacity disabled:opacity-40"
          >
            {busy ? "Confirming…" : "Confirm withdrawal"}
          </button>
          {/* Secondary method control — compact, never competes with Confirm. */}
          {!switcherOpen ? (
            <button
              type="button"
              onClick={() => setSwitcherOpen(true)}
              disabled={busy}
              className="mt-3 text-xs font-semibold text-ink-muted underline underline-offset-2 transition-colors hover:text-gold disabled:opacity-40"
            >
              Try another method
            </button>
          ) : (
            <div className="mt-3 rounded-xl border border-gold/20 bg-[#0b0b0b] p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-gold">Send the code to</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {([
                  { value: "totp", label: "Authenticator app", enabled: available.totp },
                  { value: "sms", label: "Phone (SMS)", enabled: available.sms },
                  { value: "email", label: "Email", enabled: available.email },
                ] as const)
                  .filter((opt) => opt.enabled && opt.value !== channel)
                  .map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={busy}
                      onClick={() => void requestChallenge(opt.value)}
                      className="min-h-9 rounded-full border border-gold/30 px-3 py-1.5 text-xs font-semibold text-gold transition-colors hover:bg-gold/10 disabled:opacity-40"
                    >
                      {opt.label}
                    </button>
                  ))}
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-ink-dim">
                The current code stops working when you switch.
              </p>
            </div>
          )}
          <div className="mt-3 flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                setStep("details");
                setCode("");
                setChallengeId("");
                setError("");
                setKycBlocked(false);
                setSwitcherOpen(false);
              }}
              className="text-xs text-ink-muted underline"
            >
              Back
            </button>
            {channel !== "totp" && (
              <button
                type="button"
                disabled={resendCooldown > 0 || busy}
                onClick={() => void requestChallenge()}
                className="text-xs font-semibold text-gold underline disabled:opacity-40"
              >
                {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend code"}
              </button>
            )}
          </div>
        </>
      )}
    </ModalShell>
  );
}

/** Deposit return banner — polls after a Flutterwave redirect back to the wallet. */
export function DepositReturnBanner({ onConfirmed }: { onConfirmed?: () => void }) {
  const params = useSearchParams();
  const [state, setState] = useState<"idle" | "pending" | "completed" | "expired" | "failed">("idle");
  const ref = params.get("ref");
  const txId = params.get("transaction_id"); // FLW appends transaction_id/tx_ref/status to the redirect
  const isReturn = params.get("wallet") === "deposit" && ref;
  const paused = depositsPausedUI();
  const verifyFired = useRef(false);

  useEffect(() => {
    if (paused) return; // build-time pause: no polling while reconciling
    if (!isReturn || !ref) return;
    let cancelled = false;
    let attempts = 0;

    // Fire-and-forget settle fallback, ONCE per mount, only when FLW handed us
    // a transaction id in the redirect URL. Server-side re-verification against
    // Flutterwave runs there; query params prove nothing by themselves.
    if (txId && !verifyFired.current) {
      verifyFired.current = true;
      fetch(`/api/wallet/deposits/${encodeURIComponent(ref)}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transactionId: txId }),
        cache: "no-store",
      }).catch(() => { /* webhook stays the primary path */ });
    }

    setState("pending");
    const timer = setInterval(async () => {
      attempts += 1;
      try {
        const res = await fetch(`/api/wallet/deposits/${encodeURIComponent(ref)}`, { cache: "no-store" });
        const body = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (body?.status === "completed") { setState("completed"); onConfirmed?.(); clearInterval(timer); }
        else if (body?.status === "expired" || body?.status === "failed") { setState(body.status); clearInterval(timer); }
        else if (attempts > 40) { clearInterval(timer); }
      } catch { /* keep polling */ }
    }, 3000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [paused, isReturn, ref, txId, onConfirmed]);

  if (paused) {
    if (!isReturn || !ref) return null;
    return <p role="status" className="mb-4 rounded-xl border border-gold/20 px-4 py-3 text-sm text-ink-muted">Deposits are temporarily paused while we reconcile. If you completed a payment, keep reference <code className="font-mono text-gold">{ref}</code> - settlement is manual for now; your payment is safe.</p>;
  }
  if (!isReturn) return null;
  const copy = {
    idle: "",
    pending: "Confirming your deposit with Flutterwave…",
    completed: "Deposit confirmed. Your wallet balance is up to date.",
    expired: "That deposit intent expired. You were not charged — try again anytime.",
    failed: "We could not confirm this deposit. If you were debited, contact support with your reference.",
  }[state];
  if (!copy) return null;
  return <p role="status" className={`mb-4 rounded-xl border px-4 py-3 text-sm ${state === "completed" ? "border-gold/40 text-gold" : state === "pending" ? "border-gold/20 text-ink-muted" : "border-danger-bright/40 text-danger-bright"}`}>{copy}</p>;
}
