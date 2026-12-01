import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const proxyMock = vi.fn();

vi.mock("@/lib/python-server", () => ({
  proxyPythonChat: (...args: unknown[]) => proxyMock(...args),
}));

import { POST } from "./route";

function makeReq(
  body: unknown,
  headers: Record<string, string> = {},
  url = "http://localhost:3001/api/chat",
): Request {
  return new Request(url, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/chat security guards", () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    proxyMock.mockReset();
    proxyMock.mockResolvedValue(new Response("ok", { status: 200 }));
    process.env = {
      ...envBackup,
      API_TOKEN: "shared-secret",
      API_ADMIN_TOKEN: "admin-secret",
      FRONTEND_ORIGIN: "https://cockpit.example.com",
    };
  });

  afterEach(() => {
    process.env = { ...envBackup };
  });

  it("rejects non-JSON Content-Type with 415", async () => {
    const res = await POST(
      makeReq('{"messages":[]}', {
        "content-type": "text/plain",
        "x-api-token": "shared-secret",
      }),
    );
    expect(res.status).toBe(415);
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("rejects disallowed Origin with 403 (anti-CSRF)", async () => {
    const res = await POST(
      makeReq(
        { messages: [] },
        {
          "content-type": "application/json",
          origin: "https://evil.attacker.tld",
          host: "localhost:3001",
          "x-api-token": "shared-secret",
        },
      ),
    );
    expect(res.status).toBe(403);
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("allows same-origin and configured FRONTEND_ORIGIN", async () => {
    const same = await POST(
      makeReq(
        { messages: [] },
        {
          "content-type": "application/json",
          origin: "http://localhost:3001",
          host: "localhost:3001",
          "x-api-token": "shared-secret",
        },
      ),
    );
    expect(same.status).toBe(200);

    const configured = await POST(
      makeReq(
        { messages: [] },
        {
          "content-type": "application/json",
          origin: "https://cockpit.example.com",
          host: "localhost:3001",
          "x-api-token": "shared-secret",
        },
      ),
    );
    expect(configured.status).toBe(200);
  });

  it("rejects missing or wrong API token with 401", async () => {
    const missing = await POST(
      makeReq({ messages: [] }, { "content-type": "application/json" }),
    );
    expect(missing.status).toBe(401);

    const wrong = await POST(
      makeReq(
        { messages: [] },
        { "content-type": "application/json", "x-api-token": "wrong-secret" },
      ),
    );
    expect(wrong.status).toBe(401);
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("accepts Bearer token and forwards X-Admin-Token to proxyPythonChat", async () => {
    const res = await POST(
      makeReq(
        { messages: [{ role: "user", parts: [] }] },
        {
          "content-type": "application/json; charset=utf-8",
          authorization: "Bearer shared-secret",
          "x-admin-token": "admin-secret",
        },
      ),
    );
    expect(res.status).toBe(200);
    expect(proxyMock).toHaveBeenCalledWith(
      { messages: [{ role: "user", parts: [] }] },
      "admin-secret",
    );
  });

  it("accepts ADMIN_TOKEN as primary auth token and forwards it", async () => {
    const res = await POST(
      makeReq(
        { messages: [] },
        {
          "content-type": "application/json",
          "x-api-token": "admin-secret",
        },
      ),
    );
    expect(res.status).toBe(200);
    expect(proxyMock).toHaveBeenCalledWith({ messages: [] }, "admin-secret");
  });
});
