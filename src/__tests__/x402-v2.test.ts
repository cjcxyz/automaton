/**
 * x402 V2 wire format (experiment fork)
 *
 * Simulates a V2 resource server: 402 with a base64 PAYMENT-REQUIRED header,
 * then expects a PAYMENT-SIGNATURE header carrying a valid EIP-3009
 * authorization signed by the paying wallet.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
} from "@x402/core/http";
import { x402Fetch } from "../conway/x402.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x1111111111111111111111111111111111111111";
const URL_UNDER_TEST = "https://seller.example/find_graded_deals?zip=00000&limit=1";

function requirementHeader(amountAtomic: string, asset: string = BASE_USDC): string {
  return encodePaymentRequiredHeader({
    x402Version: 2,
    error: "Payment required",
    resource: { url: URL_UNDER_TEST, description: "graded deals", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset,
        amount: amountAtomic,
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  } as any);
}

/** A fake V2 seller. Records every request it receives. */
function stubSeller(header: string) {
  const calls: Array<{ headers: Record<string, string> }> = [];
  const fetchMock = vi.fn(async (_url: any, init?: any) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers || {}).forEach((v, k) => (headers[k.toLowerCase()] = v));
    calls.push({ headers });
    if (headers["payment-signature"]) {
      return new Response(JSON.stringify({ count: 0, deals: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // V2 servers answer 402 with an empty JSON body and the requirements in a header.
    return new Response("{}", {
      status: 402,
      headers: { "content-type": "application/json", "PAYMENT-REQUIRED": header },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("x402 V2 payments", () => {
  it("pays a V2 endpoint with a valid PAYMENT-SIGNATURE authorization", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const calls = stubSeller(requirementHeader("20000")); // $0.02

    const result = await x402Fetch(URL_UNDER_TEST, account, "GET", undefined, undefined, 50);

    expect(result.success).toBe(true);
    expect(result.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0].headers["payment-signature"]).toBeUndefined();

    const payload = decodePaymentSignatureHeader(calls[1].headers["payment-signature"]) as any;
    expect(payload.x402Version).toBe(2);
    expect(payload.accepted.amount).toBe("20000");
    expect(payload.accepted.payTo).toBe(PAY_TO);

    const auth = payload.payload.authorization;
    expect(auth.from.toLowerCase()).toBe(account.address.toLowerCase());
    expect(auth.to.toLowerCase()).toBe(PAY_TO.toLowerCase());
    expect(auth.value).toBe("20000");

    // The signature must verify against the real Base USDC EIP-712 domain.
    const valid = await verifyTypedData({
      address: account.address,
      domain: {
        name: "USD Coin",
        version: "2",
        chainId: 8453,
        verifyingContract: BASE_USDC,
      },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: {
        from: auth.from,
        to: auth.to,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      },
      signature: payload.payload.signature,
    });
    expect(valid).toBe(true);
  });

  it("refuses to send a payment above the cap", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const calls = stubSeller(requirementHeader("800000")); // $0.80, above the 50 cent cap

    const result = await x402Fetch(URL_UNDER_TEST, account, "GET", undefined, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/exceeds max allowed 50 cents/);
    expect(calls).toHaveLength(1); // the probe only: nothing signed was ever sent
  });

  it("refuses the seller's $5 per-call maximum outright", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const calls = stubSeller(requirementHeader("5000000")); // $5.00

    // Even with a loose local cap, the client library's own $1 spend control rejects it.
    const result = await x402Fetch(URL_UNDER_TEST, account, "GET", undefined, undefined, 10_000);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Could not build x402 V2 payment/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a requirement priced in a non-USDC asset", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const calls = stubSeller(
      requirementHeader("1", "0x2222222222222222222222222222222222222222"),
    );

    const result = await x402Fetch(URL_UNDER_TEST, account, "GET", undefined, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/non-USDC asset|allowedAssets/);
    expect(calls).toHaveLength(1);
  });
});
