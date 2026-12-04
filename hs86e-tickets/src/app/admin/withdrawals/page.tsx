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

function formatNaira(minor: number): string {
  return `₦${Math.round(minor / 100).toLocaleString("en-NG")}`;
}

export default function AdminWithdrawalsPage() {
  const [pin, setPin] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [rows, setRows] = useState<WithdrawalRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyRef, setBusyRef] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWithdrawals = useCallback(async (adminPin: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/wallet/withdrawals", {
        headers: { "x-admin-pin": adminPin },
      });
      const data = (await res.json()) as { withdrawals?: WithdrawalRow[]; error?: string };
      if (!res.ok) {
        setError(data.error || "Failed to load withdrawals");
        setUnlocked(false);
        return;
      }
      setRows(data.withdrawals ?? []);
      setUnlocked(true);
    } catch {
      setError("Network error loading withdrawals");
    } finally {
      setLoading(false);
    }
  }, []);

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!pin.trim()) return;
    await loadWithdrawals(pin.trim());
  }

  async function handleSettle(ref: string, action: "approve" | "reject") {
    setBusyRef(ref);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/wallet/withdrawals/${encodeURIComponent(ref)}/settle`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-pin": pin.trim(),
        },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json()) as { ok?: boolean; outcome?: string; error?: string };
      if (!res.ok) {
        setError(data.error || "Action failed");
        return;
      }
      setNotice(`${ref} marked ${data.outcome ?? action}.`);
      await loadWithdrawals(pin.trim());
    } catch {
      setError("Network error settling withdrawal");
    } finally {
      setBusyRef(null);
    }
  }

  const keypadDigits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  return (
    <section className="mx-auto w-full max-w-4xl space-y-6 px-4 py-8 sm:px-6">
      <header className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 backdrop-blur-md">
        <p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Admin</p>
        <h1 className="mt-1 font-display text-2xl text-ink">Withdrawal Approvals</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Review pending wallet withdrawals and trigger Flutterwave payouts or reversals.
        </p>
      </header>

      {!unlocked ? (
        <form onSubmit={(e) => void handleUnlock(e)} className="mx-auto max-w-sm rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 space-y-4">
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
          <div className="grid grid-cols-3 gap-2">
            {keypadDigits.map((digit) => (
              <button
                key={digit}
                type="button"
                onClick={() => setPin((prev) => prev + digit)}
                className="min-h-12 rounded-xl border border-gold/20 bg-surface text-base font-semibold text-ink hover:border-gold/40"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setPin("")}
              className="min-h-12 rounded-xl border border-gold/20 bg-surface text-xs font-medium text-ink-muted hover:border-gold/40 hover:text-ink"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setPin((prev) => prev + "0")}
              className="min-h-12 rounded-xl border border-gold/20 bg-surface text-base font-semibold text-ink hover:border-gold/40"
            >
              0
            </button>
            <button
              type="button"
              onClick={() => setPin((prev) => prev.slice(0, -1))}
              className="min-h-12 rounded-xl border border-gold/20 bg-surface text-xs font-medium text-ink-muted hover:border-gold/40 hover:text-ink"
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
          <div className="flex items-center justify-between">
            <p className="text-sm text-ink-muted">{rows.length} withdrawal(s)</p>
            <button
              type="button"
              onClick={() => void loadWithdrawals(pin.trim())}
              disabled={loading}
              className="min-h-10 rounded-xl border border-gold/20 px-4 text-sm text-ink-muted hover:border-gold/40 hover:text-ink"
            >
              {loading ? "Refreshing..." : "Refresh"}
            </button>
          </div>

          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          {notice && <p className="text-sm text-gold">{notice}</p>}

          {rows.length === 0 ? (
            <p className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-5 text-sm text-ink-muted">
              No withdrawals found.
            </p>
          ) : (
            <div className="space-y-3">
              {rows.map((row) => (
                <div
                  key={row.id}
                  className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="space-y-1 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-ink">{formatNaira(row.net_minor)}</span>
                      <span className="text-xs text-ink-muted">(fee {formatNaira(row.fee_minor)})</span>
                      <span className="rounded-full border border-gold/20 px-2 py-0.5 text-xs uppercase text-gold">
                        {row.status}
                      </span>
                    </div>
                    <p className="text-ink-muted">
                      {row.account_name} · {row.bank_name} ({row.account_number})
                    </p>
                    <p className="text-xs text-ink-muted">{row.public_id}</p>
                  </div>

                  {row.status === "reserved" && (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busyRef === row.public_id}
                        onClick={() => void handleSettle(row.public_id, "approve")}
                        className="min-h-10 rounded-xl bg-gold px-4 text-xs font-semibold text-surface hover:opacity-90 disabled:opacity-50"
                      >
                        {busyRef === row.public_id ? "Working..." : "Approve & Pay"}
                      </button>
                      <button
                        type="button"
                        disabled={busyRef === row.public_id}
                        onClick={() => void handleSettle(row.public_id, "reject")}
                        className="min-h-10 rounded-xl border border-red-500/30 px-4 text-xs text-red-400 hover:border-red-500/50 hover:text-red-300 disabled:opacity-50"
                      >
                        Reject & Reverse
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