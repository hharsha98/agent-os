// Host allow-list, Origin check, and the local-mode session-token gate.
// These stop a malicious website from driving the local API (DNS rebinding,
// wildcard-CORS style CSRF).
import crypto from "node:crypto";
import { authRequired, isAdminRequest } from "./auth.js";
import { isDemoPublic } from "./demo-public.js";

const DEFAULT_ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
// "/oauth/" is gated too, so the ONE address below that is let through stays
// the only one: any other /oauth/ path needs the session like /api/ does.
const GATED_PREFIXES = ["/api/", "/oauth/"];
// OpenRouter's sign-in sends the person's normal browser (which has no Agent
// OS session cookie) back to exactly this address.
const OAUTH_CALLBACK_PATH = "/oauth/openrouter/callback";
// The one-time local address the person's browser opens first ("/oauth/
// openrouter/start/<single-use nonce>"). Exactly this shape, nothing else.
const OAUTH_START_PATH = /^\/oauth\/openrouter\/start\/[a-f0-9]{64}$/;
const CLAIM_WINDOW_MS = 60000;
const CLAIM_MAX_FAILURES = 20;

// Random per-process unless the operator pins one via AGENT_OS_TOKEN. Never
// logged anywhere except the one login line printed at startup.
export const sessionToken = process.env.AGENT_OS_TOKEN?.trim() || crypto.randomBytes(24).toString("hex");
// This is the only place that reads the variable, and it reads it once. It is removed from the server's own environment
// right away, because that environment is the default for the agent programs the server starts only to read from (detection,
// version checks, config reads): a plugin one of them loads could otherwise read the launch token and use the whole API
// (final review, Sa M3 and Se M12). Sessions, git and runs already get an environment of their own without it.
delete process.env.AGENT_OS_TOKEN;

// R32 (browser mode). Browsers send a 127.0.0.1 cookie to EVERY local port, so a page an agent started on another
// port could read the session cookie and replay it from a script. So the cookie is not enough on its own:
//   - cookieSecret is the cookie's value. It is its own random secret and never the launch token, so a stolen cookie
//     cannot be turned into the script door (x-agent-os-token).
//   - pageKey is handed to the page once, by the login claim, and the page keeps it in its OWN origin's storage (other
//     ports cannot read it) and sends it with every request (x-agent-os-key; on the WebSocket as the subprotocol
//     "agent-os-key.<key>", since browsers cannot set headers there).
// A request is the person's page only when it carries BOTH; a script carries the launch token instead.
// Random per process, never logged, never in an address.
export const cookieSecret = (() => {
  let value = crypto.randomBytes(24).toString("hex");
  while (value === sessionToken) value = crypto.randomBytes(24).toString("hex");
  return value;
})();
export const pageKey = crypto.randomBytes(32).toString("hex");

export const PAGE_KEY_HEADER = "x-agent-os-key";
export const PAGE_KEY_SUBPROTOCOL_PREFIX = "agent-os-key.";

// The page key out of a Sec-WebSocket-Protocol header value ("agent-os-key.<key>", maybe among other offered
// protocols), or "".
export function pageKeyFromSubprotocols(header) {
  for (const entry of String(header || "").split(",")) {
    const protocol = entry.trim();
    if (protocol.startsWith(PAGE_KEY_SUBPROTOCOL_PREFIX)) return protocol.slice(PAGE_KEY_SUBPROTOCOL_PREFIX.length);
  }
  return "";
}

export function cookieNameFor(port) {
  return `agent_os_session_${port}`;
}

function stripBrackets(hostname) {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function parseHostHeader(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const bracketed = raw.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) return bracketed[1].toLowerCase();
  const withPort = raw.match(/^(.*):(\d+)$/);
  const hostname = withPort ? withPort[1] : raw;
  return stripBrackets(hostname).toLowerCase();
}

function extraAllowedHosts() {
  return String(process.env.AGENT_OS_ALLOWED_HOSTS || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedHost(hostname) {
  if (!hostname) return false;
  if (DEFAULT_ALLOWED_HOSTS.has(hostname)) return true;
  return extraAllowedHosts().includes(hostname);
}

export function hostAllowlistMiddleware() {
  return (req, res, next) => {
    const hostname = parseHostHeader(req.get("host"));
    if (!isAllowedHost(hostname)) {
      res.status(403).json({ error: "host_not_allowed" });
      return;
    }
    next();
  };
}

// The Vite page of `npm run dev`. Its requests reach the server through Vite's proxy, which rewrites the Host
// header but not the Origin, so these two are this server's own pages only while the dev launcher set the flag
// (never in a production or packaged run). The sessions WebSocket (sessions/ws.js) trusts the same two.
export const DEV_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173"];

export function devOriginAllowed(env = process.env) {
  return env.AGENT_OS_DEV_ORIGIN === "1" && env.NODE_ENV !== "production" && env.AGENT_OS_PACKAGED !== "1";
}

// Whether `origin` is this server's own page: scheme and host AND PORT exactly as the request's Host header
// says (so a page on 127.0.0.1:3000 is not the page on 127.0.0.1:8090), or the dev page above.
export function isOwnOrigin(origin, hostHeader) {
  const wanted = String(origin).trim().toLowerCase();
  const host = String(hostHeader || "").trim().toLowerCase();
  if (host && (wanted === `http://${host}` || wanted === `https://${host}`)) return true;
  return devOriginAllowed() && DEV_ORIGINS.includes(wanted);
}

export function originCheckMiddleware() {
  return (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      next();
      return;
    }
    const origin = req.get("origin");
    if (!origin) {
      next();
      return;
    }
    let hostname = "";
    try {
      hostname = stripBrackets(new URL(origin).hostname.toLowerCase());
    } catch {
      hostname = "";
    }
    if (!isAllowedHost(hostname)) {
      res.status(403).json({ error: "origin_not_allowed" });
      return;
    }
    // Local mode (browser mode on 127.0.0.1): the session cookie is SameSite=Strict, which counts 127.0.0.1:3000
    // and 127.0.0.1:8090 as one site, so a page on any other local port would send it along with a form post or a
    // no-cors fetch. A request that names an Origin must name this server's own. A request with none (Claude's
    // hook calls, curl with the token header) is unchanged: it still needs the cookie or the token.
    if (isLocalMode() && !isOwnOrigin(origin, req.get("host"))) {
      res.status(403).json({ error: "origin_not_allowed" });
      return;
    }
    next();
  };
}

// The page's script and connection limits (U-M1, D-M1): only this server's own scripts run, and the page may talk
// only to this server (HTTP and its own WebSocket) and to the desktop shell's IPC. `host` is the request's Host
// header, already checked against the allow-list by hostAllowlistMiddleware; it names the WebSocket address, since
// 'self' does not cover ws: in every browser. Inline styles stay (the terminal and the React UI set some).
export function pageContentSecurityPolicy(hostHeader) {
  const hostname = parseHostHeader(hostHeader);
  const raw = String(hostHeader || "").trim().toLowerCase();
  // Only a plain host[:port] (letters, digits, dots, dashes, brackets, colons) can enter a header value.
  const ws = isAllowedHost(hostname) && /^[a-z0-9.\-[\]:]+$/.test(raw) ? ` ws://${raw} wss://${raw}` : "";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self'${ws} ipc: http://ipc.localhost`,
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'"
  ].join("; ");
}

export function securityHeadersMiddleware() {
  return (req, res, next) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Only this server's own pages may frame it (R33). 'self' includes the port, so a page an agent serves on another
    // local port cannot lay a decoy over a signed-in Agent OS. A route that sets its own Content-Security-Policy keeps
    // frame-ancestors 'self' in it (the workspace raw route and the OpenRouter pages do).
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    // The full policy goes on every response, except while the dev launcher's flag is on: Vite's dev server puts
    // inline scripts in the page, so only the frame rule applies there.
    res.setHeader("Content-Security-Policy", devOriginAllowed() ? "frame-ancestors 'self'" : pageContentSecurityPolicy(req.get("host")));
    next();
  };
}

// Exported so the sessions WebSocket (sessions/ws.js) reads the cookie by the
// very same rule as this gate: the LAST cookie with a name wins.
export function parseCookieHeader(header = "") {
  return Object.fromEntries(
    String(header)
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        if (index === -1) return [part, ""];
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

// Also the hook token check (sessions/manager.js, SP4).
export function timingSafeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// R32: the one rule for "is this the person's page or their script?", used by the REST gate, the session status and
// the sessions WebSocket. A request passes with EITHER
//   (a) the launch token in x-agent-os-token (scripts, the API guide's curl examples), OR
//   (b) the session cookie AND the page key together.
// A cookie without the key, or the key without the cookie, passes nothing. Every compare is constant time, and all of
// them run (no early exit) so the answer's timing does not say which part was right.
export function hasSessionProof({ cookieHeader, tokenHeader, keyHeader }, cookieName) {
  let cookieValue = "";
  try {
    cookieValue = parseCookieHeader(cookieHeader || "")[cookieName] || "";
  } catch {
    cookieValue = ""; // not valid percent-encoding: no cookie
  }
  const tokenOk = Boolean(tokenHeader) && timingSafeEqualStrings(tokenHeader, sessionToken);
  const cookieOk = Boolean(cookieValue) && timingSafeEqualStrings(cookieValue, cookieSecret);
  const keyOk = Boolean(keyHeader) && timingSafeEqualStrings(keyHeader, pageKey);
  return tokenOk || (cookieOk && keyOk);
}

function requestHasSessionProof(req, cookieName) {
  return hasSessionProof(
    {
      cookieHeader: req.get("cookie") || "",
      tokenHeader: req.get("x-agent-os-token") || "",
      keyHeader: req.get(PAGE_KEY_HEADER) || ""
    },
    cookieName
  );
}

// Local mode: neither the public demo (DEMO_PUBLIC=1) nor the admin-token
// public mode (HERMES_AGENT_OS_REQUIRE_AUTH=1 or HERMES_AGENT_OS_PUBLIC_MODE=1).
// Sessions (real agent terminals) exist only here.
export function isLocalMode() {
  return !isDemoPublic() && !authRequired();
}

// Every sessions and recordings address answers as if it did not exist
// outside local mode (spec Security 1). The sessions WebSocket makes the same
// check itself (server/runtime/sessions/ws.js), because Express middleware
// never runs for an upgrade request.
export function requireLocalMode(_req, res, next) {
  if (!isLocalMode()) {
    res.status(404).json({ error: "not_available" });
    return;
  }
  next();
}

// `port` may be a number or a () => number getter. With PORT=0 the real port
// is only known after listen(), so index.js passes a getter and this reads
// it fresh on every request instead of baking in the port at startup.
function resolvePort(port) {
  return typeof port === "function" ? port() : port;
}

export function localSessionGate(port) {
  return (req, res, next) => {
    const cookieName = cookieNameFor(resolvePort(port));
    if (!isLocalMode()) {
      next();
      return;
    }
    // Express matches routes without caring about letter case ("/API/runs"
    // reaches the same handler as "/api/runs"), so "is this path protected?"
    // is asked of the LOWER-CASED path: comparing the raw path would let anyone
    // skip the session by changing a letter's case.
    const lowerPath = String(req.path).toLowerCase();
    const isGatedPath = GATED_PREFIXES.some((prefix) => lowerPath.startsWith(prefix));
    if (!isGatedPath) {
      next();
      return;
    }
    // The few session-free addresses must be written EXACTLY as they really
    // are (lower case): "/OAUTH/openrouter/callback" is a different address
    // and stays behind the session.
    const exactPath = String(req.path);
    if (req.method === "GET" && (exactPath === "/api/health" || exactPath === "/api/session")) {
      next();
      return;
    }
    if (req.method === "POST" && (exactPath === "/api/session/claim" || exactPath === "/api/session/claim-open")) {
      next();
      return;
    }
    if (req.method === "GET" && (exactPath === OAUTH_CALLBACK_PATH || OAUTH_START_PATH.test(exactPath))) {
      next();
      return;
    }
    if (requestHasSessionProof(req, cookieName)) {
      next();
      return;
    }
    res.status(401).json({
      error: "session_required",
      message: "Open the Agent OS login link printed in the terminal (or restart the app)."
    });
  };
}

// "Is this request from the Agent OS window itself?" The launch token also lets a SCRIPT in (see hasSessionProof), so
// for the few things only the window may do (a Yes on a handed task) the token header is ignored on purpose: only the
// session cookie AND the page key count. Same compare rules as the gate, no second copy. `port` is a number or a getter.
export function requestIsFromWindow(req, port) {
  return hasSessionProof(
    { cookieHeader: req.get("cookie") || "", tokenHeader: "", keyHeader: req.get(PAGE_KEY_HEADER) || "" },
    cookieNameFor(resolvePort(port))
  );
}

// Single-user localhost app: keyed on remote address, reset every minute.
const claimAttempts = new Map();

function claimRateLimited(key) {
  const entry = claimAttempts.get(key);
  if (!entry || Date.now() - entry.windowStart > CLAIM_WINDOW_MS) return false;
  return entry.count >= CLAIM_MAX_FAILURES;
}

function recordClaimFailure(key) {
  const now = Date.now();
  const entry = claimAttempts.get(key);
  if (!entry || now - entry.windowStart > CLAIM_WINDOW_MS) {
    claimAttempts.set(key, { count: 1, windowStart: now });
    return;
  }
  entry.count += 1;
}

export function claimSessionHandler(port) {
  return (req, res) => {
    const cookieName = cookieNameFor(resolvePort(port));
    const key = req.ip || req.socket?.remoteAddress || "local";
    if (claimRateLimited(key)) {
      res.status(429).json({ error: "too_many_attempts" });
      return;
    }
    const token = String(req.body?.token || "");
    if (!token || !timingSafeEqualStrings(token, sessionToken)) {
      recordClaimFailure(key);
      res.status(401).json({ error: "invalid_token" });
      return;
    }
    const secure = process.env.HERMES_AGENT_OS_COOKIE_SECURE === "1";
    // R32: the cookie holds its own secret, not the launch token; the page key comes back in the body, for the page to
    // keep in its own storage and send with every request.
    res.setHeader(
      "Set-Cookie",
      `${cookieName}=${encodeURIComponent(cookieSecret)}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}`
    );
    res.json({ ok: true, pageKey });
  };
}

export function localSessionStatusHandler(port) {
  return (req, res) => {
    const cookieName = cookieNameFor(resolvePort(port));
    if (isDemoPublic()) {
      res.json({ mode: "demo", authenticated: true });
      return;
    }
    if (authRequired()) {
      res.json({ mode: "public", authenticated: isAdminRequest(req) });
      return;
    }
    res.json({ mode: "local", authenticated: requestHasSessionProof(req, cookieName) });
  };
}

function isLoopbackLike(host) {
  return /^127\./.test(String(host || ""));
}

// Printed once at startup, in local mode only. The only place the raw token
// is ever written to stdout.
export function loginLine(port, bindHost) {
  const host = isLoopbackLike(bindHost) ? bindHost : "localhost";
  return `Agent OS is running. Open: http://${host}:${port}/?launch=${sessionToken}`;
}

// ---- the one-time page address of a server the plug-in started ----------------------------------------------------
// The launch link above is never printed, logged, returned or passed to a program in that case. The page is opened with
// "/open/<nonce>" instead: 32 random bytes, good for ONE use and for 60 seconds. It sets the normal session cookie and
// sends the browser to "/". The cookie alone passes nothing (the page key is needed too, see hasSessionProof), and the
// page key is handed over only against a second one-time ticket that the same answer sets as a cookie (60 seconds, one
// use, path /api/session): the page then asks "claim-open" once and keeps the key like after a login claim.
export const OPEN_NONCE_PATTERN = /^[a-f0-9]{64}$/;
export const OPEN_TTL_MS = 60000;
const MAX_OPEN_NONCES = 20;
const openNonces = new Map(); // nonce -> expires at (ms)
const openTickets = new Map(); // ticket -> expires at (ms)

function prune(map, now) {
  for (const [key, expires] of map) if (expires <= now) map.delete(key);
}

export function ticketCookieName(port) {
  return `agent_os_open_${port}`;
}

// A new address path, "/open/<nonce>". Nothing else holds the nonce except the caller's browser opener.
export function newOpenPath(now = Date.now()) {
  prune(openNonces, now);
  while (openNonces.size >= MAX_OPEN_NONCES) openNonces.delete(openNonces.keys().next().value);
  const nonce = crypto.randomBytes(32).toString("hex");
  openNonces.set(nonce, now + OPEN_TTL_MS);
  return `/open/${nonce}`;
}

// True exactly once per nonce, and only within its 60 seconds.
export function consumeOpenNonce(nonce, now = Date.now()) {
  const expires = openNonces.get(nonce);
  openNonces.delete(nonce);
  return typeof expires === "number" && expires > now && OPEN_NONCE_PATTERN.test(nonce);
}

export function openAddressHandler(port) {
  return (req, res) => {
    res.set("Cache-Control", "no-store");
    const key = req.ip || req.socket?.remoteAddress || "local";
    if (claimRateLimited(key) || !isLocalMode() || !consumeOpenNonce(String(req.params.nonce || ""))) {
      recordClaimFailure(key);
      res.status(404).end();
      return;
    }
    const p = resolvePort(port);
    const ticket = crypto.randomBytes(24).toString("hex");
    prune(openTickets, Date.now());
    openTickets.set(ticket, Date.now() + OPEN_TTL_MS);
    res.setHeader("Set-Cookie", [
      `${cookieNameFor(p)}=${encodeURIComponent(cookieSecret)}; HttpOnly; SameSite=Strict; Path=/`,
      `${ticketCookieName(p)}=${ticket}; HttpOnly; SameSite=Strict; Path=/api/session; Max-Age=60`
    ]);
    res.redirect(302, "/");
  };
}

// POST /api/session/claim-open: the page's one question after /open. Needs the ticket cookie, uses it up, answers the page key.
export function claimOpenHandler(port) {
  return (req, res) => {
    res.set("Cache-Control", "no-store");
    const p = resolvePort(port);
    const key = req.ip || req.socket?.remoteAddress || "local";
    let ticket = "";
    try {
      ticket = parseCookieHeader(req.get("cookie") || "")[ticketCookieName(p)] || "";
    } catch {
      ticket = "";
    }
    const expires = openTickets.get(ticket);
    openTickets.delete(ticket);
    if (claimRateLimited(key) || !isLocalMode() || !ticket || !(expires > Date.now())) {
      recordClaimFailure(key);
      res.status(401).json({ error: "invalid_ticket" });
      return;
    }
    // The ticket cookie is spent.
    res.setHeader("Set-Cookie", `${ticketCookieName(p)}=; HttpOnly; SameSite=Strict; Path=/api/session; Max-Age=0`);
    res.json({ ok: true, pageKey });
  };
}
