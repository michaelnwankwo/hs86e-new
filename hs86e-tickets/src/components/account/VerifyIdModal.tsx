"use client";

/**
 * VerifyIdModal — the "Verify ID" dialog.
 *
 * WHY THIS EXISTS
 *   The Verify ID button used to POST { documentType: "other" } straight from
 *   the click handler, with no input and no confirmation, which flipped
 *   kyc_status to 'pending' on an accidental click and wrote a submission row
 *   with no evidence in it. This dialog is the replacement: the customer picks
 *   NIN or BVN, reads what a valid slip looks like, optionally uploads one, and
 *   can always fall back to typing the 11-digit number.
 *
 * PRESENTATION VS BEHAVIOUR
 *   Same split as ManageTwoFactorModal: the parent (KycSection) owns every
 *   piece of state and every network call. This component renders and handles
 *   accessibility only, so the request contracts stay in one place.
 *
 * Accessibility / behaviour:
 *   · role="dialog" aria-modal + aria-labelledby/aria-describedby
 *   · focus moves into the dialog on open, Tab is trapped, focus returns to the
 *     trigger on close
 *   · Escape, the × button, the footer close button and a backdrop click all close
 *   · page scroll locked while open (shared ref-counted hook)
 *
 * Evidence gating (mirrors the server, which enforces it independently):
 *   submit stays disabled until there is a valid 11-digit number OR an uploaded
 *   slip. "No empty submissions" is enforced in the UI, in the route, and in
 *   hs86e_submit_kyc.
 *
 * Viewport: bottom sheet under 640px, centred dialog at and above it. The body
 * scrolls, the header and footer never do, so a tall upload/sample section on a
 * short phone cannot push the primary action out of reach.
 *
 * z-index: z-[75], matching the Manage-two-factor dialog and sitting above the
 * floating bottom dock (z-30) and page modals (z-50).
 */

import { useCallback, useEffect, useId, useRef } from "react";
import { AlertTriangle, Check, FileText, Loader2, ShieldCheck, Trash2, Upload, X } from "lucide-react";
import { useScrollLock } from "@/hooks/useScrollLock";

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

export type VerifyIdType = "nin" | "bvn";

export type VerifySlip = {
  path: string;
  name: string;
  mime: string;
  bytes: number;
} | null;

type VerifyIdModalProps = {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  idType: VerifyIdType;
  onIdTypeChange: (type: VerifyIdType) => void;
  /** Raw digits only, max 11. */
  idNumber: string;
  onIdNumberChange: (value: string) => void;
  slip: VerifySlip;
  uploadError: string;
  uploading: boolean;
  onUploadFile: (file: File) => void;
  onRemoveDocument: () => void;
  /**
   * True when the provider is configured, so the primary action verifies
   * instantly instead of queuing for review. Only the copy changes.
   */
  autoVerify: boolean;
  submitting: boolean;
  error: string;
  done: boolean;
  doneMessage: string;
  onSubmit: () => void;
};

function SectionCard({ children }: { children: React.ReactNode }) {
  return <div className="rounded-xl border border-gold/25 bg-[#0b0b0b] p-4">{children}</div>;
}

/**
 * A drawing of a valid Nigerian NIN slip, so "upload your slip" is not an
 * abstract instruction. Inline SVG on purpose: no external asset to load, works
 * under the app's CSP, and stays crisp at every size.
 */
function SlipSample() {
  return (
    <svg
      role="img"
      aria-label="Sample slip: a card with the holder's photo, full name and an 11-digit identification number printed below the header."
      viewBox="0 0 240 132"
      className="h-auto w-full max-w-[240px]"
    >
      <rect x="1" y="1" width="238" height="130" rx="10" fill="#0f0f0f" stroke="#d4af37" strokeOpacity="0.45" />
      <rect x="1" y="1" width="238" height="26" rx="10" fill="#d4af37" fillOpacity="0.14" />
      <rect x="1" y="19" width="238" height="8" fill="#0f0f0f" fillOpacity="0" />
      <text x="12" y="18" fill="#d4af37" fontSize="9" fontWeight="700" letterSpacing="1.4">
        NATIONAL IDENTITY SLIP
      </text>
      <rect x="12" y="36" width="46" height="58" rx="4" fill="#d4af37" fillOpacity="0.10" stroke="#d4af37" strokeOpacity="0.35" />
      <circle cx="35" cy="57" r="10" fill="#d4af37" fillOpacity="0.28" />
      <path d="M20 88c3-11 10-16 15-16s12 5 15 16z" fill="#d4af37" fillOpacity="0.28" />
      <rect x="68" y="38" width="118" height="7" rx="3.5" fill="#d4af37" fillOpacity="0.30" />
      <rect x="68" y="52" width="92" height="7" rx="3.5" fill="#d4af37" fillOpacity="0.20" />
      <rect x="68" y="66" width="104" height="7" rx="3.5" fill="#d4af37" fillOpacity="0.20" />
      <text x="68" y="97" fill="#9a9a9a" fontSize="7" letterSpacing="0.6">
        ID NUMBER
      </text>
      <text x="68" y="112" fill="#f5f5f5" fontSize="13" fontWeight="700" letterSpacing="2.2">
        1234 567 8901
      </text>
      <rect x="12" y="120" width="216" height="3" rx="1.5" fill="#d4af37" fillOpacity="0.18" />
    </svg>
  );
}

export function VerifyIdModal({
  open,
  onClose,
  returnFocusRef,
  idType,
  onIdTypeChange,
  idNumber,
  onIdNumberChange,
  slip,
  uploadError,
  uploading,
  onUploadFile,
  onRemoveDocument,
  autoVerify,
  submitting,
  error,
  done,
  doneMessage,
  onSubmit,
}: VerifyIdModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstFieldRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useScrollLock(open);

  const close = useCallback(() => {
    onClose();
    requestAnimationFrame(() => returnFocusRef?.current?.focus());
  }, [onClose, returnFocusRef]);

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

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      (firstFieldRef.current ?? dialogRef.current)?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!open) return null;

  const label = idType === "nin" ? "NIN" : "BVN";
  const digits = idNumber.replace(/\D/g, "").slice(0, 11);
  const numberValid = digits.length === 11;
  const hasSlip = Boolean(slip);
  // Minimum evidence — the whole point of this dialog.
  const canSubmit = (numberValid || hasSlip) && !submitting && !uploading && !done;
  const showNumberHint = digits.length > 0 && digits.length < 11;

  return (
    <div className="fixed inset-0 z-[75] flex items-end justify-center sm:items-center">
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
        {/* Header — fixed */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-gold/10 p-5 sm:p-6 sm:pb-4">
          <div className="min-w-0">
            <h2 id={titleId} className="font-display text-xl text-ink">
              Verify ID
            </h2>
            <p id={descriptionId} className="mt-1 text-sm leading-relaxed text-ink-muted">
              Enter your {label} number or upload a photo of your slip.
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
          {/* ---------------- Section 1 — document type ---------------- */}
          <SectionCard>
            <p className="text-xs font-semibold uppercase tracking-wider text-gold">Document</p>
            <div role="group" aria-label="Document type" className="mt-2.5 flex flex-wrap gap-2.5">
              {(["nin", "bvn"] as const).map((type, index) => {
                const active = idType === type;
                return (
                  <button
                    key={type}
                    ref={index === 0 ? firstFieldRef : undefined}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onIdTypeChange(type)}
                    disabled={submitting || done}
                    className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 text-sm font-semibold transition-colors disabled:opacity-50 ${
                      active
                        ? "border-gold bg-gold/15 text-gold"
                        : "border-gold/25 text-ink-muted hover:border-gold/40 hover:text-ink"
                    }`}
                  >
                    {active && <Check className="h-4 w-4 shrink-0" aria-hidden />}
                    {type === "nin" ? "NIN (National ID)" : "BVN (Bank Verification)"}
                  </button>
                );
              })}
            </div>
            <p className="mt-2.5 text-xs leading-relaxed text-ink-muted">
              Your {label} is an 11-digit number. We never store the full number — only the last
              four digits, so you can see which ID is on file.
            </p>
          </SectionCard>

          {/* ---------------- Section 2 — number entry ---------------- */}
          <SectionCard>
            <label htmlFor={`${titleId}-number`} className="text-xs font-semibold uppercase tracking-wider text-gold">
              Enter your {label}
            </label>
            <input
              id={`${titleId}-number`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              maxLength={11}
              placeholder="12345678901"
              value={digits}
              disabled={submitting || done}
              onChange={(event) => onIdNumberChange(event.target.value.replace(/\D/g, "").slice(0, 11))}
              aria-describedby={`${titleId}-number-help`}
              aria-invalid={showNumberHint}
              className="mt-2 w-full min-h-11 rounded-xl border border-gold/25 bg-[#0f0f0f] px-3.5 text-base tracking-[0.18em] text-ink placeholder:tracking-normal placeholder:text-ink-muted/50 focus:border-gold/60 focus:outline-none focus:ring-2 focus:ring-gold/25 disabled:opacity-60"
            />
            <p id={`${titleId}-number-help`} className="mt-2 text-xs leading-relaxed text-ink-muted">
              {showNumberHint
                ? `${digits.length} of 11 digits entered.`
                : `Don't have your slip? Enter your 11-digit ${label} instead — no upload needed.`}
            </p>
          </SectionCard>

          {/* ---------------- Section 3 — slip upload + sample ------------- */}
          <SectionCard>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-wider text-gold">
                  Upload your slip <span className="font-normal normal-case tracking-normal text-ink-muted">(optional)</span>
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                  JPG, PNG, WebP or PDF · up to 4MB. Your file is stored privately and only reviewed
                  by our team.
                </p>
              </div>
            </div>

            {/* What a valid slip looks like */}
            <div className="mt-3 flex items-center gap-3 rounded-lg border border-gold/15 bg-[#0f0f0f] p-2.5">
              <div className="shrink-0">
                <SlipSample />
              </div>
              <div className="min-w-0 text-xs leading-relaxed text-ink-muted">
                <p className="font-semibold text-ink">What a valid slip looks like</p>
                <p className="mt-1">
                  Card or printed slip with your photo, full name and the 11-digit number. Check the
                  number is sharp and fully in frame.
                </p>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) onUploadFile(file);
                // Allow re-picking the same file after a rejection.
                event.target.value = "";
              }}
            />

            {slip ? (
              <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-emerald-400/30 bg-emerald-500/5 px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                  <div className="min-w-0">
                    <p className="truncate text-sm text-ink">{slip.name}</p>
                    <p className="text-xs text-ink-muted">
                      {(slip.bytes / 1024).toFixed(0)} KB · uploaded
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onRemoveDocument}
                  disabled={submitting || done}
                  aria-label="Remove uploaded slip"
                  className="shrink-0 rounded-lg p-2 text-ink-muted transition-colors hover:bg-white/5 hover:text-danger-bright disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || submitting || done}
                className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-dashed border-gold/35 px-4 py-2.5 text-sm font-semibold text-gold transition-colors hover:border-gold/60 hover:bg-gold/5 disabled:opacity-50"
              >
                {uploading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Uploading…
                  </>
                ) : (
                  <>
                    <Upload className="h-4 w-4 shrink-0" aria-hidden /> Choose a file
                  </>
                )}
              </button>
            )}

            {uploadError && (
              <p role="alert" className="mt-2 text-xs leading-relaxed text-danger-bright">
                {uploadError}
              </p>
            )}
          </SectionCard>

          {error && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-danger-bright/30 bg-danger/10 px-4 py-3 text-sm text-danger-bright"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0">{error}</span>
            </p>
          )}

          {done && (
            <p
              role="status"
              className="flex items-start gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-400"
            >
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0">{doneMessage}</span>
            </p>
          )}
        </div>

        {/* Footer — fixed, always reachable */}
        <div className="shrink-0 space-y-2 border-t border-gold/10 p-5 sm:p-6 sm:pt-4">
          {done ? (
            <button
              type="button"
              onClick={close}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-gold px-4 text-sm font-semibold text-[#111111] transition-opacity hover:opacity-90"
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onSubmit}
                disabled={!canSubmit}
                className="inline-flex min-h-11 w-full items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-gold px-4 text-sm font-semibold text-[#111111] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Checking…
                  </>
                ) : autoVerify && numberValid ? (
                  "Verify now"
                ) : (
                  "Submit for review"
                )}
              </button>
              {!canSubmit && (
                <p className="text-center text-[11px] leading-relaxed text-ink-muted">
                  Enter your 11-digit {label} or upload a slip to continue.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
