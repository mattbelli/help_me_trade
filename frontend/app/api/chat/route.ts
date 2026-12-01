import { timingSafeEqual } from "node:crypto";

import { proxyPythonChat } from "@/lib/python-server";

export const maxDuration = 120;

function parseNormalizedOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedOrigin(req: Request, originHeader: string): boolean {
  const presented = parseNormalizedOrigin(originHeader);
  if (!presented) return false;

  const allowed = new Set<string>();
  const reqOrigin = parseNormalizedOrigin(req.url);
  if (reqOrigin) allowed.add(reqOrigin);

  const host = (req.headers.get("host") ?? "").split(",")[0].trim();
  if (host) {
    const forwardedProto = (req.headers.get("x-forwarded-proto") ?? "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    let urlProto = "http";
    try {
      urlProto = new URL(req.url).protocol.replace(":", "");
    } catch {
      urlProto = "http";
    }
    const proto =
      forwardedProto === "https" || forwardedProto === "http"
        ? forwardedProto
        : urlProto;
    const hostOrigin = parseNormalizedOrigin(`${proto}://${host}`);
    if (hostOrigin) allowed.add(hostOrigin);
  }

  for (const entry of (process.env.FRONTEND_ORIGIN ?? "").split(",")) {
    const norm = parseNormalizedOrigin(entry);
    if (norm) allowed.add(norm);
  }

  return allowed.has(presented);
}

function timingSafeMatch(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractPresentedToken(req: Request): string {
  const headerToken = (req.headers.get("x-api-token") ?? "").trim();
  if (headerToken) return headerToken;
  const auth = (req.headers.get("authorization") ?? "").trim();
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

/**
 * Chat is served entirely by the ONE Python brain (`POST /api/chat`) — native
 * tool-calling, approval HITL, and session persistence all live there. This
 * route validates Content-Type, Origin, and API token, then forwards the
 * request body (and optional X-Admin-Token) and streams the response back.
 *
 * The in-route AI-SDK `streamText` loop that used to live here (selected by
 * `CHAT_BRAIN=ts`) was deleted on 2026-07-30 along with `lib/chat-tools.ts`,
 * `lib/infer-chat-tools.ts` and the Python endpoints that served it. Its
 * order/alert intent prompt blocks were ported into `ai/chat/loop.py`'s
 * `assemble_system_prompt` first, so the deletion did not take them with it.
 * Its OTHER guard — `prepareStep` forcing `toolChoice: propose_order` on an
 * order turn — was NOT ported: the Python loop is `tool_choice="auto"`
 * throughout, and forcing it needs the per-provider handling this route had
 * (DeepSeek thinking models 400 on tool_choice). Tracked on the board.
 */
export async function POST(req: Request) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return Response.json(
      { error: "Content-Type must be application/json" },
      { status: 415 },
    );
  }

  const origin = req.headers.get("origin");
  if (origin !== null && !isAllowedOrigin(req, origin)) {
    return Response.json({ error: "Origin not allowed" }, { status: 403 });
  }

  const expectedToken = (
    process.env.API_TOKEN ??
    process.env.NEXT_PUBLIC_API_TOKEN ??
    ""
  ).trim();
  const adminEnvToken = (process.env.API_ADMIN_TOKEN ?? "").trim();
  const presented = extractPresentedToken(req);
  if (expectedToken) {
    const tokenOk =
      timingSafeMatch(presented, expectedToken) ||
      (Boolean(adminEnvToken) && timingSafeMatch(presented, adminEnvToken));
    if (!tokenOk) {
      return Response.json(
        { error: "Invalid or missing API token" },
        { status: 401 },
      );
    }
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!Array.isArray((body as { messages?: unknown }).messages)) {
    return Response.json({ error: "messages must be a list" }, { status: 400 });
  }

  let adminToken = (req.headers.get("x-admin-token") ?? "").trim() || undefined;
  if (!adminToken && adminEnvToken && timingSafeMatch(presented, adminEnvToken)) {
    adminToken = presented;
  }

  return proxyPythonChat(body, adminToken);
}
