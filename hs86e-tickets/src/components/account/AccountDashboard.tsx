"use client";

import { useState } from "react";
import { Loader2, Ticket } from "lucide-react";
import { useCustomerAccount } from "@/components/account/CustomerAccountContext";
import { WalletPanel } from "@/components/wallet/WalletPanel";
import { AccountTicketStack } from "@/components/account/AccountTicketStack";
import { GuestAccountPanel } from "@/components/account/GuestAccountPanel";
import { PasswordResetSection } from "@/components/account/PasswordResetSection";
import { AccountInstallRow } from "@/components/account/AccountInstallRow";
import { KycSection } from "@/components/account/KycSection";

function SigningOutSplash() {
  return (
    <main
      role="status"
      aria-live="polite"
      className="flex min-h-[72dvh] w-full flex-col items-center justify-center gap-4 px-4"
    >
      <Loader2 className="h-8 w-8 animate-spin text-gold" aria-hidden />
      <p className="text-xs font-semibold uppercase tracking-[0.22em] text-gold">
        Signing you out…
      </p>
      <Ticket className="h-5 w-5 text-gold/40" aria-hidden />
    </main>
  );
}

export function AccountDashboard() {
  const account = useCustomerAccount();
  const [logoutWarning, setLogoutWarning] = useState("");
  const [leaving, setLeaving] = useState(false);

  async function signOut() {
    if (leaving) return;
    setLogoutWarning("");
    setLeaving(true);
    try {
      // Best-effort revoke + cookie clear; never block the exit on it.
      await account.logout();
    } catch {
      setLogoutWarning("Signed out on this device.");
    } finally {
      // Hard navigation: forces the server to re-check the cleared cookie and
      // drops all client/PWA state — the user can never land on a frozen
      // authenticated shell again.
      window.location.assign("/events");
    }
  }

  // While the exit is in flight, show a deliberate splash — never a blank.
  if (leaving) return <SigningOutSplash />;

  // Signed-out visitor who stayed on the page: clean guest fallback.
  if (account.status !== "signed_in") {
    return <GuestAccountPanel notice={logoutWarning || undefined} />;
  }

  const { user } = account.session;

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4 sm:space-y-6">
      <header className="rounded-2xl border border-gold/20 bg-surface-raised/70 p-4 backdrop-blur-md sm:p-6"><p className="text-xs font-semibold uppercase tracking-[.18em] text-gold">Account</p><h1 className="mt-1 font-display text-3xl text-ink">Welcome, {user.name}</h1><p className="mt-1 text-sm text-ink-muted">{user.email}</p></header>
      <WalletPanel />
      <KycSection />
      <AccountTicketStack />
      {/* Ultra-clean side-by-side row: the only two account actions, left-aligned.
          Wraps to one action per line below 640px so neither link ever clips. */}
      <div className="flex flex-col items-start gap-x-8 gap-y-1 sm:flex-row sm:items-center">
        <PasswordResetSection />
        <AccountInstallRow />
      </div>
      {logoutWarning && <p role="alert" className="text-sm text-danger-bright">{logoutWarning}</p>}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <button type="button" onClick={() => void signOut()} className="min-h-11 w-full rounded-xl border border-gold/20 px-4 text-sm text-ink-muted transition-colors hover:border-gold/40 hover:text-ink sm:w-auto">Sign out</button>
        <button
          type="button"
          onClick={() => {
            if (!window.confirm("Delete your account and sign out? This cannot be undone.")) return;
            setLeaving(true);
            void fetch("/api/account/delete", { method: "POST" }).finally(() => {
              window.location.assign("/events");
            });
          }}
          className="min-h-11 w-full rounded-xl border border-red-500/30 px-4 text-sm text-red-500 transition-colors hover:border-red-500/50 hover:text-red-400 sm:w-auto"
        >
          Delete account
        </button>
      </div>
    </section>
  );
}
