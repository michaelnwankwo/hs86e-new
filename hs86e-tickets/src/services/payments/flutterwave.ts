import { createHmac, timingSafeEqual } from "node:crypto";
import axios from "axios";
import type { HttpsProxyAgent } from "https-proxy-agent";
import { appUrl, getEnv, getEnvSafe } from "@/lib/env";

const FLW_API = "https://api.flutterwave.com/v3";

export async function createFlutterwavePayment(input: {
  orderId: number;
  orderKey: string;
  email: string;
  name: string;
  phone: string;
  amount: number;
  currency: string;
  description: string;
}) {
  const secret = getEnv().FLW_SECRET_KEY;
  if (!secret) throw new Error("FLW_SECRET_KEY is not configured");
  const origin = appUrl();
  const txRef = `hs86e-${input.orderId}-${input.orderKey}`;

  const { data } = await axios.post(
    `${FLW_API}/payments`,
    {
      tx_ref: txRef,
      amount: input.amount,
      currency: input.currency,
      redirect_url: `${origin}/checkout/success?order=${input.orderId}&key=${input.orderKey}`,
      customer: {
        email: input.email,
        name: input.name,
        phonenumber: input.phone,
      },
      customizations: {
        title: "HS86E Entertainment",
        description: input.description,
        logo: `${origin}/logohs86e.jpg`,
      },
      meta: {
        order_id: input.orderId,
        order_key: input.orderKey,
      },
    },
    {
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      timeout: 18_000,
    },
  );

  const link = data?.data?.link as string | undefined;
  if (!link) throw new Error("Flutterwave did not return a payment link");
  return { txRef, url: link };
}

/**
 * The secret hash configured in Flutterwave (Settings -> Webhooks).
 *
 * `FLW_WEBHOOK_HASH` is the name this app documents; `FLW_SECRET_HASH` is the
 * name Flutterwave's own samples use, and a deployment carrying only that one
 * used to leave every delivery unverifiable. Both are accepted.
 */
export function flutterwaveWebhookSecret(): string | undefined {
  const env = getEnvSafe();
  const secret = env.FLW_WEBHOOK_HASH ?? env.FLW_SECRET_HASH;
  const trimmed = secret?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Which environment variable supplied the webhook secret, without revealing
 * the value. Exposed by /api/health: a deployment that carries only the
 * Flutterwave-documented `FLW_SECRET_HASH` name used to look identical to one
 * with nothing configured at all.
 */
export function flutterwaveWebhookSecretSource(): "FLW_WEBHOOK_HASH" | "FLW_SECRET_HASH" | null {
  const env = getEnvSafe();
  if (env.FLW_WEBHOOK_HASH?.trim()) return "FLW_WEBHOOK_HASH";
  if (env.FLW_SECRET_HASH?.trim()) return "FLW_SECRET_HASH";
  return null;
}

function constantTimeEquals(a: string, b: string) {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** v3-style check: Flutterwave echoes the secret hash itself in `verif-hash`. */
export function verifyFlutterwaveHash(headerHash: string | null) {
  const expected = flutterwaveWebhookSecret();
  const trimmed = headerHash?.trim() ?? null; // verif-hash may carry stray CR/LF/spaces
  if (!expected || !trimmed) return false;
  return constantTimeEquals(trimmed, expected);
}

export type FlwSignatureScheme = "verif-hash" | "hmac-sha256" | "none";

/**
 * Verify an inbound webhook against both Flutterwave signature schemes:
 *
 *   v3  `verif-hash`               - the secret hash itself, compared in constant time.
 *   v4  `flutterwave-signature`    - base64 HMAC-SHA256 of the RAW body, keyed with the
 *                                    secret hash. The raw bytes matter: re-serializing
 *                                    parsed JSON changes the digest.
 *
 * `scheme: "none"` means no secret hash is configured at all - callers must treat
 * that as a configuration error (503), not as a rejected request (401), so the
 * delivery log does not retry forever looking like an auth attack.
 */
export function verifyFlutterwaveRequest(input: {
  rawBody: string;
  verifHash: string | null;
  signature: string | null;
  signatureAlt?: string | null;
}): { ok: boolean; scheme: FlwSignatureScheme } {
  const secret = flutterwaveWebhookSecret();
  if (!secret) return { ok: false, scheme: "none" };

  const verifHash = input.verifHash?.trim();
  if (verifHash && constantTimeEquals(verifHash, secret)) {
    return { ok: true, scheme: "verif-hash" };
  }

  const signature = (input.signature ?? input.signatureAlt ?? "").trim();
  if (signature) {
    // An account that sends BOTH headers can carry a stale/placeholder
    // verif-hash next to a valid v4 signature. Falling back to the HMAC here is
    // not a bypass - HMAC over the raw body is the stronger of the two checks,
    // and a request with a wrong verif-hash and no signature still fails below.
    const expected = createHmac("sha256", secret).update(input.rawBody, "utf8").digest("base64");
    // Some gateways forward the digest as `sha256=<base64>`; strip the prefix.
    const supplied = signature.startsWith("sha256=") ? signature.slice(7).trim() : signature;
    return { ok: constantTimeEquals(supplied, expected), scheme: "hmac-sha256" };
  }

  return { ok: false, scheme: "verif-hash" };
}

export async function verifyFlutterwaveTransaction(id: string | number, timeoutMs = 8_000) {
  const secret = getEnv().FLW_SECRET_KEY;
  if (!secret) throw new Error("FLW_SECRET_KEY is not configured");
  const { data } = await axios.get(`${FLW_API}/transactions/${id}/verify`, {
    headers: { Authorization: `Bearer ${secret}` },
    /*
     * Bounded well below the delivery budget (Flutterwave times out at 60s and
     * Netlify caps a synchronous function at 60s): a hanging provider API must
     * still leave the handler time to answer with a final status instead of
     * dying without a response, which is what renders as
     * "Response code: Not available" in the delivery log.
     */
    timeout: timeoutMs,
  });
  return data?.data as {
    id: number;
    tx_ref: string;
    status: string;
    amount: number;
    currency: string;
    meta?: { order_id?: string | number; order_key?: string };
  };
}

/**
 * A transfer Flutterwave refused. The provider's own reason is kept so the
 * admin screen can show it: axios's default "Request failed with status code
 * 400" hides the only useful part of the reply.
 */
export class FlutterwaveTransferError extends Error {
  readonly providerStatus: number | null;
  readonly providerMessage: string | null;
  readonly completeMessage: string | null;

  constructor(
    message: string,
    detail: { providerStatus?: number | null; providerMessage?: string | null; completeMessage?: string | null } = {},
  ) {
    super(message);
    this.name = "FlutterwaveTransferError";
    this.providerStatus = detail.providerStatus ?? null;
    this.providerMessage = detail.providerMessage ?? null;
    this.completeMessage = detail.completeMessage ?? null;
  }
}

type FlwTransferBody = {
  status?: string;
  message?: string;
  data?: {
    id?: number;
    reference?: string;
    status?: string;
    amount?: number;
    currency?: string;
    complete_message?: string;
  };
};

/** Pull the human-readable reason out of a Flutterwave error body. */
function flwTransferReason(body: FlwTransferBody | undefined): { message: string | null; complete: string | null } {
  const providerMessage = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : null;
  const complete =
    typeof body?.data?.complete_message === "string" && body.data.complete_message.trim()
      ? body.data.complete_message.trim()
      : null;
  return { message: providerMessage, complete };
}

/**
 * Outbound request config for Flutterwave API calls.
 *
 * WHY THIS EXISTS
 *   Flutterwave can require an allow-listed static IP for /transfers. Netlify
 *   Functions egress from dynamic IPs, so a direct call fails the whitelist.
 *   When FIXIE_URL is present the request is routed through that proxy (Fixie
 *   provides a stable IP); when it is unset we call Flutterwave directly, which
 *   is correct for hosts with a fixed IP and for local development.
 *
 *   This is belt-and-braces: the real fix is allow-listing the proxy's IP in
 *   the Flutterwave dashboard. The code must never *silently* depend on a proxy
 *   that is not configured, so the direct path stays the documented default.
 */
function proxyAgent(): { httpsAgent?: HttpsProxyAgent } {
  const url = getEnvSafe().FIXIE_URL;
  if (!url) return {};
  try {
    // Lazily required: a deployment without FIXIE_URL pays nothing for this.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { HttpsProxyAgent: Agent } = require("https-proxy-agent") as typeof import("https-proxy-agent");
    return { httpsAgent: new Agent(url) };
  } catch {
    console.error("[hs86e] FIXIE_URL is set but https-proxy-agent is unavailable — calling Flutterwave directly.");
    return {};
  }
}

/** True when outbound Flutterwave traffic is routed through a proxy. */
export function flutterwaveProxyEnabled(): boolean {
  return Boolean(getEnvSafe().FIXIE_URL);
}

/**
 * Ask Flutterwave to resolve an account, the same check its /transfers call
 * performs internally.
 *
 * WHY: "Transfer creation failed — Account resolve failed" is the symptom of a
 * bank code that does not match the account number. Running this BEFORE the
 * customer's funds are reserved turns that into an immediate, field-level
 * message instead of a failure an admin discovers at payout time.
 *
 * Returns `unknown` (never throws) when the check itself cannot run, so a
 * Flutterwave hiccup cannot block withdrawals.
 */
export async function resolveFlutterwaveAccount(input: {
  accountBank: string;
  accountNumber: string;
}): Promise<
  | { ok: true; accountName: string }
  | { ok: false; reason: "not_found" | "unknown"; message: string }
> {
  const secret = getEnvSafe().FLW_SECRET_KEY;
  if (!secret) return { ok: false, reason: "unknown", message: "FLW_SECRET_KEY is not configured" };

  try {
    const res = await axios.post<{
      status?: string;
      message?: string;
      data?: { account_name?: string; account_number?: string };
    }>(
      `${FLW_API}/accounts/resolve`,
      {
        account_number: input.accountNumber,
        account_bank: input.accountBank,
      },
      {
        headers: { Authorization: `Bearer ${secret}` },
        timeout: 10_000,
        ...proxyAgent(),
      },
    );
    const name = res.data?.data?.account_name;
    if (res.data?.status === "success" && typeof name === "string" && name.trim()) {
      return { ok: true, accountName: name.trim() };
    }
    return { ok: false, reason: "not_found", message: res.data?.message || "Account not found" };
  } catch (err) {
    if (axios.isAxiosError(err)) {
      // 4xx from Flutterwave is a definitive "these two do not belong together".
      // 5xx/timeouts are our problem, not the customer's — do not block on them.
      const status = err.response?.status ?? null;
      const body = err.response?.data as { message?: string } | undefined;
      if (status !== null && status >= 400 && status < 500) {
        return {
          ok: false,
          reason: "not_found",
          message: body?.message || "Flutterwave could not resolve this account with the selected bank",
        };
      }
      return { ok: false, reason: "unknown", message: `resolve check unavailable (HTTP ${status ?? "none"})` };
    }
    return { ok: false, reason: "unknown", message: err instanceof Error ? err.message : "resolve failed" };
  }
}

export async function initiateFlutterwaveTransfer(input: {
  accountBank: string;
  accountNumber: string;
  amountNaira: number;
  reference: string;
  narration?: string;
}) {
  const secret = getEnv().FLW_SECRET_KEY;
  if (!secret) throw new Error("FLW_SECRET_KEY is not configured");
  let data: FlwTransferBody;
  try {
    const response = await axios.post<FlwTransferBody>(
      `${FLW_API}/transfers`,
      {
        account_bank: input.accountBank,
        account_number: input.accountNumber,
        amount: input.amountNaira,
        currency: "NGN",
        reference: input.reference,
        narration: input.narration ?? `HS86E wallet withdrawal ${input.reference}`,
      },
      {
        headers: { Authorization: `Bearer ${secret}` },
        timeout: 20_000,
        ...proxyAgent(),
      },
    );
    data = response.data;
  } catch (err) {
    if (axios.isAxiosError<FlwTransferBody>(err)) {
      const status = err.response?.status ?? null;
      const { message, complete } = flwTransferReason(err.response?.data);
      const detail = [message, complete].filter(Boolean).join(" — ");
      throw new FlutterwaveTransferError(
        detail
          ? `Flutterwave rejected the transfer: ${detail}`
          : `Flutterwave rejected the transfer (HTTP ${status ?? "unknown"}). Check the bank code, account number and payout balance in the Flutterwave dashboard.`,
        { providerStatus: status, providerMessage: message, completeMessage: complete },
      );
    }
    throw err;
  }
  if (data?.status !== "success") {
    const { message, complete } = flwTransferReason(data);
    throw new FlutterwaveTransferError(
      `Flutterwave transfer failed: ${[message, complete].filter(Boolean).join(" — ") || "no reason given"}`,
      { providerStatus: 200, providerMessage: message, completeMessage: complete },
    );
  }
  return data.data as {
    id: number;
    reference: string;
    status: string;
    amount: number;
    currency: string;
  };
}
