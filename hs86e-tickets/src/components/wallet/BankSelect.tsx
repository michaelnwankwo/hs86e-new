"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

export type BankOption = {
  code: string;
  name: string;
  shortName?: string;
  popular?: boolean;
  mobileMoney?: boolean;
};

type Props = {
  /** Selected Flutterwave code, or "" when nothing is chosen. */
  value: string;
  /** Called with the whole bank, so the caller can store name + code together. */
  onChange: (bank: BankOption | null) => void;
  disabled?: boolean;
  /** Rendered under the field when the parent wants to show a validation error. */
  error?: string;
};

/** Fetch once per page load; the server already caches for 12h. */
let cache: { banks: BankOption[]; live: boolean } | null = null;

/** Loose match so "gt", "gtb", "guaranty" and "058" all find GTBank. */
function score(bank: BankOption, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;

  const name = bank.name.toLowerCase();
  const short = (bank.shortName ?? "").toLowerCase();

  if (bank.code === q) return 100;
  if (short === q) return 95;
  if (name === q) return 90;
  if (short.startsWith(q)) return 80;
  if (name.startsWith(q)) return 70;
  // Word-boundary prefix: "bank" should not surface every "... Bank" above
  // "Zenith", but "guaranty" must still match "Guaranty Trust Bank".
  if (name.split(/[\s()-]+/).some((w) => w.startsWith(q))) return 55;
  if (short.includes(q)) return 40;
  if (name.includes(q)) return 30;
  // Multi-word queries: every token must appear somewhere ("access bank").
  const tokens = q.split(/\s+/);
  if (tokens.length > 1 && tokens.every((t) => name.includes(t) || short.includes(t))) return 35;
  return 0;
}

export function BankSelect({ value, onChange, disabled, error }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [banks, setBanks] = useState<BankOption[]>(cache?.banks ?? []);
  const [live, setLive] = useState<boolean>(cache?.live ?? true);
  const [loading, setLoading] = useState(!cache);
  const [loadError, setLoadError] = useState("");
  const [active, setActive] = useState(0);

  const listId = useId();
  const inputId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const selected = useMemo(() => banks.find((b) => b.code === value) ?? null, [banks, value]);

  // ---- load the catalogue once ----
  useEffect(() => {
    if (cache) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/banks/ng");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { banks?: BankOption[]; live?: boolean };
        if (!Array.isArray(body.banks) || body.banks.length === 0) throw new Error("empty list");
        cache = { banks: body.banks, live: Boolean(body.live) };
        if (cancelled) return;
        setBanks(body.banks);
        setLive(Boolean(body.live));
      } catch (err) {
        if (cancelled) return;
        // The dropdown still works: it just says so, rather than pretending to
        // have a complete list and letting the customer pick nothing.
        setLoadError(
          err instanceof Error && err.message === "empty list"
            ? "Could not load the bank list. Check your connection and reopen this window."
            : "Could not load the bank list. Check your connection and reopen this window.",
        );
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---- close on outside click / Escape ----
  useEffect(() => {
    if (!open) return;
    function onDocPointer(e: MouseEvent | TouchEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocPointer);
    document.addEventListener("touchstart", onDocPointer);
    return () => {
      document.removeEventListener("mousedown", onDocPointer);
      document.removeEventListener("touchstart", onDocPointer);
    };
  }, [open]);

  const results = useMemo(() => {
    if (!query.trim()) {
      // Nothing typed: show the curated shortlist, not 200+ banks.
      const popular = banks.filter((b) => b.popular);
      return popular.length > 0 ? [...popular, ...banks.filter((b) => !b.popular).slice(0, 12)] : banks.slice(0, 20);
    }
    return banks
      .map((b) => ({ b, s: score(b, query) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s || x.b.name.localeCompare(y.b.name))
      .map((x) => x.b)
      .slice(0, 40);
  }, [banks, query]);

  // Keep the highlight in range as the list changes.
  useEffect(() => {
    setActive((a) => (a === 0 ? 0 : Math.min(a, Math.max(0, results.length - 1))));
  }, [results.length]);

  const commit = useCallback(
    (bank: BankOption) => {
      onChange(bank);
      setOpen(false);
      setQuery("");
      setActive(0);
      inputRef.current?.blur();
    },
    [onChange],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!open) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = results[active];
      if (pick) commit(pick);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      setQuery("");
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  // Scroll the highlighted row into view without moving the page.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.children[active] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const displayValue = open ? query : selected ? selected.name : "";

  return (
    <div ref={wrapRef} className="relative">
      <label htmlFor={inputId} className="mt-4 block text-xs font-semibold uppercase tracking-wider text-gold">
        Bank
      </label>

      <div className="relative mt-2">
        <input
          id={inputId}
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && results[active] ? `${listId}-${results[active].code}` : undefined}
          aria-invalid={Boolean(error)}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={loading ? "Loading banks…" : "Type to search, e.g. OPay"}
          value={displayValue}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={onKeyDown}
          className={[
            "min-h-12 w-full rounded-xl border bg-[#0b0b0b] px-4 pr-11 text-base text-ink",
            "outline-none transition-colors placeholder:text-ink-muted/70",
            error ? "border-danger-bright/60" : "border-gold/25 focus:border-gold/60",
            disabled ? "opacity-50" : "",
          ].join(" ")}
        />

        {/* Chevron / clear. Both are decorative for AT; the input carries state. */}
        <div className="pointer-events-none absolute inset-y-0 right-3 flex items-center">
          {selected && !open ? (
            <span className="text-[11px] font-semibold text-gold">{selected.code}</span>
          ) : (
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" className="text-gold/70">
              <path d="M5 7l5 6 5-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          )}
        </div>
      </div>

      {!open && selected && (
        <p className="mt-1.5 text-xs text-ink-muted">
          Selected: <span className="font-semibold text-ink">{selected.name}</span>
          {selected.mobileMoney ? " · wallet/fintech bank" : ""}
        </p>
      )}

      {open && (
        <ul
          id={listId}
          ref={listRef}
          role="listbox"
          aria-label="Banks"
          className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto overscroll-contain rounded-xl border border-gold/30 bg-[#13161D] py-1 shadow-2xl shadow-black/60"
        >
          {loading && <li className="px-4 py-3 text-sm text-ink-muted">Loading banks…</li>}

          {loadError && (
            <li className="px-4 py-3 text-sm text-danger-bright" role="alert">
              {loadError}
            </li>
          )}

          {!loading && !loadError && results.length === 0 && (
            <li className="px-4 py-3 text-sm text-ink-muted">
              No bank matches “{query}”. Check the spelling, or pick the closest name — the account number is
              confirmed with the bank before money moves.
            </li>
          )}

          {!query.trim() && results.length > 0 && !loading && (
            <li aria-hidden="true" className="px-4 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-ink-muted/70">
              Most used
            </li>
          )}

          {results.map((bank, i) => (
            <li
              key={bank.code}
              id={`${listId}-${bank.code}`}
              role="option"
              aria-selected={bank.code === value}
              onMouseEnter={() => setActive(i)}
              // pointerdown fires before blur for both mouse and touch, and
              // fires once — using mouse+touch handlers together double-commits.
              onPointerDown={(e) => {
                e.preventDefault();
                commit(bank);
              }}
              className={[
                "flex min-h-12 cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-sm",
                i === active ? "bg-gold/15 text-ink" : "text-ink-muted",
              ].join(" ")}
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-semibold text-ink">{bank.name}</span>
                {bank.mobileMoney && (
                  <span className="text-[10px] uppercase tracking-wide text-gold/70">Wallet / fintech</span>
                )}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-gold/80">{bank.code}</span>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <p role="alert" className="mt-1.5 text-xs text-danger-bright">
          {error}
        </p>
      )}

      {!live && !loading && !loadError && (
        <p className="mt-1.5 text-[11px] text-ink-muted/80">
          Showing our own bank list. If yours is missing, try again in a few minutes.
        </p>
      )}
    </div>
  );
}

export default BankSelect;
