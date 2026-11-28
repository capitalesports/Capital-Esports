import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPaymentGateway } from "@/server/providers/payment-gateway";

/** The Cashfree gateway talks to the PG REST API with fetch (it replaced the cashfree-pg SDK). */
const fetchMock = vi.fn();
const KEYS = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "CASHFREE_APP_ID", "CASHFREE_SECRET_KEY", "CASHFREE_ENV"];
const saved: Record<string, string | undefined> = {};

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  process.env.CASHFREE_APP_ID = "app-id";
  process.env.CASHFREE_SECRET_KEY = "secret-key";
  process.env.CASHFREE_ENV = "sandbox";
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

const call = (n = 0) => {
  const [url, init] = fetchMock.mock.calls[n] as [string, RequestInit];
  return { url, init, headers: init.headers as Record<string, string> };
};

describe("Cashfree payment gateway (REST)", () => {
  it("creates an order with the SDK's headers, body and idempotency key", async () => {
    fetchMock.mockResolvedValue(reply(200, { payment_session_id: "session_1" }));
    const gw = getPaymentGateway();
    expect(gw).toMatchObject({ kind: "cashfree", requiresPhone: true, webhookSecret: "secret-key" });
    const out = await gw.createOrder({
      orderId: "ord_1",
      amountPaise: 5050,
      customerId: "u1",
      customerPhone: "+919876543210",
      returnUrl: "https://site/payments/return",
      notifyUrl: "https://site/api/webhooks/cashfree",
      expiresAt: new Date("2026-11-28T10:00:00Z"),
    });
    expect(out).toEqual({ paymentSessionId: "session_1" });
    const { url, init, headers } = call();
    expect(url).toBe("https://sandbox.cashfree.com/pg/orders");
    expect(init.method).toBe("POST");
    expect(headers).toMatchObject({
      "x-client-id": "app-id",
      "x-client-secret": "secret-key",
      "x-api-version": "2026-01-01",
      "x-idempotency-key": "ord_1",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      order_id: "ord_1",
      order_amount: 50.5,
      order_currency: "INR",
      customer_details: { customer_id: "u1", customer_phone: "9876543210" },
      order_meta: {
        return_url: "https://site/payments/return",
        notify_url: "https://site/api/webhooks/cashfree",
      },
      order_expiry_time: "2026-11-28T10:00:00.000Z",
    });
  });

  it("uses the production host when CASHFREE_ENV=production", async () => {
    process.env.CASHFREE_ENV = "production";
    fetchMock.mockResolvedValue(reply(200, { order_status: "PAID" }));
    expect(await getPaymentGateway().fetchOrderStatus({ orderId: "ord 1", sessionId: null })).toBe("PAID");
    expect(call().url).toBe("https://api.cashfree.com/pg/orders/ord%201");
    expect(call().init.method).toBe("GET");
  });

  it("turns any create-order failure into a friendly UNAVAILABLE error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue(reply(400, { message: "bad" }));
    const gw = getPaymentGateway();
    const input = {
      orderId: "o",
      amountPaise: 100,
      customerId: "u",
      customerPhone: "+919876543210",
      returnUrl: "r",
      notifyUrl: "n",
      expiresAt: new Date(),
    };
    await expect(gw.createOrder(input)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    fetchMock.mockResolvedValue(reply(200, {}));
    await expect(gw.createOrder(input)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(gw.createOrder({ ...input, customerPhone: null })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("refunds with the refund id as idempotency key and reads refund status", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { refund_status: "PENDING" }));
    fetchMock.mockResolvedValueOnce(reply(200, { refund_status: "SUCCESS" }));
    const gw = getPaymentGateway();
    const ref = { orderId: "ord_2", sessionId: null, refundId: "rf_1" };
    expect(await gw.refund({ ...ref, amountPaise: 2000, note: "x".repeat(150) })).toEqual({ status: "PENDING" });
    expect(call(0).url).toBe("https://sandbox.cashfree.com/pg/orders/ord_2/refunds");
    expect(call(0).headers["x-idempotency-key"]).toBe("rf_1");
    expect(JSON.parse(String(call(0).init.body))).toEqual({
      refund_amount: 20,
      refund_id: "rf_1",
      refund_note: "x".repeat(100),
    });
    expect(await gw.fetchRefundStatus(ref)).toBe("SUCCESS");
    expect(call(1).url).toBe("https://sandbox.cashfree.com/pg/orders/ord_2/refunds/rf_1");
  });

  it("throws on API errors for status reads (callers retry later)", async () => {
    fetchMock.mockResolvedValue(reply(404, { message: "not found" }));
    await expect(
      getPaymentGateway().fetchOrderStatus({ orderId: "missing", sessionId: null }),
    ).rejects.toThrow(/404/);
  });
});
