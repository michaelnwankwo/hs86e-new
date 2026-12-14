import { getEnvSafe } from "@/lib/env";

const FLW_API = "https://api.flutterwave.com/v3";

/** One selectable bank in the picker. `code` is Flutterwave's `account_bank`. */
export type BankOption = {
  /** Flutterwave bank code — the exact value sent as `account_bank`. */
  code: string;
  /** Flutterwave's official display name. */
  name: string;
  /** Short label for chips and the collapsed input, e.g. "GTBank". */
  shortName?: string;
  /** True for the handful we surface before the customer types anything. */
  popular?: boolean;
  /** Finech/OPay-style handler: worth flagging because codes are easy to mix up. */
  mobileMoney?: boolean;
};

type FlwBank = {
  id?: number;
  code?: string;
  name?: string;
};

/**
 * Fallback catalogue.
 *
 * ORDER MATTERS: this is a curated list, not a dump. When Flutterwave is
 * unreachable the customer still needs to be able to withdraw, so the list must
 * be good enough to cover the overwhelming majority of Nigerian retail banking.
 *
 * The codes are Flutterwave's `account_bank` values, NOT the NIBSS/sort codes
 * that people often quote — the two disagree for several banks (Access and
 * GTBank are the classic traps), which is exactly why manual entry caused
 * "Account resolve failed".
 *
 * Anything not in this list is still reachable by typing its name once the live
 * list loads; the fallback is a safety net, not a replacement.
 */
export const FALLBACK_BANKS_NG: BankOption[] = [
  { code: "044", name: "Access Bank", shortName: "Access", popular: true },
  { code: "063", name: "Access Bank (Diamond)", shortName: "Diamond" },
  { code: "035A", name: "ALAT by WEMA", shortName: "ALAT" },
  { code: "401", name: "ASO Savings and Loans", shortName: "ASO" },
  { code: "050", name: "Ecobank Nigeria", shortName: "Ecobank", popular: true },
  { code: "084", name: "Enterprise Bank", shortName: "Enterprise" },
  { code: "070", name: "Fidelity Bank", shortName: "Fidelity", popular: true },
  { code: "011", name: "First Bank of Nigeria", shortName: "First Bank", popular: true },
  { code: "214", name: "First City Monument Bank", shortName: "FCMB" },
  { code: "501", name: "FSDH Merchant Bank", shortName: "FSDH" },
  { code: "00103", name: "Globus Bank", shortName: "Globus" },
  { code: "058", name: "Guaranty Trust Bank", shortName: "GTBank", popular: true },
  { code: "030", name: "Heritage Bank", shortName: "Heritage" },
  { code: "301", name: "Jaiz Bank", shortName: "Jaiz" },
  { code: "082", name: "Keystone Bank", shortName: "Keystone" },
  { code: "50211", name: "Kuda Bank", shortName: "Kuda", popular: true, mobileMoney: true },
  { code: "50515", name: "Moniepoint MFB", shortName: "Moniepoint", popular: true, mobileMoney: true },
  { code: "999992", name: "OPay Digital Services (OPay)", shortName: "OPay", popular: true, mobileMoney: true },
  { code: "100002", name: "Paga", shortName: "Paga", mobileMoney: true },
  { code: "999991", name: "PalmPay", shortName: "PalmPay", popular: true, mobileMoney: true },
  { code: "076", name: "Polaris Bank", shortName: "Polaris" },
  { code: "101", name: "Providus Bank", shortName: "Providus" },
  { code: "221", name: "Stanbic IBTC Bank", shortName: "Stanbic IBTC", popular: true },
  { code: "068", name: "Standard Chartered Bank", shortName: "Standard Chartered" },
  { code: "232", name: "Sterling Bank", shortName: "Sterling" },
  { code: "100", name: "Suntrust Bank", shortName: "Suntrust" },
  { code: "032", name: "Union Bank of Nigeria", shortName: "Union Bank" },
  { code: "033", name: "United Bank for Africa", shortName: "UBA", popular: true },
  { code: "215", name: "Unity Bank", shortName: "Unity" },
  { code: "035", name: "Wema Bank", shortName: "Wema", popular: true },
  { code: "057", name: "Zenith Bank", shortName: "Zenith", popular: true },
];

/** Cache TTL. Bank lists change rarely; 12h keeps the picker instant all day. */
const TTL_MS = 12 * 60 * 60 * 1000;

type Cache = { at: number; banks: BankOption[]; live: boolean };
let cache: Cache | null = null;
/** Single-flight: concurrent cold requests must not each hit Flutterwave. */
let inflight: Promise<Cache> | null = null;

/**
 * Dedupe by code and drop entries Flutterwave returns without a usable code —
 * a bank with no code cannot be an `account_bank`, so offering it would just
 * produce the same failure this feature exists to remove.
 */
function normalise(rows: FlwBank[]): BankOption[] {
  const seen = new Map<string, BankOption>();
  const popularCodes = new Set(FALLBACK_BANKS_NG.filter((b) => b.popular).map((b) => b.code));

  for (const row of rows) {
    const code = typeof row.code === "string" ? row.code.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!code || !name) continue;
    if (seen.has(code)) continue;

    // Match the curated list so live data still shows familiar short names and
    // the same "popular" ordering the fallback uses.
    const known = FALLBACK_BANKS_NG.find((b) => b.code === code);
    seen.set(code, {
      code,
      name,
      shortName: known?.shortName,
      popular: popularCodes.has(code),
      mobileMoney: known?.mobileMoney ?? isMobileMoneyName(name),
    });
  }
  return [...seen.values()];
}

function isMobileMoneyName(name: string): boolean {
  return /opay|palmpay|kuda|moniepoint|paga|fairmoney|sparkle|vfd|carbon|momo|wallet|microfinance/i.test(
    name,
  );
}

/** Alphabetical, but the popular row order is preserved for the first group. */
function sortBanks(banks: BankOption[]): BankOption[] {
  return [...banks].sort((a, b) => {
    if (Boolean(b.popular) !== Boolean(a.popular)) return a.popular ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function fetchLive(): Promise<BankOption[] | null> {
  const secret = getEnvSafe().FLW_SECRET_KEY;
  if (!secret) return null;
  try {
    const res = await fetch(`${FLW_API}/banks/NG`, {
      headers: { Authorization: `Bearer ${secret}` },
      // Next's fetch cache would cache the secret-bearing request indefinitely;
      // we keep our own TTL instead so failures are retried promptly.
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      console.error(`[hs86e] bank list unavailable: HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as { status?: string; data?: FlwBank[] };
    if (body?.status !== "success" || !Array.isArray(body.data)) return null;
    const banks = normalise(body.data);
    // A suspiciously short list usually means a partial/error payload; prefer
    // the curated fallback over silently hiding most Nigerian banks.
    if (banks.length < 20) {
      console.error(`[hs86e] bank list too short (${banks.length}); using fallback`);
      return null;
    }
    return sortBanks(banks);
  } catch (err) {
    console.error("[hs86e] bank list fetch failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The bank catalogue, live where possible.
 *
 * Returns Flutterwave's real list when reachable, otherwise the curated
 * fallback. Never throws: the withdrawal form must open even if Flutterwave is
 * having a bad day.
 */
export async function getNgBanks(): Promise<{ banks: BankOption[]; live: boolean }> {
  if (cache && Date.now() - cache.at < TTL_MS) {
    return { banks: cache.banks, live: cache.live };
  }
  if (inflight) {
    const done = await inflight;
    return { banks: done.banks, live: done.live };
  }

  inflight = (async () => {
    const live = await fetchLive();
    const next: Cache = live
      ? { at: Date.now(), banks: live, live: true }
      : { at: Date.now(), banks: sortBanks(FALLBACK_BANKS_NG), live: false };
    cache = next;
    return next;
  })();

  try {
    const done = await inflight;
    return { banks: done.banks, live: done.live };
  } finally {
    inflight = null;
  }
}

/**
 * Is this code one Flutterwave will accept as `account_bank`?
 *
 * Two shapes are valid: the classic 3-4 digit codes ("058") and the longer
 * fintech codes ("999992", "50515"). Text is never valid — that is the case the
 * admin settle route previously had to explain by hand.
 */
export function isFlutterwaveBankCode(code: string): boolean {
  return /^\d{3,6}$/.test(code.trim());
}

/** Look a bank up by code, against the catalogue (live or fallback). */
export async function findBankByCode(code: string): Promise<BankOption | null> {
  const target = code.trim();
  if (!target) return null;
  const { banks } = await getNgBanks();
  return banks.find((b) => b.code === target) ?? null;
}
