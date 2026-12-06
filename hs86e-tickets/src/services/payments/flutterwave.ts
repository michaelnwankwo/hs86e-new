import { createHmac, timingSafeEqual } from "node:crypto";
import axios from "axios";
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
  if (verifHash) {
    // A present-but-wrong verif-hash never falls through to the HMAC path.
    return { ok: constantTimeEquals(verifHash, secret), scheme: "verif-hash" };
  }

  const signature = (input.signature ?? input.signatureAlt ?? "").trim();
  if (signature) {
    const expected = createHmac("sha256", secret).update(input.rawBody, "utf8").digest("base64");
    // Some gateways forward the digest as `sha256=<base64>`; strip the prefix.
    const supplied = signature.startsWith("sha256=") ? signature.slice(7).trim() : signature;
    return { ok: constantTimeEquals(supplied, expected), scheme: "hmac-sha256" };
  }

  return { ok: false, scheme: "verif-hash" };
}

export async function verifyFlutterwaveTransaction(id: string | number) {
  const secret = getEnv().FLW_SECRET_KEY;
  if (!secret) throw new Error("FLW_SECRET_KEY is not configured");
  const { data } = await axios.get(`${FLW_API}/transactions/${id}/verify`, {
    headers: { Authorization: `Bearer ${secret}` },
    timeout: 18_000,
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

export async function initiateFlutterwaveTransfer(input: {
  accountBank: string;
  accountNumber: string;
  amountNaira: number;
  reference: string;
  narration?: string;
}) {
  const secret = getEnv().FLW_SECRET_KEY;
  if (!secret) throw new Error("FLW_SECRET_KEY is not configured");
  const { data } = await axios.post(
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
    },
  );
  if (data?.status !== "success") {
    throw new Error(data?.message || "Flutterwave transfer failed");
  }
  return data.data as {
    id: number;
    reference: string;
    status: string;
    amount: number;
    currency: string;
  };
}
