"use client";

import { useCallback, useState } from "react";

interface WithdrawalRow {
  id: string;
  wallet_id: string;
  public_id: string;
  amount_minor: number;
  fee_minor: number;
  net_minor: number;
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: string;
  title: string;
  category: string | null;
  city: string | null;
  venue_name: string | null;
  starts_at: string;
  status: string;
  flyer_url: string | null;
  gallery_urls: string[];
  created_at: string;
}

/** One open item from GET /api/admin/kyc/submissions. */
interface KycRow {
  submissionId: string;
  userId: number;
  documentType: string;
  idType: "nin" | "bvn" | null;
  /** Masked only — e.g. "NIN-*******6789". The raw number never reaches the client. */
  idReference: string | null;
  hasDocument: boolean;
  /** 5-minute signed URL, null when no slip was attached. */
  documentUrl: string | null;
  documentMime: string | null;
  documentBytes: number | null;
  note: string | null;
  submittedAt: string;
  walletKycStatus: string;
}

function formatNaira(minor: number): string {
  return `\u20A6${Math.round(minor / 100).toLocaleString("en-NG")}`;
}

export default function AdminWithdrawalsPage() {
  const [pin, setPin] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [tab, setTab] = useState<"withdrawals" | "events" | "kyc">("withdrawals");
  const [rows, setRows] = useState<WithdrawalRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  // ---- KYC review queue ---------------------------------------------------
  const [kyc, setKyc] = useState<KycRow[]>([]);
  const [kycBusyId, setKycBusyId] = useState<string | null>(null);
  /** Rejection reason per submission; required before a reject is allowed. */
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async (adminPin: string) => {
    setLoading(true);
    setError(null);
    try {
      const [wRes, eRes, kRes] = await Promise.all([
        fetch("/api/admin/wallet/withdrawals", { headers: { "x-admin-pin": adminPin } }),
        fetch("/api/admin/events", { headers: { "x-admin-pin": adminPin } }),
        // The KYC queue is part of the same unlock, so ops see the whole
        // picture without a second PIN entry.
        fetch("/api/admin/kyc/submissions", { headers: { "x-admin-pin": adminPin } }),
      ]);
      const wData = (await wRes.json()) as { withdrawals?: WithdrawalRow[]; error?: string };
      if (!wRes.ok) {
        setError(wData.error || "Invalid admin PIN");
        setUnlocked(false);
        return;
      }
      const eData = (await eRes.json()) as { events?: EventRow[] };
      const kData = (await kRes.json().catch(() => ({}))) as { submissions?: KycRow[] };
      setRows(wData.withdrawals ?? []);
      setEvents(eData.events ?? []);
      setKyc(kData.submissions ?? []);
      setUnlocked(true);
    } catch {
      setError("Network error loading admin data");
    } finally {
      setLoading(false);
    }
  }, []);

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!pin.trim()) return;
    await loadAll(pin.trim());
  }

  async function handleSettleWithdrawal(ref: string, action: "approve" | "reject") {
    setBusyId(ref);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/wallet/withdrawals/${encodeURIComponent(ref)}/settle`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-pin": pin.trim() },
        body: JSON.stringify({ action }),
      });
      // A non-JSON error page must not turn into "Network error": keep the HTTP
      // status and show whatever the API put in `error` (provider reason included).
      const data = (await res.json().catch(() => ({}))) as { outcome?: string; error?: string; stage?: string };
      if (!res.ok) {
        setError(data.error || `Action failed (HTTP ${res.status})`);
        return;
      }
      setNotice(`${ref} marked ${data.outcome ?? action}.`);
      await loadAll(pin.trim());
    } catch {
      setError("Network error settling withdrawal");
    } finally {
      setBusyId(null);
    }
  }

  /**
   * Approve or reject one KYC submission.
   *
   * The server does the real work in one transaction (hs86e_kyc_decide):
   * submission rows + wallets.kyc_status move together, and approving records
   * method 'manual'. Rejecting requires a reason, which the customer then sees
   * on their account page instead of a bare "needs attention".
   */
  async function handleDecideKyc(row: KycRow, action: "approve" | "reject") {
    const reason = (reasons[row.submissionId] ?? "").trim();
    if (action === "reject" && reason.length < 4) {
      setError("Add a short reason before rejecting — the customer will see it.");
      return;
    }
    setKycBusyId(row.submissionId);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/admin/kyc/submissions/${encodeURIComponent(row.submissionId)}/settle`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-admin-pin": pin.trim() },
          body: JSON.stringify({ action, reason: action === "reject" ? reason : undefined }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string; kycStatus?: string; message?: string };
      if (!res.ok) {
        setError(data.message ?? data.error ?? "Action failed");
        return;
      }
      setNotice(`Customer #${row.userId} marked ${data.kycStatus ?? action}.`);
      setReasons((prev) => {
        const next = { ...prev };
        delete next[row.submissionId];
        return next;
      });
      await loadAll(pin.trim());
    } catch {
      setError("Network error recording the KYC decision");
    } finally {
      setKycBusyId(null);
    }
  }

  async function handleSettleEvent(id: string, action: "approve" | "reject" | "remove") {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/events/${encodeURIComponent(id)}/settle`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-pin": pin.trim() },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json()) as { status?: string; error?: string };
      if (!res.ok) {
        setError(data.error || "Action failed");
        return;
      }
      setNotice(`Event marked ${data.status ?? action}.`);
      await loadAll(pin.trim());
    } catch {
      setError("Network error updating event");
    } finally {
      setBusyId(null);
    }
  }

  const keypadDigits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4 sm:space-y-6">
      <header className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 backdrop-blur-md sm:p-6">
        <p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Admin</p>
        <h1 className="mt-1 font-display text-2xl text-ink">Approvals Console</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Review pending wallet withdrawals and submitted events.
        </p>
      </header>

      {!unlocked ? (
        <form onSubmit={(e) => void handleUnlock(e)} className="mx-auto w-full max-w-sm space-y-4 rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 sm:p-6">
          <label className="block text-sm text-ink-muted">
            Admin PIN
            <input
              type="password"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="Enter admin PIN"
              className="mt-2 w-full rounded-xl border border-gold/20 bg-surface px-3 py-2.5 text-center text-lg tracking-[0.35em] text-ink focus:border-gold/50 focus:outline-none"
            />
          </label>
          <div className="mx-auto grid w-fit grid-cols-3 gap-3">
            {keypadDigits.map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => setPin((prev) => prev + digit)}
                className="flex h-14 w-14 items-center justify-center rounded-full border border-gold/20 bg-surface/60 text-lg font-medium text-ink transition hover:border-gold/50 hover:bg-gold/10 active:scale-95"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setPin("")}
              className="flex h-14 w-14 items-center justify-center rounded-full border border-gold/10 bg-transparent text-xs font-medium text-ink-muted transition hover:border-gold/30 hover:text-ink active:scale-95"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setPin((prev) => prev + "0")}
              className="flex h-14 w-14 items-center justify-center rounded-full border border-gold/20 bg-surface/60 text-lg font-medium text-ink transition hover:border-gold/50 hover:bg-gold/10 active:scale-95"
            >
              0
            </button>
            <button
              type="button"
              onClick={() => setPin((prev) => prev.slice(0, -1))}
              className="flex h-14 w-14 items-center justify-center rounded-full border border-gold/10 bg-transparent text-xs font-medium text-ink-muted transition hover:border-gold/30 hover:text-ink active:scale-95"
            >
              Back
            </button>
          </div>
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <button
            type="submit"
            disabled={loading || !pin.trim()}
            className="min-h-11 w-full rounded-xl bg-gold px-5 text-sm font-semibold text-surface transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {loading ? "Checking..." : "Unlock"}
          </button>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex rounded-xl border border-gold/20 bg-surface-raised/70 p-1">
              <button
                type="button"
                onClick={() => setTab("withdrawals")}
                className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${tab === "withdrawals" ? "bg-gold text-surface" : "text-ink-muted hover:text-ink"}`}
              >
                Withdrawals ({rows.length})
              </button>
              <button
                type="button"
                onClick={() => setTab("events")}
                className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${tab === "events" ? "bg-gold text-surface" : "text-ink-muted hover:text-ink"}`}
              >
                Events ({events.length})
              </button>
              <button
                type="button"
                onClick={() => setTab("kyc")}
                className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${tab === "kyc" ? "bg-gold text-surface" : "text-ink-muted hover:text-ink"}`}
              >
                KYC ({kyc.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => void loadAll(pin.trim())}
              disabled={loading}
              className="min-h-10 rounded-xl border border-gold/20 px-4 text-sm text-ink-muted hover:border-gold/40 hover:text-ink"
            >
              {loading ? "Refreshing..." : "Refresh"}
            </button>
          </div>

          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          {notice && <p className="text-sm text-gold">{notice}</p>}

          {tab === "withdrawals" ? (
            rows.length === 0 ? (
              <p className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 text-sm text-ink-muted">No withdrawals found.</p>
            ) : (
              <div className="space-y-3">
                {rows.map((row) => (
                  <div key={row.id} className="flex flex-col gap-3 rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
                    <div className="space-y-1 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-ink">{formatNaira(row.net_minor)}</span>
                        <span className="text-xs text-ink-muted">(fee {formatNaira(row.fee_minor)})</span>
                        <span className="rounded-full border border-gold/20 px-2 py-0.5 text-xs uppercase text-gold">{row.status}</span>
                      </div>
                      <p className="break-words text-ink-muted">{row.account_name} - {row.bank_name} ({row.account_number})</p>
                      <p className="text-xs text-ink-muted">{row.public_id}</p>
                    </div>
                    {row.status === "reserved" && (
                      <div className="flex flex-wrap gap-2 sm:justify-end">
                        <button type="button" disabled={busyId === row.public_id} onClick={() => void handleSettleWithdrawal(row.public_id, "approve")} className="min-h-10 rounded-xl bg-gold px-4 text-xs font-semibold text-surface hover:opacity-90 disabled:opacity-50">
                          {busyId === row.public_id ? "Working..." : "Approve & Pay"}
                        </button>
                        <button type="button" disabled={busyId === row.public_id} onClick={() => void handleSettleWithdrawal(row.public_id, "reject")} className="min-h-10 rounded-xl border border-red-500/30 px-4 text-xs text-red-400 hover:border-red-500/50 hover:text-red-300 disabled:opacity-50">
                          Reject & Reverse
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )
          ) : tab === "kyc" ? (
            kyc.length === 0 ? (
              <p className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 text-sm text-ink-muted">
                No KYC submissions waiting for review.
              </p>
            ) : (
              <div className="space-y-3">
                {kyc.map((row) => {
                  const isPdf = row.documentMime === "application/pdf";
                  const label = row.idType === "bvn" ? "BVN" : row.idType === "nin" ? "NIN" : "ID";
                  return (
                    <div key={row.submissionId} className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 sm:p-5">
                      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 space-y-1.5 text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-ink">Customer #{row.userId}</span>
                            <span className="rounded-full border border-gold/20 px-2 py-0.5 text-xs uppercase text-gold">
                              {row.walletKycStatus}
                            </span>
                            <span className="rounded-full border border-gold/20 px-2 py-0.5 text-xs uppercase text-ink-muted">
                              {label}
                            </span>
                          </div>

                          {/* Masked reference only — the raw number is never sent to the client. */}
                          <p className="break-words text-ink-muted">
                            {row.idReference ?? "No number supplied — slip only"}
                          </p>

                          <p className="text-xs text-ink-muted">
                            {row.submittedAt ? new Date(row.submittedAt).toLocaleString() : ""}
                            {row.documentBytes ? ` · ${(row.documentBytes / 1024).toFixed(0)} KB` : ""}
                          </p>

                          {row.note && <p className="break-words text-xs text-ink-muted">{row.note}</p>}

                          {/* Private bucket: this is a 5-minute signed URL, not a public link. */}
                          {row.documentUrl ? (
                            <a
                              href={row.documentUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-gold/25 px-3 text-xs text-gold hover:border-gold/50 hover:bg-gold/5"
                            >
                              {isPdf ? "Open slip (PDF)" : "Open slip"} — link expires in 5 min
                            </a>
                          ) : (
                            <p className="text-xs text-ink-muted">No document attached</p>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-col gap-2 sm:w-64">
                          <button
                            type="button"
                            disabled={kycBusyId === row.submissionId}
                            onClick={() => void handleDecideKyc(row, "approve")}
                            className="min-h-10 rounded-xl bg-gold px-4 text-xs font-semibold text-surface hover:opacity-90 disabled:opacity-50"
                          >
                            {kycBusyId === row.submissionId ? "Working..." : "Approve"}
                          </button>
                          <input
                            type="text"
                            value={reasons[row.submissionId] ?? ""}
                            onChange={(event) =>
                              setReasons((prev) => ({ ...prev, [row.submissionId]: event.target.value }))
                            }
                            placeholder="Reason (required to reject)"
                            maxLength={500}
                            className="min-h-10 w-full rounded-xl border border-gold/20 bg-surface/60 px-3 text-xs text-ink placeholder:text-ink-muted/60 focus:border-gold/50 focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={kycBusyId === row.submissionId}
                            onClick={() => void handleDecideKyc(row, "reject")}
                            className="min-h-10 rounded-xl border border-red-500/30 px-4 text-xs text-red-400 hover:border-red-500/50 hover:text-red-300 disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : events.length === 0 ? (
            <p className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 text-sm text-ink-muted">No event submissions found.</p>
          ) : (
            <div className="space-y-3">
              {events.map((ev) => (
                <div key={ev.id} className="flex flex-col gap-3 rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
                  <div className="space-y-1 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-ink">{ev.title}</span>
                      <span className="rounded-full border border-gold/20 px-2 py-0.5 text-xs uppercase text-gold">{ev.status}</span>
                    </div>
                    <p className="text-ink-muted">{ev.category ?? "Event"} - {ev.venue_name ?? "TBA"} - {ev.city ?? ""}</p>
                    <p className="text-xs text-ink-muted">{new Date(ev.starts_at).toLocaleString()}</p>
                  </div>
                  {true && (
                    <div className="flex flex-wrap gap-2 sm:justify-end">
                      <button type="button" disabled={busyId === ev.id} onClick={() => void handleSettleEvent(ev.id, "approve")} className="min-h-10 rounded-xl bg-gold px-4 text-xs font-semibold text-surface hover:opacity-90 disabled:opacity-50">
                        {busyId === ev.id ? "Working..." : "Approve"}
                      </button>
                      <button type="button" disabled={busyId === ev.id} onClick={() => void handleSettleEvent(ev.id, "reject")} className="min-h-10 rounded-xl border border-red-500/30 px-4 text-xs text-red-400 hover:border-red-500/50 hover:text-red-300 disabled:opacity-50">
                        Reject
                      </button>
                      <button type="button" disabled={busyId === ev.id} onClick={() => { if (window.confirm("Remove this event?")) void handleSettleEvent(ev.id, "remove"); }} className="min-h-10 rounded-xl border border-red-500/30 px-4 text-xs text-red-400 hover:border-red-500/50 hover:text-red-300 disabled:opacity-50">
                        Remove
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}