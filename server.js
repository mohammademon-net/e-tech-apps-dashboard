// Backend for the Facebook/Instagram dashboard.
// Routes: GET /healthz, GET /auth/status, GET /auth/facebook/start, GET /auth/facebook/callback,
//         POST /auth/logout, GET /api/pages.  Serves the dashboard from ./public/index.html.
// Tokens are encrypted (AES-256-GCM) and kept server-side only. They are never sent to the browser.
import express from "express";
import cookieSession from "cookie-session";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- config (all from environment variables) ----------
const missing = ["APP_ID", "APP_SECRET", "SESSION_SECRET", "TOKEN_KEY", "BASE_URL"].filter((k) => !process.env[k]);
if (missing.length) { console.error("Missing environment variables: " + missing.join(", ")); process.exit(1); }
const { APP_ID, APP_SECRET, SESSION_SECRET, TOKEN_KEY, DATABASE_URL } = process.env;
if (!/^[0-9a-fA-F]{64}$/.test(TOKEN_KEY)) {
  console.error("TOKEN_KEY must be 64 hex characters (32 bytes). See README for how to generate one.");
  process.exit(1);
}
const BASE_URL = process.env.BASE_URL.replace(/\/+$/, "");
const GRAPH_VERSION = process.env.GRAPH_VERSION || "v26.0"; // latest at time of writing; check Meta's changelog
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const REDIRECT = `${BASE_URL}/auth/facebook/callback`; // must match the Valid OAuth Redirect URI in Facebook Login settings
const SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts",
  "instagram_basic", "instagram_content_publish", "business_management"].join(",");
const key = Buffer.from(TOKEN_KEY, "hex");

// ---------- encryption helpers ----------
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}
function decrypt(b64) {
  const b = Buffer.from(b64, "base64"), d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

// ---------- token store: Postgres if DATABASE_URL is set, otherwise a file ----------
// Only encrypted values are stored. Free hosts wipe local files on restart, so use DATABASE_URL (or a volume) there.
let store;
if (DATABASE_URL) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false } });
  await pool.query("create table if not exists vault (uid text primary key, data jsonb not null, updated_at timestamptz not null default now())");
  store = {
    get: async (uid) => (await pool.query("select data from vault where uid=$1", [uid])).rows[0]?.data,
    set: async (uid, data) => { await pool.query("insert into vault(uid,data) values($1,$2) on conflict (uid) do update set data=excluded.data, updated_at=now()", [uid, data]); },
    del: async (uid) => { await pool.query("delete from vault where uid=$1", [uid]); },
  };
} else {
  const dir = process.env.DATA_DIR || path.join(here, "data");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "vault.json");
  let all = {};
  try { all = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const flush = () => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 }); fs.renameSync(tmp, file); };
  store = {
    get: async (uid) => all[uid],
    set: async (uid, data) => { all[uid] = data; flush(); },
    del: async (uid) => { delete all[uid]; flush(); },
  };
}

// ---------- Graph API helpers ----------
const proof = (token) => crypto.createHmac("sha256", APP_SECRET).update(token).digest("hex"); // appsecret_proof
async function graph(pathOrUrl, params = {}) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${GRAPH}${pathOrUrl}?${new URLSearchParams(params)}`;
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || `Facebook returned HTTP ${r.status}`);
  return j;
}
async function fetchPages(userToken, fields) {
  let page = await graph("/me/accounts", { access_token: userToken, appsecret_proof: proof(userToken), limit: 100, fields });
  const out = [];
  for (let i = 0; i < 20; i++) { // follow paging, up to 2000 Pages
    out.push(...page.data);
    if (!page.paging?.next) break;
    page = await graph(page.paging.next);
  }
  return out;
}

// Used by the later posting step: returns a decrypted Page token. Never expose this over HTTP.
export async function getPageToken(uid, pageId) {
  const v = await store.get(uid);
  return v?.pageTokens?.[pageId] ? decrypt(v.pageTokens[pageId]) : null;
}

// ---------- app ----------
const app = express();
app.set("trust proxy", 1); // hosts like Render/Railway terminate HTTPS in front of the app
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'",
  });
  next();
});
app.use(cookieSession({ name: "sid", keys: [SESSION_SECRET], maxAge: 30 * 864e5, httpOnly: true,
  sameSite: "lax", secure: BASE_URL.startsWith("https://") }));
app.use(express.json());
app.use(express.static(path.join(here, "public")));

app.get("/healthz", (req, res) => res.send("ok"));

// Simple per-IP rate limit for this route only (in-memory, resets on restart).
const exchangeHits = new Map(); // ip -> { count, resetAt }
function exchangeRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || "unknown";
  let rec = exchangeHits.get(key);
  if (!rec || now > rec.resetAt) {
    rec = { count: 0, resetAt: now + 10 * 60 * 1000 };
    exchangeHits.set(key, rec);
  }
  rec.count += 1;
  if (rec.count > 30) {
    return res.status(429).json({ error: "Too many token exchanges. Please wait a few minutes." });
  }
  next();
}

// Preflight for app clients (Electron / Android WebView).
app.options("/auth/exchange-token", (req, res) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  }).sendStatus(204);
});

app.post("/auth/exchange-token", exchangeRateLimit, async (req, res) => {
  res.set({ "Access-Control-Allow-Origin": "*" });
  try {
    const shortToken =
      req.body && typeof req.body.access_token === "string" ? req.body.access_token.trim() : "";
    if (!shortToken || shortToken.length > 4096) {
      return res.status(400).json({ error: "access_token is required." });
    }
    const url =
      "https://graph.facebook.com/v21.0/oauth/access_token?" +
      new URLSearchParams({
        grant_type: "fb_exchange_token",
        client_id: process.env.APP_ID,
        client_secret: process.env.APP_SECRET,
        fb_exchange_token: shortToken,
      });
    const r = await fetch(url);
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) {
      console.error("exchange-token failed:", (data && data.error && data.error.message) || "HTTP " + r.status);
      return res.status(502).json({ error: (data && data.error && data.error.message) || "Facebook rejected the token." });
    }
    return res.json({
      access_token: data.access_token,
      token_type: data.token_type || "bearer",
      expires_in: data.expires_in || null,
    });
  } catch (e) {
    console.error("exchange-token error:", e.message);
    return res.status(502).json({ error: "Token exchange failed. Please try again." });
  }
});
 
app.get("/auth/status", (req, res) => res.json({ ok: true, appId: APP_ID }));

// 1) Send the user to Facebook's official login/permission dialog.
app.get("/auth/facebook/start", (req, res) => {
  if (req.query.app_id !== APP_ID) return res.redirect("/?fb=error&msg=" + encodeURIComponent("The App ID does not match the server."));
  req.session.oauthState = crypto.randomBytes(16).toString("hex");
  res.redirect(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?` + new URLSearchParams({
    client_id: APP_ID, redirect_uri: REDIRECT, state: req.session.oauthState, scope: SCOPES, response_type: "code" }));
});

// 2) Facebook sends the user back here with a code. Exchange it for long-lived tokens (App Secret stays on the server).
app.get("/auth/facebook/callback", async (req, res) => {
  const fail = (m) => res.redirect("/?fb=error&msg=" + encodeURIComponent(m));
  try {
    const { code, state, error } = req.query;
    if (error) return fail(req.query.error_description || "Login was cancelled.");
    if (!code || !state || state !== req.session.oauthState) return fail("The login could not be verified. Please try again.");
    delete req.session.oauthState;
    const short = await graph("/oauth/access_token", { client_id: APP_ID, client_secret: APP_SECRET, redirect_uri: REDIRECT, code });
    const long = await graph("/oauth/access_token", { grant_type: "fb_exchange_token", client_id: APP_ID,
      client_secret: APP_SECRET, fb_exchange_token: short.access_token });
    // Page tokens fetched with a long-lived user token are long-lived Page access tokens.
    const pages = await fetchPages(long.access_token, "id,access_token");
    const pageTokens = {};
    for (const p of pages) pageTokens[p.id] = encrypt(p.access_token);
    const uid = req.session.uid || crypto.randomUUID();
    await store.set(uid, { userToken: encrypt(long.access_token),
      expiresAt: long.expires_in ? Date.now() + long.expires_in * 1000 : null, pageTokens, connectedAt: Date.now() });
    req.session.uid = uid;
    res.redirect("/?fb=ok"); // no token ever reaches the browser
  } catch (e) { fail(e.message); }
});

// 3) List the user's Pages and linked Instagram accounts for the tick-list. Tokens are not included.
app.get("/api/pages", async (req, res) => {
  try {
    const v = req.session.uid && (await store.get(req.session.uid));
    if (!v) return res.status(401).json({ error: "Not connected. Please log in with Facebook." });
    if (v.expiresAt && v.expiresAt < Date.now()) return res.status(401).json({ error: "Your Facebook login has expired. Please log in again." });
    const t = decrypt(v.userToken);
    const data = await fetchPages(t, "id,name,username,picture.type(large){url},instagram_business_account{id,username,name,profile_picture_url}");
    res.json({ pages: data.map((p) => ({
      id: p.id, name: p.name, username: p.username || "", picture: p.picture?.data?.url || "",
      instagram: p.instagram_business_account ? {
        id: p.instagram_business_account.id, username: p.instagram_business_account.username || "",
        name: p.instagram_business_account.name || "", picture: p.instagram_business_account.profile_picture_url || "" } : null })) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Disconnect: forget the stored tokens for this browser session.
app.post("/auth/logout", async (req, res) => {
  try { if (req.session.uid) await store.del(req.session.uid); } finally { req.session = null; res.json({ ok: true }); }
});

app.listen(process.env.PORT || 3000, () => console.log(`Dashboard backend running. Redirect URI: ${REDIRECT}`));
