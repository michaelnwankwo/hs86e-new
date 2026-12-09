/**
 * Checks the pure helpers behind Termii + deposit policy.
 * No test framework: run with `node --experimental-strip-types`? Instead this
 * file is plain JS and imports the compiled-free logic by copying the rules
 * here so the script has zero build step. It guards the documented format
 * rules (Nigerian normalisation, masking, policy arithmetic) against drift.
 *
 * Run: node scripts/assert-sms-policy.mjs
 */
import assert from "node:assert/strict";

// --- Mirrors of the rules in src/lib/wallet/termii.ts ---
// NOTE: the real implementation is src/lib/wallet/phone.ts; this copy exists so
// the script runs without a build step. If you change phone.ts, update this.
function toTermiiRecipient(raw) {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return null;
  let n = digits;
  if (n.startsWith("00")) n = n.slice(2);
  if (n.startsWith("234")) return /^234\d{10}$/.test(n) ? n : null;
  if (n.startsWith("0")) {
    if (n.length !== 11) return null;
    n = `234${n.slice(1)}`;
  } else if (n.length === 10) {
    n = `234${n}`;
  } else {
    return null;
  }
  return /^234\d{10}$/.test(n) ? n : null;
}

function maskPhone(raw) {
  const e164 = (() => {
    const digits = (raw ?? "").replace(/[^\d]/g, "");
    if (!digits) return null;
    let n = digits;
    if (n.startsWith("00")) n = n.slice(2);
    if (n.startsWith("234")) return /^234\d{10}$/.test(n) ? `+${n}` : null;
    if (n.startsWith("0") && n.length === 11) n = `234${n.slice(1)}`;
    else if (n.length === 10) n = `234${n}`;
    else return null;
    return /^234\d{10}$/.test(n) ? `+${n}` : null;
  })();
  if (!e164) return "***";
  return `${e164.slice(0, -4)}***${e164.slice(-4)}`;
}

// --- Mirrors of src/lib/wallet/depositPolicy.ts decision order ---
function depositNeeds2fa({ require2faOnDeposits, amountMinor, total24h }, policy) {
  if (require2faOnDeposits) return { required: true, reason: "always_enabled" };
  if (amountMinor >= policy.floorMinor) return { required: true, reason: "per_deposit_floor" };
  if (total24h >= policy.dailyCapMinor) return { required: true, reason: "rolling_24h_cap" };
  return { required: false, reason: "small_deposit_exempt" };
}

const policy = { floorMinor: 100_000, dailyCapMinor: 500_000 };

// --- Termii number normalisation ---
assert.equal(toTermiiRecipient("08031234567"), "2348031234567");
assert.equal(toTermiiRecipient("8031234567"), "2348031234567");
assert.equal(toTermiiRecipient("2348031234567"), "2348031234567");
assert.equal(toTermiiRecipient("+2348031234567"), "2348031234567");
assert.equal(toTermiiRecipient("002348031234567"), "2348031234567");
assert.equal(toTermiiRecipient("0803 123 4567"), "2348031234567");
// Rejected: non-Nigerian, too short, letters
assert.equal(toTermiiRecipient("447700900123"), null);
assert.equal(toTermiiRecipient("12345"), null);
assert.equal(toTermiiRecipient("0803123456"), null); // 10 digits but with a 0 = invalid local form
assert.equal(toTermiiRecipient(""), null);
assert.equal(toTermiiRecipient(null), null);

// --- Masking ---
assert.equal(maskPhone("+2348031234567"), "+234803123***4567");
assert.equal(maskPhone("08031234567"), "+234803123***4567");
// Short input is not a number: it masks to a placeholder and never exposes digits.
assert.equal(maskPhone("123"), "***");
assert.equal(maskPhone("+447700900123"), "***"); // non-Nigerian is not masked to a fake prefix

// --- Deposit 2FA decision order ---
// Small deposit, no volume -> exempt
assert.deepEqual(
  depositNeeds2fa({ require2faOnDeposits: false, amountMinor: 50_000, total24h: 0 }, policy),
  { required: false, reason: "small_deposit_exempt" },
);
// Exactly at the floor -> 2FA
assert.deepEqual(
  depositNeeds2fa({ require2faOnDeposits: false, amountMinor: 100_000, total24h: 0 }, policy),
  { required: true, reason: "per_deposit_floor" },
);
// Just below the floor but over the rolling cap -> 2FA
assert.deepEqual(
  depositNeeds2fa({ require2faOnDeposits: false, amountMinor: 90_000, total24h: 500_000 }, policy),
  { required: true, reason: "rolling_24h_cap" },
);
// User opted in -> 2FA on a tiny deposit
assert.deepEqual(
  depositNeeds2fa({ require2faOnDeposits: true, amountMinor: 10_000, total24h: 0 }, policy),
  { required: true, reason: "always_enabled" },
);
// Opt-in still reports the cap/floor in the payload (checked in SQL, not here)

// --- Dojah attempt cap (mirrors hs86e_dojah_attempt_allowed: 3 per 24h) ---
function dojahAllowed(attempts24h, cap = 3) {
  return attempts24h < cap ? { ok: true } : { ok: false, error: "dojah_attempt_limit" };
}
assert.equal(dojahAllowed(0).ok, true);
assert.equal(dojahAllowed(2).ok, true);
assert.equal(dojahAllowed(3).ok, false);
assert.equal(dojahAllowed(4).ok, false);

console.log("PASS: Termii normalisation, masking, deposit 2FA decision order, Dojah attempt cap");