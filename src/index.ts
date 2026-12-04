import express from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import session from "express-session";

import { config } from "./config.js";
import { getDb, cleanupDb, closeDb } from "./db/database.js";
import { ensureDefaultUser } from "./auth/users.js";
import { SqliteSessionStore } from "./auth/sessionStore.js";

import metadataRouter from "./oauth/metadata.js";
import registerRouter from "./oauth/register.js";
import authorizeRouter from "./oauth/authorize.js";
import tokenRouter from "./oauth/token.js";
import { bearerAuth } from "./oauth/middleware.js";

import webRouter from "./web/routes.js";
import { rateLimit } from "./web/rateLimit.js";
import { createMcpServer } from "./mcp/server.js";
import { closeAllConnections } from "./imap/client.js";
import { startOutbox, stopOutbox } from "./mcp/outbox.js";
import { startJobs, stopJobs } from "./mcp/bulk.js";
import { startRules, stopRules } from "./mcp/rules.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import "./types.js";

const app = express();
app.disable("x-powered-by");

// Trust reverse proxy (secure cookies, real client IP for rate limiting)
app.set("trust proxy", config.trustProxy);

// Security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  if (config.baseUrl.startsWith("https")) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
  next();
});

app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send("User-agent: *\nDisallow: /\n");
});

app.get("/healthz", (_req, res) => {
  getDb().prepare("SELECT 1").get();
  res.json({ ok: true });
});

// CORS: only the API endpoints are meant for cross-origin use, and they authenticate via
// Bearer token — never allow cookies cross-origin (the web UI uses a session cookie).
const apiCors = cors({
  origin: config.corsOrigin ? config.corsOrigin.split(",").map((s) => s.trim()) : true,
  credentials: false,
  exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
});
app.use(["/mcp", "/oauth/token", "/oauth/register", "/register", "/.well-known"], apiCors);

// MCP calls may carry draft attachments (base64, max 10 MB decoded); everything else stays small
// /mcp parses its (up to 15 MB) body only after the bearer token was checked, see the routes below
const json2mb = express.json({ limit: "2mb" });
app.use((req, res, next) => (req.path === "/mcp" ? next() : json2mb(req, res, next)));
const mcpJson = express.json({ limit: "15mb" });
app.use(express.urlencoded({ extended: false, limit: "100kb" }));

// Initialize DB before the session store is used
getDb();
ensureDefaultUser();
cleanupDb();
setInterval(() => {
  try { cleanupDb(); } catch (e) { console.error("Cleanup failed:", e); }
}, 60 * 60 * 1000).unref();

app.use(session({
  name: "imapbridge.sid",
  secret: config.sessionSecret,
  store: new SqliteSessionStore(),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    secure: config.baseUrl.startsWith("https") ? "auto" : false,
    httpOnly: true,
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000,
  },
}));

// OAuth endpoints
app.use(metadataRouter);
app.use(registerRouter);
app.use(authorizeRouter);
app.use("/oauth/token", rateLimit({ windowMs: 60 * 1000, max: 60, message: "Too many token requests" }));
app.use(tokenRouter);

// Web UI
app.use(webRouter);

// ---------------------------------------------------------------- MCP (Streamable HTTP)

const mcpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  key: (req) => req.tokenContext?.userId || req.ip || "unknown",
});

const asyncHandler = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/**
 * Stateless MCP: every POST gets its own server and transport, built from the token of exactly this
 * request. Nothing is kept in memory between requests, so a restart or an update never disconnects a
 * working agent, and an old Mcp-Session-Id header from before a restart is simply ignored.
 * (Server-initiated messages over GET/SSE are not used by this bridge.)
 */
app.post("/mcp", bearerAuth, mcpLimiter, mcpJson, asyncHandler(async (req, res) => {
  const ctx = req.tokenContext!;
  const server = createMcpServer(() => ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));

// No server-to-client stream and no sessions to end
const mcpMethodNotAllowed = (_req: Request, res: Response) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless, use POST" }, id: null });
};
app.get("/mcp", bearerAuth, mcpMethodNotAllowed);
app.delete("/mcp", bearerAuth, mcpMethodNotAllowed);

// Errors: never leak stack traces to clients
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).send("Request too large");
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).send("Malformed request body");
  }
  console.error(`Error on ${req.method} ${req.path}:`, err);
  if (res.headersSent) return;
  if (req.path === "/mcp") {
    return res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
  res.status(500).send("Internal server error");
});

const httpServer = app.listen(config.port, () => {
  console.log(`IMAP Bridge running at ${config.baseUrl}`);
  console.log(`MCP endpoint: ${config.baseUrl}/mcp`);
  console.log(`OAuth metadata: ${config.baseUrl}/.well-known/oauth-authorization-server`);
  if (config.allowSignup) console.log("Self-service sign-up is ENABLED (ALLOW_SIGNUP).");
});
startOutbox();
startJobs();
startRules();

// Graceful shutdown (docker stop / update)
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  httpServer.close();
  stopOutbox();
  stopJobs();
  stopRules();
  await closeAllConnections().catch(() => {});
  closeDb();
  process.exit(0);
}
// A single failed request/connection must never take the whole bridge down
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
