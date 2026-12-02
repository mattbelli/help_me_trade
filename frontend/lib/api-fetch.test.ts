import { afterEach, describe, expect, it, vi } from "vitest";

import { apiFetch } from "@/lib/api";
import { generateClientRequestId } from "@/lib/manual-trading-api";

const originalFetch = globalThis.fetch;
const originalAbortSignalAny = AbortSignal.any;

function makePendingFetch() {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (!sig) return;
        const fail = () => {
          reject(
            sig.reason ?? new DOMException("The operation was aborted.", "AbortError"),
          );
        };
        if (sig.aborted) {
          fail();
          return;
        }
        sig.addEventListener("abort", fail, { once: true });
      }),
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(AbortSignal, "any", {
    value: originalAbortSignalAny,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

describe("apiFetch abort and timeout handling", () => {
  it("enforces timeoutMs even when caller passes init.signal", async () => {
    globalThis.fetch = makePendingFetch() as unknown as typeof fetch;
    const caller = new AbortController();

    await expect(
      apiFetch("http://127.0.0.1:8000/api/settings", { signal: caller.signal }, 20),
    ).rejects.toThrow(
      "API request timed out — is the backend running on port 8000?",
    );
  });

  it("re-throws caller AbortError unchanged instead of misreporting a timeout", async () => {
    globalThis.fetch = makePendingFetch() as unknown as typeof fetch;
    const caller = new AbortController();
    const callerAbortErr = new DOMException("Caller cancelled", "AbortError");

    const promise = apiFetch(
      "http://127.0.0.1:8000/api/settings",
      { signal: caller.signal },
      5_000,
    );
    caller.abort(callerAbortErr);

    await expect(promise).rejects.toBe(callerAbortErr);
  });

  it("works with the manual abort-forwarding fallback when AbortSignal.any is unavailable", async () => {
    Object.defineProperty(AbortSignal, "any", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    globalThis.fetch = makePendingFetch() as unknown as typeof fetch;

    // 1. Timeout wins when caller does not abort.
    const caller1 = new AbortController();
    await expect(
      apiFetch("http://127.0.0.1:8000/api/settings", { signal: caller1.signal }, 20),
    ).rejects.toThrow(
      "API request timed out — is the backend running on port 8000?",
    );

    // 2. Caller abort wins and propagates unchanged.
    const caller2 = new AbortController();
    const reason = new DOMException("User navigated away", "AbortError");
    const p2 = apiFetch(
      "http://127.0.0.1:8000/api/settings",
      { signal: caller2.signal },
      5_000,
    );
    caller2.abort(reason);
    await expect(p2).rejects.toBe(reason);
  });
});

describe("generateClientRequestId", () => {
  const UUID_V4_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  it("generates an RFC 4122 v4 UUID via getRandomValues when randomUUID is missing", () => {
    const origCrypto = globalThis.crypto;
    const stubCrypto = {
      getRandomValues: (arr: Uint8Array) => origCrypto.getRandomValues(arr),
    };
    vi.stubGlobal("crypto", stubCrypto);
    try {
      const id1 = generateClientRequestId();
      const id2 = generateClientRequestId();
      expect(id1).toMatch(UUID_V4_RE);
      expect(id2).toMatch(UUID_V4_RE);
      expect(id1).not.toBe(id2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to a non-empty timestamp+random hex id when crypto is unavailable", () => {
    vi.stubGlobal("crypto", undefined);
    try {
      const id = generateClientRequestId();
      expect(id).toMatch(/^[0-9a-f]+-[0-9a-f]+$/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
