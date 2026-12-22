"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ShieldCheck, Loader2, BadgeCheck, Check, Settings2, FileText } from "lucide-react";
import { ManageTwoFactorModal, type TwoFaOption } from "@/components/account/ManageTwoFactorModal";
import { VerifyIdModal, type VerifySlip, type VerifyIdType } from "@/components/account/VerifyIdModal";

type KycStatus = "unverified" | "pending" | "verified" | "rejected";

type KycSubmission = {
  id: string;
  idType: VerifyIdType | null;
  /** Masked only, e.g. "NIN-*******6789". */
  idReference: string | null;
  hasDocument: boolean;
  status: string;
  submittedAt: string;
  reviewedAt: string | null;
};

type KycState = {
  ok: boolean;
  kycStatus: KycStatus;
  kycVerifiedAt: string | null;
  kycRejectedAt: string | null;
  /** Why ops rejected it; shown to the customer instead of "contact support". */
  kycRejectionReason: string | null;
  /** Newest submission, so the card can name the ID on file. */
  kycSubmission: KycSubmission | null;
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

/** Two-factor methods offered in the modal's pill group (spec order). */
const TWO_FA_OPTIONS: readonly TwoFaOption[] = [
  { value: "email", label: "Email (Default)" },
  { value: "sms", label: "SMS (Phone)" },
  { value: "totp", label: "App (TOTP)" },
] as const;

/** Human label for the compact status row. */
function methodLabel(method: "email" | "sms" | "totp" | null): string {
  if (method === "totp") return "App (TOTP) enabled";
  if (method === "sms") return "SMS enabled";
  if (method === "email") return "Email enabled";
  return "Not enabled";
}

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
  /** True while the "Manage two-factor" modal is open. */
  const [modalOpen, setModalOpen] = useState(false);
  /** Trigger element that regains focus when the modal closes. */
  const manageTriggerRef = useRef<HTMLButtonElement | null>(null);
  /** True while a KYC submission is in flight. */
  const [submitting, setSubmitting] = useState(false);

  // ---- Verify ID modal ----------------------------------------------------
  /** True while the "Verify ID" modal is open. */
  const [verifyOpen, setVerifyOpen] = useState(false);
  /** Trigger element that regains focus when the verify modal closes. */
  const verifyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [idType, setIdType] = useState<VerifyIdType>("nin");
  const [idNumber, setIdNumber] = useState("");
  /** Uploaded slip, already stored in the private bucket. */
  const [slip, setSlip] = useState<VerifySlip>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  /** True when the provider is live, so the button copy can say "Verify now". */
  const [autoVerify, setAutoVerify] = useState(false);
  /** Phone verification flow state. */
  const [phone, setPhone] = useState("");
  const [phoneStep, setPhoneStep] = useState<"idle" | "sent" | "code">("idle");
  const [phoneChallengeId, setPhoneChallengeId] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [phoneSent, setPhoneSent] = useState(false);
  /** Proof of control shown when switching the saved method to the app. */
  const [totpSwitchCode, setTotpSwitchCode] = useState("");
  const [totpProofNeeded, setTotpProofNeeded] = useState(false);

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

  /**
   * Upload a slip to the private kyc-documents bucket.
   *
   * Upload happens before submit so the submission row can point at a document
   * that definitely exists. A replaced file is deleted from storage so
   * abandoned uploads do not pile up.
   */
  async function uploadDocument(file: File) {
    setUploadError("");
    setError("");
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/account/kyc/upload", { method: "POST", body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setUploadError(
          res.status === 413
            ? "That file is over 4MB. Try a smaller photo or a PDF."
            : body.error === "unsupported_type" || body.error === "type_mismatch"
              ? "Upload a JPG, PNG, WebP image or a PDF."
              : body.error === "storage_unavailable"
                ? "Uploads are not available yet. Enter your number instead."
                : "Could not upload that file. Try again.",
        );
        return;
      }
      // Drop the previous object before swapping in the new one.
      if (slip) void removeStoredDocument(slip.path);
      setSlip({
        path: body.path as string,
        name: file.name,
        mime: (body.mime as string) ?? file.type,
        bytes: (body.bytes as number) ?? file.size,
      });
    } catch {
      setUploadError("Network error while uploading. Try again.");
    } finally {
      setUploading(false);
    }
  }

  /** Best-effort delete of a stored object; never blocks the UI. */
  async function removeStoredDocument(path: string) {
    try {
      await fetch(`/api/account/kyc/upload?path=${encodeURIComponent(path)}`, { method: "DELETE" });
    } catch {
      /* storage cleanup is best-effort */
    }
  }

  function removeDocument() {
    if (slip) void removeStoredDocument(slip.path);
    setSlip(null);
    setUploadError("");
  }

  /** Reset the verify flow, then open the modal. */
  function openVerify() {
    setError("");
    setDone(false);
    setUploadError("");
    setVerifyOpen(true);
    void fetch("/api/account/kyc/config", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => setAutoVerify(Boolean(body?.autoVerify)))
      .catch(() => setAutoVerify(false));
  }

  function closeVerify() {
    setVerifyOpen(false);
    // Keep a rejected submission's context; only clear transient errors.
    setError("");
  }

  /**
   * Submit the ID for verification.
   *
   * A submission always carries evidence: the modal's primary action is
   * disabled unless there is a valid 11-digit number or an uploaded slip, and
   * the route + hs86e_submit_kyc both re-check it server-side.
   */
  async function submitId() {
    const digits = idNumber.replace(/\D/g, "");
    const hasNumber = digits.length === 11;
    if (!hasNumber && !slip) {
      setError(`Enter your 11-digit ${idType === "nin" ? "NIN" : "BVN"} or upload a slip.`);
      return;
    }
    setError("");
    setSubmitting(true);
    try {
      const res = await fetch("/api/account/kyc/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          documentType: idType,
          idNumber: hasNumber ? digits : null,
          documentPath: slip?.path ?? null,
          documentMime: slip?.mime ?? null,
          documentBytes: slip?.bytes ?? null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          res.status === 401
            ? "Your session expired. Sign in again, then try once more."
            : body.error === "no_evidence"
              ? `Enter your 11-digit ${idType === "nin" ? "NIN" : "BVN"} or upload a slip.`
              : body.error === "invalid_id_number"
                ? `That ${idType === "nin" ? "NIN" : "BVN"} is not 11 digits. Check the number and try again.`
                : body.error === "invalid_document"
                  ? "That document could not be accepted. Try another file."
                  : body.message ?? "Could not submit KYC. Please try again.",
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

  /** Clear transient feedback each time the modal is opened. */
  function openModal() {
    setError("");
    setDone(false);
    setTotpProofNeeded(false);
    setTotpSwitchCode("");
    setModalOpen(true);
  }

  function closeModal() {
    setModalOpen(false);
    setTotpProofNeeded(false);
    setTotpSwitchCode("");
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

  async function switchMethod(method: "totp" | "sms" | "email", proofCode?: string) {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/account/2fa/method", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // email needs no code. SMS needs a verified phone (checked server-side).
        // The authenticator app needs the current app code as proof.
        body: JSON.stringify(proofCode ? { method, code: proofCode } : { method }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body.error === "totp_code_required") {
          // Ask for the app code inline instead of failing with a dead end.
          setTotpProofNeeded(true);
          setError("Enter the current 6-digit code from your authenticator app.");
          return;
        }
        setError(
          body.error === "phone_challenge_required"
            ? "Verify your phone number before choosing SMS."
            : body.error === "invalid_code"
              ? "That code did not match. Try the current code from your app."
              : body.error === "totp_not_enrolled"
                ? "Set up the authenticator app first, then choose it."
                : body.error === "totp_not_configured"
                  ? "App-based 2FA is not available on this account yet."
                  : body.error === "kyc_pending"
                    ? "Your ID is still under review."
                    : "Could not change the 2FA method. Try again.",
        );
        return;
      }
      setTotpProofNeeded(false);
      setTotpSwitchCode("");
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
        <p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Security &amp; Identity Protection</p>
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
  const doneMessage =
    state.kycStatus === "verified"
      ? "Your ID is verified."
      : state.kycStatus === "pending"
        ? "ID sent. We will update your status after review."
        : "Saved. Your security settings are up to date.";

  return (
    <>
      {/* ================================================================ */}
      {/* COMPACT CARD — status only; every 2FA control lives in the modal  */}
      {/* ================================================================ */}
      <section className="rounded-2xl border border-gold/20 bg-[#111111]/85 p-4 sm:p-6">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-gold" aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg text-ink">Security &amp; Identity Protection</h2>
            <p className="mt-1 text-sm leading-relaxed text-ink-muted">
              Protected by 256-bit encryption and multi-factor verification. Complete your identity check to unlock instant payouts.
            </p>
          </div>
        </div>

        {/* TOP ZONE — status list (7 cols) + Verify ID callout (5 cols) */}
        <div className="mt-4 grid grid-cols-1 items-center gap-4 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-7">
            <dl className="divide-y divide-gold/10">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
                <dt className="text-sm text-ink-muted">ID Verification</dt>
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
                <dt className="text-sm text-ink-muted">Phone Number</dt>
                <dd className="min-w-0 break-words text-sm text-ink-muted">
                  {state.phoneE164 ?? "Not added"}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
                <dt className="text-sm text-ink-muted">Two-Factor Authentication</dt>
                <dd className="flex items-center gap-2 text-sm text-ink-muted">
                  {methodLabel(state.twoFaMethod)}
                  {state.twoFaMethod ? (
                    <Check className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                  ) : null}
                </dd>
              </div>
            </dl>

            {state.kycStatus === "rejected" && (
              <div
                role="alert"
                className="rounded-xl border border-danger-bright/40 bg-danger/10 px-4 py-3 text-sm text-danger-bright"
              >
                <p>Your ID was not approved. Tap “Try again” to send a new photo or your NIN/BVN.</p>
                {state.kycRejectionReason ? (
                  <details className="mt-2 text-xs text-ink-muted">
                    <summary className="cursor-pointer font-semibold text-gold">Reviewer note</summary>
                    <p className="mt-1 break-words">{state.kycRejectionReason}</p>
                  </details>
                ) : null}
              </div>
            )}

            {/* Manage 2FA — the single entry point for every 2FA control */}
            <button
              ref={manageTriggerRef}
              type="button"
              onClick={openModal}
              aria-haspopup="dialog"
              aria-expanded={modalOpen}
              className="inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-gold/30 px-4 py-2.5 text-sm font-semibold text-gold transition-colors hover:bg-gold/10 sm:w-auto"
            >
              <Settings2 className="h-4 w-4 shrink-0" aria-hidden />
              Manage 2FA
            </button>
          </div>

          {needsKyc ? (
            <div className="lg:col-span-5">
              <div className="rounded-xl border border-gold/25 bg-gold/5 p-4 sm:p-5">
                <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[.18em] text-gold">
                  <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden />
                  {state.kycStatus === "pending" ? "Under review" : "Verify ID"}
                </p>
                <p className="mt-2 text-sm leading-relaxed text-ink">
                  {state.kycStatus === "pending"
                    ? "Your ID is being checked. Withdrawals unlock after approval."
                    : state.kycStatus === "rejected"
                      ? "Your ID was not approved. Tap Try again to submit a new photo or number."
                      : "Verify your ID to unlock withdrawals."}
                </p>

                {/* The ID that is on file — masked, never the raw number. */}
                {state.kycSubmission?.idReference && (
                  <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-muted">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-gold" aria-hidden />
                    <span className="min-w-0 break-words">
                      {state.kycSubmission.idReference}
                      {state.kycSubmission.hasDocument ? " · slip attached" : ""}
                    </span>
                  </p>
                )}

                <button
                  ref={verifyTriggerRef}
                  type="button"
                  onClick={openVerify}
                  aria-haspopup="dialog"
                  aria-expanded={verifyOpen}
                  className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-gold px-4 text-sm font-semibold text-[#111111] transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  {state.kycStatus === "pending"
                    ? "Add or update ID"
                    : state.kycStatus === "rejected"
                      ? "Try again"
                      : "Verify ID"}
                </button>
                <p className="mt-2 text-center text-[11px] leading-relaxed text-ink-muted">
                  {state.kycStatus === "pending"
                    ? "Already submitted — you can add a slip"
                    : "Takes 1 minute — free & secure"}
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

        {error && !modalOpen && !verifyOpen && (
          <p role="alert" className="mt-4 rounded-xl border border-danger-bright/30 bg-danger/10 px-4 py-3 text-sm text-danger-bright">
            {error}
          </p>
        )}
        {done && !modalOpen && !verifyOpen && (
          <p role="status" className="mt-4 rounded-xl border border-emerald-400/25 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-400">
            {doneMessage}
          </p>
        )}
      </section>

      {/* ================================================================ */}
      {/* VERIFY ID MODAL — NIN/BVN number or slip upload                   */}
      {/* ================================================================ */}
      <VerifyIdModal
        open={verifyOpen}
        onClose={closeVerify}
        returnFocusRef={verifyTriggerRef}
        idType={idType}
        onIdTypeChange={(next) => {
          setIdType(next);
          setError("");
          setUploadError("");
        }}
        idNumber={idNumber}
        onIdNumberChange={setIdNumber}
        slip={slip}
        uploadError={uploadError}
        uploading={uploading}
        onUploadFile={(file) => void uploadDocument(file)}
        onRemoveDocument={removeDocument}
        autoVerify={autoVerify}
        submitting={submitting}
        error={error}
        done={done}
        doneMessage={
          state.kycStatus === "verified"
            ? "Your ID is verified — withdrawals are unlocked."
            : "ID sent. We usually review checks within one working day."
        }
        onSubmit={() => void submitId()}
      />

      {/* ================================================================ */}
      {/* MANAGE TWO-FACTOR MODAL                                          */}
      {/* ================================================================ */}
      <ManageTwoFactorModal
        open={modalOpen}
        onClose={closeModal}
        returnFocusRef={manageTriggerRef}
        method={state.twoFaMethod}
        options={TWO_FA_OPTIONS}
        busy={busy}
        error={error}
        done={done}
        doneMessage={doneMessage}
        totp={secret && otpauth ? { secret, otpauth, code } : null}
        onTotpCodeChange={setCode}
        onTotpBegin={() => void begin()}
        onTotpConfirm={() => void confirm()}
        onTotpCancel={() => {
          setSecret(null);
          setOtpauth(null);
          setCode("");
          setError("");
        }}
        onSelectMethod={(value) => void switchMethod(value)}
        totpSwitch={{ needed: totpProofNeeded, code: totpSwitchCode }}
        onTotpSwitchCodeChange={setTotpSwitchCode}
        onTotpSwitchConfirm={() => void switchMethod("totp", totpSwitchCode)}
        phone={{
          step: phoneStep,
          localDigits: phoneDigits,
          ready: phoneReady,
          verifiedAt: state.phoneVerifiedAt,
          sent: phoneSent,
          challengeCode: phoneCode,
        }}
        onPhoneChange={setPhone}
        onPhoneCodeChange={setPhoneCode}
        onSendPhoneCode={() => void sendPhoneCode()}
        onConfirmPhoneCode={() => void confirmPhoneCode()}
        onChangePhoneNumber={() => {
          setPhoneStep("sent");
          setPhoneCode("");
          setError("");
        }}
      />
    </>
  );
}
