#!/usr/bin/env node
// beeperbox MCP server — POC phase 1
// Single-file, vanilla Node, zero deps. Requires Node 18+ for global fetch.
//
// Speaks Model Context Protocol over HTTP transport (POST JSON-RPC 2.0).
// Stdio transport will be added once HTTP is solid.

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const os = require('os');

// Single source of truth for the version: the sibling package.json — so the
// lite-mode npm package, the container (which COPYs this dir to /opt/mcp), and
// serverInfo can never report different versions. Falls back only if the
// manifest is somehow absent (e.g. server.js copied alone).
const VERSION = (() => {
  try { return require('./package.json').version; } catch { return '0.0.0-dev'; }
})();

const PORT = parseInt(process.env.MCP_PORT || '23375', 10);
const BEEPER_API = process.env.BEEPER_API || 'http://127.0.0.1:23373';
const BEEPER_TOKEN = process.env.BEEPER_TOKEN || '';

// Bind address. Defaults to LOOPBACK (127.0.0.1) — the safe default for lite
// mode (`npx beeperbox` on a laptop), where the process listens directly on the
// host with no Docker loopback publish in front of it. Binding 0.0.0.0 there
// would put the full tool surface (read every message, send across every
// network) on the LAN, reachable unauthenticated by anyone who can spoof the
// `Host` header — a non-browser attacker trivially can. The container needs
// 0.0.0.0 (a Docker published port can't reach a loopback-bound process) and
// sets MCP_BIND_ADDR=0.0.0.0 via the image ENV; there the loopback *publish*
// (`127.0.0.1:23375:23375`), not the bind, is the boundary. To expose lite mode
// deliberately, set MCP_BIND_ADDR=0.0.0.0 AND MCP_AUTH_TOKEN AND a tunnel.
const BIND_ADDR = process.env.MCP_BIND_ADDR || '127.0.0.1';

// ─── http transport hardening ─────────────────────────────────────
// The HTTP transport is the network-exposed surface (stdio is local-only).
// Three guards, all configurable so they don't break the documented
// loopback publish or a reverse-proxy deployment:
//   MCP_AUTH_TOKEN    — if set, every HTTP request must send
//                       `Authorization: Bearer <token>`; unset = open
//                       (back-compat; relies on the loopback publish).
//   MCP_ALLOWED_HOSTS — Host/Origin allowlist (comma-separated). Blocks
//                       DNS-rebinding and cross-origin browser access.
//                       Defaults to loopback; set it for reverse proxies.
//   MCP_MAX_BODY      — max request body bytes (default 1 MiB) so a large
//                       POST can't grow the in-memory buffer unbounded.
// The bind address is MCP_BIND_ADDR (see above): loopback by default (safe for
// lite mode), 0.0.0.0 in the container (where the loopback PUBLISH is the
// boundary). In the container, Auth + Host/Origin are the in-container defense;
// in lite mode the loopback BIND is, because a non-browser client can spoof the
// Host header past the allowlist.
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const MCP_ALLOWED_HOSTS = new Set(
  (process.env.MCP_ALLOWED_HOSTS || 'localhost,127.0.0.1,::1,[::1]')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
const MCP_MAX_BODY = parseInt(process.env.MCP_MAX_BODY || String(1024 * 1024), 10);

// Echo-guard id resolution. A send returns a `pendingMessageID`, but Beeper
// swaps it for the real bridge id once the message is acked — so the id we'd
// record at send time never matches the id the same message reappears under in
// poll_messages / read_chat. We resolve it: GET the message back until its id
// differs from the pending one, then store the FINAL id so the echo-guard
// matches on exact id instead of falling back to fragile text matching. The
// ack is asynchronous, so this is bounded + best-effort (retry a few times,
// then give up and keep the text fallback as the safety net). Tunable so a
// latency-sensitive deployment can shrink or disable it (RETRIES=0).
// Clamp to a non-negative integer, falling back to the default on a malformed
// value. Without this a typo (e.g. RETRIES="four" → NaN) would silently pass
// the `<= 0` / loop guards and DISABLE resolution — degrading the echo-guard to
// text-only with no error. `0` stays a valid, intentional disable.
function envIntNonNeg(name, def) {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}
const RESOLVE_RETRIES = envIntNonNeg('BEEPERBOX_RESOLVE_RETRIES', 4);
const RESOLVE_DELAY_MS = envIntNonNeg('BEEPERBOX_RESOLVE_DELAY_MS', 250);
// Per-attempt fetch timeout so a hung Beeper API can't stall a send unbounded:
// worst-case added send latency is RETRIES × (TIMEOUT + DELAY), not infinite.
const RESOLVE_TIMEOUT_MS = envIntNonNeg('BEEPERBOX_RESOLVE_TIMEOUT_MS', 3000);

// download_asset ships the bytes base64-encoded inside the JSON-RPC result, so
// a large attachment would bloat the response (base64 inflates ~33%) and the
// in-memory buffer. Cap it; tunable for a deployment that needs bigger files.
// FAQ/doc attachments — the driving use case — are well under this.
const MAX_ASSET_BYTES = envIntNonNeg('BEEPERBOX_MAX_ASSET_BYTES', 8 * 1024 * 1024);
// Per-call timeout on the asset-serve fetch so a hung or slow-drip source can't
// stall the request forever and the buffer can't grow unbounded behind it.
const ASSET_TIMEOUT_MS = envIntNonNeg('BEEPERBOX_ASSET_TIMEOUT_MS', 30000);
// Startup preflight: one bounded probe of the Beeper API on boot so a bad
// BEEPER_API / token is obvious in the logs immediately, not at first tool call.
// Container has a Docker HEALTHCHECK + supervises beepertexts; lite mode has
// neither, so this is its boot sanity check. Opt out with BEEPERBOX_PREFLIGHT=0.
const PREFLIGHT_TIMEOUT_MS = envIntNonNeg('BEEPERBOX_PREFLIGHT_TIMEOUT_MS', 5000);

// The accountID -> network map is cached so chat normalizers don't re-fetch
// /v1/accounts on every call. But an UNBOUNDED cache is a resilience bug: an
// account added at runtime (e.g. WhatsApp via noVNC) would render network
// "unknown" in every chat verb until the MCP *process* restarts, and an empty/
// partial map captured during the backend's post-restart sync window would
// freeze for the whole process life — so a plain `docker restart` re-poisons it
// from a still-syncing backend and the account list stays wrong (the exact wedge
// multis reported). Bound it with a TTL, and never cache an EMPTY result. Set to
// 0 to disable caching (always read live).
const ACCOUNT_CACHE_TTL_MS = envIntNonNeg('BEEPERBOX_ACCOUNT_CACHE_TTL_MS', 60000);

// Injectable clock — overridable in tests so the TTL is verifiable without a
// real sleep. Production reads the wall clock.
let nowFn = () => Date.now();

// Real attachment src_urls come in two shapes: remote Matrix content
// (mxc:// / localmxc://) and, once Beeper caches the file locally,
// file:///root/.config/BeeperTexts/media/... — verified against a live account.
// Beeper's own /v1/assets/serve already guards this (it 403s a file:// outside
// its media dir and 400s a non-mxc/localmxc/file scheme — observed live). We do
// NOT lean on that undocumented upstream behavior: download_asset is the
// network-reachable MCP surface, so it independently allows mxc:// / localmxc://,
// allows file:// ONLY when it resolves inside the media cache, and refuses
// everything else BEFORE the fetch — defense in depth, plus a clear error
// instead of a raw Beeper 4xx. The file:// path is decoded + normalized and any
// authority/host or double-encoded dot/slash refused, so a caller can't smuggle
// ../ or a UNC host past the prefix check. Applied to BOTH the caller-supplied
// src_url and a src_url resolved off a message (a hostile sender could craft a
// file:// attachment pointing elsewhere).
const ASSET_FILE_ROOT = (() => {
  const r = process.env.BEEPERBOX_ASSET_FILE_ROOT || '/root/.config/BeeperTexts/media/';
  return r.endsWith('/') ? r : r + '/';
})();

function fileUrlInsideMediaCache(srcURL) {
  let u;
  try { u = new URL(srcURL); } catch { return false; }
  // A file:// authority/host (file://host/path) is a network/UNC semantic the
  // pathname check would miss — and we forward the ORIGINAL url, host and all.
  // Legit local attachments have no host (file:///… ; even file://localhost
  // normalizes the host away), so refuse any non-empty host.
  if (u.host) return false;
  let p;
  try { p = decodeURIComponent(u.pathname); } catch { return false; }
  // One decode matches Beeper serve's own single-decode (observed: it 404s a
  // double-encoded path as a literal, never re-decodes). Any %2e/%2f still
  // present after that decode is a DOUBLE-encoded dot/slash — an attempt to
  // smuggle ../ past normalize() — so refuse rather than forward it. (A plain
  // literal %25 in a real filename decodes to a bare % here, not %2e/%2f, so
  // this doesn't over-reject normal names.)
  if (/%2[ef]/i.test(p)) return false;
  return path.posix.normalize(p).startsWith(ASSET_FILE_ROOT);
}

function assertServableSrcUrl(srcURL) {
  const s = String(srcURL);
  if (/^(?:mxc|localmxc):\/\//i.test(s)) return;
  if (/^file:\/\//i.test(s)) {
    if (fileUrlInsideMediaCache(s)) return;
    throw rpcError(-32602, `file:// src_url must resolve inside the Beeper media cache (${ASSET_FILE_ROOT}); other paths are refused`);
  }
  throw rpcError(-32602, 'src_url must be an mxc://, localmxc://, or Beeper-cache file:// URL — other schemes are refused');
}

// Strip the port from a Host header value ("127.0.0.1:23375" -> "127.0.0.1",
// "[::1]:23375" -> "[::1]").
function hostFromHeader(value) {
  if (!value) return '';
  const h = value.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1) || h;
  const c = h.indexOf(':');
  return c >= 0 ? h.slice(0, c) : h;
}

// Constant-time check of the Authorization header against `Bearer <token>`.
// Both sides are hashed first so timingSafeEqual always gets equal-length
// buffers (it throws otherwise, and a length check would leak the length).
function bearerMatches(header) {
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(String(header || '')), digest(`Bearer ${MCP_AUTH_TOKEN}`));
}

// Returns null when the request may proceed, else { status, message }.
function httpGuard(req) {
  // DNS-rebinding guard: the browser sends the attacker's domain as Host.
  const host = hostFromHeader(req.headers.host);
  if (host && !MCP_ALLOWED_HOSTS.has(host)) {
    return { status: 403, message: `host not allowed: ${host}` };
  }
  // Cross-origin browser guard: native clients (curl, MCP runtimes) send no
  // Origin, so this only ever rejects browser-initiated cross-site requests.
  const origin = req.headers.origin;
  if (origin) {
    let oh;
    try { oh = new URL(origin).hostname.toLowerCase(); } catch { oh = null; }
    if (!oh || !(MCP_ALLOWED_HOSTS.has(oh) || MCP_ALLOWED_HOSTS.has(`[${oh}]`))) {
      return { status: 403, message: `origin not allowed: ${origin}` };
    }
  }
  // Bearer-token guard: only enforced when a token is configured.
  if (MCP_AUTH_TOKEN && !bearerMatches(req.headers.authorization)) {
    return { status: 401, message: 'unauthorized' };
  }
  return null;
}

// ─── beeper api helper ────────────────────────────────────────────

async function beeperFetch(path, opts = {}) {
  if (!BEEPER_TOKEN) throw rpcError(-32000, 'BEEPER_TOKEN env var not set — create a token in Beeper Settings > Developers and set the BEEPER_TOKEN environment variable');
  const init = {
    method: opts.method || 'GET',
    headers: { Authorization: `Bearer ${BEEPER_TOKEN}` },
  };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  // Opt-in per-call timeout (opts.timeoutMs). Default callers are unbounded as
  // before; the resolve path passes one so a hung API can't stall a send.
  let timer = null;
  if (opts.timeoutMs) {
    const ac = new AbortController();
    init.signal = ac.signal;
    timer = setTimeout(() => ac.abort(), opts.timeoutMs);
  }
  try {
    const r = await fetch(`${BEEPER_API}${path}`, init);
    if (!r.ok) {
      // httpStatus is for callers here only: clients see the code and message.
      throw Object.assign(rpcError(-32001, `beeper api ${r.status}: ${(await r.text()).slice(0, 200)}`), { httpStatus: r.status });
    }
    // Binary mode (opts.raw): return the bytes + content-type instead of
    // parsing JSON — used by download_asset to serve attachment bytes. Enforce
    // the byte cap twice: the Content-Length header (reject before buffering a
    // well-behaved large response) and the actual buffered length (in case the
    // header is absent or lies). Decoding these bytes as text would corrupt
    // them, so this path never touches r.text()/JSON.parse.
    if (opts.raw) {
      const max = opts.maxBytes || 0;
      const declared = parseInt(r.headers.get('content-length') || '', 10);
      if (max && Number.isFinite(declared) && declared > max) {
        throw rpcError(-32005, `asset is ${declared} bytes, over the ${max}-byte cap — raise BEEPERBOX_MAX_ASSET_BYTES or fetch /v1/assets/serve directly`);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (max && buf.length > max) {
        throw rpcError(-32005, `asset is ${buf.length} bytes, over the ${max}-byte cap — raise BEEPERBOX_MAX_ASSET_BYTES or fetch /v1/assets/serve directly`);
      }
      return { bytes: buf, content_type: r.headers.get('content-type') || '' };
    }
    // Some POST/DELETE endpoints return empty body — return null instead of throwing on r.json()
    const text = await r.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─── network normalization ────────────────────────────────────────
// Beeper's /v1/accounts endpoint already returns a human-readable
// network name per account ("Discord", "WhatsApp", "Beeper (Matrix)").
// We cache the accountID -> {network, network_label} map at first use
// and look up each chat by its accountID. Chat objects do NOT encode
// the network in the room ID — that's an accountID lookup.

const NETWORK_SLUGS = {
  'WhatsApp':           'whatsapp',
  'iMessage':           'imessage',
  'Telegram':           'telegram',
  'Signal':             'signal',
  'Discord':            'discord',
  'Slack':              'slack',
  'Instagram':          'instagram',
  'Facebook Messenger': 'facebook',
  'LinkedIn':           'linkedin',
  'Google Messages':    'gmessages',
  'X (Twitter)':        'twitter',
  'Beeper (Matrix)':    'matrix',
  'Matrix':             'matrix',
};

function networkSlug(label) {
  return NETWORK_SLUGS[label] || String(label || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

let accountCache = null;
let noteToSelfChatID = null;

// Beeper list endpoints answer {items:[...]}, a per-resource key ({chats:[...]} /
// {messages:[...]}) or a bare array; anything else is an empty list. `raw` is
// never null here (beeperFetch always returns parsed JSON), so no `?.`.
function unwrapList(raw, key) {
  return raw.items || raw[key] || (Array.isArray(raw) ? raw : []);
}

async function getNoteToSelfChatID() {
  if (noteToSelfChatID) return noteToSelfChatID;
  // The "single participant who is self" heuristic also matches each platform's
  // saved-messages chat (Telegram "Saved Messages", WhatsApp "Send to yourself",
  // etc.). To avoid leaking agent self-notes onto a third-party network, require
  // the chat live on the Beeper-native matrix account. Fall back to any single-
  // self chat only if no matrix one exists (preserves prior behavior for users
  // without a Beeper-native account, with a clearer error if nothing matches).
  const [accounts, raw] = await Promise.all([
    getAccountMap(),
    beeperFetch('/v1/chats?limit=100'),
  ]);
  const list = unwrapList(raw, 'chats');
  let fallback = null;
  for (const c of list) {
    const participants = c.participants?.items || [];
    if (c.participants?.total !== 1 || participants[0]?.isSelf !== true) continue;
    if (accounts[c.accountID]?.network === 'matrix') {
      noteToSelfChatID = c.id;
      return noteToSelfChatID;
    }
    if (!fallback) fallback = c.id;
  }
  if (fallback) {
    // Defeats the matrix-preferred routing but is better than failing for users
    // without a Beeper-native account. Log loudly so the behavior isn't silent
    // — if a user expects matrix-native routing and sees this, something is
    // misconfigured (matrix bridge offline, account just removed, etc.).
    process.stderr.write(`[beeperbox-mcp] note_to_self: no Beeper-native matrix chat found; falling back to non-matrix single-self chat ${fallback} — agent self-notes will route to this platform's saved-messages chat\n`);
    noteToSelfChatID = fallback;
    return noteToSelfChatID;
  }
  throw rpcError(-32002, 'note-to-self chat not found in top 100 chats — open Beeper Desktop and verify a "Note to self" chat exists');
}

// Unwrap /v1/accounts into a bare array — Beeper returns a bare array today, but
// tolerate a {items:[...]} envelope. One place so list_accounts, getAccountMap,
// and preflight agree.
function accountList(accounts) {
  return Array.isArray(accounts) ? accounts : (accounts?.items || []);
}

// accountCache: { map, at } | null. Bounded by ACCOUNT_CACHE_TTL_MS and NEVER
// populated from an empty result — see ACCOUNT_CACHE_TTL_MS above for why the old
// unbounded cache wedged after a runtime account-add / post-restart sync window.
async function getAccountMap() {
  const now = nowFn();
  const cacheValid =
    accountCache &&
    ACCOUNT_CACHE_TTL_MS > 0 &&
    (now - accountCache.at) < ACCOUNT_CACHE_TTL_MS;
  if (cacheValid) return accountCache.map;

  const list = accountList(await beeperFetch('/v1/accounts'));
  const map = {};
  for (const a of list) {
    map[a.accountID] = { network: networkSlug(a.network), network_label: a.network };
  }
  // An empty /v1/accounts is almost always the backend mid-sync (just after a
  // restart or an account-add), not a real "no accounts" state. Caching it would
  // freeze every chat verb's network labels until the *process* restarts. Serve
  // it for THIS call (the verb still returns, just with "unknown" labels) but
  // leave the cache empty so the very next call re-reads and self-heals the
  // moment the backend populates. Log it so a recurrence is diagnosable, not silent.
  if (list.length === 0) {
    process.stderr.write('[beeperbox-mcp] /v1/accounts returned 0 accounts — Beeper may still be syncing; not caching, will re-read next call\n');
    accountCache = null;
    return map;
  }
  accountCache = { map, at: now };
  return map;
}

// Map one raw /v1/accounts entry into the list_accounts shape. `status` is the
// backend's per-account connection state ("connected" / "connecting" / …) —
// surfaced (not dropped) so a caller can tell a still-syncing bridge from a real
// one instead of reading a transient as "gone".
function normalizeAccount(a) {
  return {
    account_id: a.accountID,
    network: networkSlug(a.network),
    network_label: a.network,
    status: a.status || null,
    user: {
      id: a.user?.id || null,
      display_name: a.user?.fullName || a.user?.displayText || a.user?.username || null,
    },
  };
}

// ─── chat normalizer ──────────────────────────────────────────────
// Map Beeper's raw chat object into the schema MCP clients consume.
// One shape, returned everywhere — `list_inbox`, `list_unread`, `get_chat`.
//
// Real Beeper fields (verified against /v1/chats response):
//   id            → room ID (matrix-style)
//   accountID     → maps to /v1/accounts[].network
//   title         → chat title
//   type          → "group" | "single"
//   participants  → { items: [{isSelf}], total: N }
//   lastActivity  → ISO timestamp
//   unreadCount   → integer
//   isMarkedUnread → boolean (manual "mark as unread" flag; absent → false)

// ─── message normalizer ───────────────────────────────────────────
// Map Beeper's raw message object into the second canonical shape
// MCP clients consume. Carries chat_id and network on every message
// so agents never need a second lookup for grounding.
//
// Real Beeper message fields (from /v1/chats/<id>/messages):
//   id            → message ID
//   chatID        → parent chat id
//   senderID      → sender Matrix-style ID
//   senderName    → human name
//   isSender      → true iff this user sent it
//   timestamp     → ISO 8601
//   text          → message body (when type === 'TEXT')
//   type          → 'TEXT' | 'MEDIA' | etc.
//   linkedMessageID → optional, message replied to (on type 'REACTION': message reacted to)
//   reactions     → optional, [{id, reactionKey, participantID, emoji, imgURL?}] on the target message

// Map Beeper's raw message `attachments[]` into a normalized shape MCP clients
// can act on. Pure passthrough of the fields that already ride the raw message
// — no extra fetch. `src_url` is the download reference (an mxc:// / localmxc://
// Matrix content URL, or a file:// URL into Beeper's media cache once the file
// is downloaded locally) that download_asset takes. `size` carries the byte
// length (raw `fileSize`) when present. Returns [] when
// there are no attachments, so the field is always an array.
function normalizeAttachments(raw) {
  const list = Array.isArray(raw?.attachments) ? raw.attachments : [];
  return list.map((a) => ({
    type: a.type || null,
    file_name: a.fileName || null,
    mime_type: a.mimeType || null,
    src_url: a.srcURL || null,
    size: typeof a.fileSize === 'number' ? a.fileSize : null,
    is_voice_note: !!a.isVoiceNote,
  }));
}

function normalizeMessage(raw, chat, accounts) {
  // The message's own account: a merged chat's members can be on other networks.
  const from = accounts[raw.accountID] || chat;
  return {
    id: String(raw.id),
    chat_id: raw.chatID || chat?.id || null,
    network: from?.network || 'unknown',
    network_label: from?.network_label || 'Unknown',
    sender: {
      id: raw.senderID || null,
      name: raw.senderName || null,
      is_self: !!raw.isSender,
    },
    text: raw.text || (raw.type === 'TEXT' ? '' : `[${raw.type || 'non-text'}]`),
    type: raw.type || 'TEXT',
    // Media reach: a MEDIA message carries no usable `text`, so without this an
    // agent could see "[MEDIA]" but never reach the file. Always an array.
    attachments: normalizeAttachments(raw),
    timestamp: raw.timestamp || null,
    reply_to: raw.linkedMessageID || null,
    reactions: raw.reactions || [],
    // Echo-guard origin. Defaults assume "not sent through this beeperbox";
    // applyEchoTags() upgrades to source:'api' (+ client_tag) for messages
    // the send_message / note_to_self tools recorded. See the sent-ledger
    // section below for why is_self alone can't tell these apart.
    source: 'external',
    client_tag: null,
  };
}

function normalizeChat(raw, accounts) {
  const acct = accounts[raw.accountID] || { network: 'unknown', network_label: 'Unknown' };
  const participants = raw.participants?.items || [];
  // Note-to-self = chat with exactly one participant who is yourself.
  // Catches Beeper's native Note-to-self AND each platform's saved-messages
  // chat (Telegram "Saved Messages", WhatsApp "Send to yourself", etc.).
  const isNoteToSelf = raw.participants?.total === 1 && participants[0]?.isSelf === true;
  const members = mergedMembers(raw);
  return {
    id: raw.id,
    title: raw.title || '(untitled)',
    network: acct.network,
    network_label: acct.network_label,
    is_group: raw.type === 'group' && !isNoteToSelf,
    is_note_to_self: isNoteToSelf,
    last_message_at: raw.lastActivity || null,
    unread_count: raw.unreadCount || 0,
    marked_unread: raw.isMarkedUnread === true,
    // Only on a merged chat / on a member of one; absent everywhere else.
    ...(members && { merged_chat_ids: members }),
    ...(raw.mergedIntoChatID && { merged_into_chat_id: raw.mergedIntoChatID }),
  };
}

// ─── poll cursor (no agent_name) ──────────────────────────────────
// Base64 JSON {auto, moves, ts}: `auto` names the read state kept for this
// caller (see agent bookmarks), `moves` confirms the delivered ids as in an
// agent cursor, and `ts` is the stamp of the newest message delivered, from
// which the state is rebuilt if it is gone. Releases up to v0.12.0 sent
// {ts, ids}; those still decode, and an empty ts there means "not seeded".

// Bound on the ids a cursor carries; anything beyond is crafted or corrupt.
const CURSOR_IDS_MAX = 4096;
const CURSOR_MOVES_MAX = 100;
// A generated name. The form is checked so a cursor cannot name anything else.
const GENERATED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// moves: [[chat_id, delivered ids]] (in a merged chat, one per member).
function validMoves(moves) {
  const isMove = (m) => Array.isArray(m) && typeof m[0] === 'string'
    && Array.isArray(m[1]) && m[1].every((id) => typeof id === 'string');
  return Array.isArray(moves) && moves.length <= CURSOR_MOVES_MAX && moves.every(isMove)
    && moves.reduce((n, m) => n + m[1].length, 0) <= CURSOR_IDS_MAX;
}

// → null (first call) or { name, moves, ts, known, old }; `known` are the ids of
// an old cursor, which belong to no particular chat.
function decodeCursor(cursor) {
  if (!cursor) return null;
  const bad = () => rpcError(-32602, 'poll_messages: malformed cursor — pass back the exact cursor string from the previous response, or omit it to re-seed from now');
  let s;
  try { s = JSON.parse(Buffer.from(String(cursor), 'base64').toString('utf8')); } catch { throw bad(); }
  if (!s || typeof s.ts !== 'string') throw bad();
  if (s.auto !== undefined) {
    if (typeof s.auto !== 'string' || !GENERATED_NAME.test(s.auto) || !validMoves(s.moves) || !Number.isFinite(Date.parse(s.ts))) throw bad();
    return { name: s.auto, moves: s.moves, ts: s.ts, known: [], old: false };
  }
  if (!Array.isArray(s.ids)) throw bad();
  if (s.ids.length > CURSOR_IDS_MAX) {
    throw rpcError(-32602, `poll_messages: cursor too large (${s.ids.length} ids) — it was not produced by this server; omit the cursor to re-seed`);
  }
  if (!s.ts) return null;
  if (!Number.isFinite(Date.parse(s.ts))) throw bad();
  // A new name every time: callers can hold the very same old cursor.
  return { name: crypto.randomUUID(), moves: [], ts: s.ts, known: s.ids.map(String), old: true };
}

// From everything new across the scanned chats, the OLDEST `page`: the rest
// stays unconfirmed, so it comes on a later poll.
function selectDelivery(fresh, page) {
  const sorted = fresh.slice().sort((a, b) =>
    a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1
      : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { delivered: sorted.slice(0, page), hasMore: sorted.length > page };
}

// ─── sent-message ledger (echo-guard) ─────────────────────────────
// Distinguishes "this message was sent THROUGH beeperbox's own send API"
// from "this message is from my Beeper account" (sender.is_self). On ONE
// account both the human owner's own typed messages AND the agent's API
// replies are is_self === true, so is_self cannot guard against an agent
// re-processing its own sends. We record every message send_message /
// note_to_self emits and tag it source:'api' (with any caller client_tag)
// on read-back; everything else stays source:'external'. The ledger is
// persisted to the config volume so the guard survives a restart — the
// brittle text-prefix guard this replaces was restart-durable too.
//
// PRIMARY match is exact id. The send only knows the pendingMessageID, which
// Beeper swaps for a real bridge id on ack — so we resolve the final id right
// after sending (resolveSentId) and record BOTH against the entry. A read-back
// then matches by exact id whether or not the swap happened. The content
// fallback survives only as a last-ditch safety net, and ONLY for entries we
// could NOT resolve a final id for: it matches our own (is_self) messages, in
// the same chat, inside a short window. Once an entry IS resolved, exact id is
// authoritative for it and the text fallback is deliberately disabled — that is
// what stops a human re-typing identical text from being mis-tagged as ours.
//
// CAVEAT (unverifiable in CI — no live Beeper account; validate against a real
// account before relying on it): the resolution and content fallback both
// depend on Beeper's live id/ack behavior.

const LEDGER_MAX = 500;
const LEDGER_TEXT_WINDOW_MS = 15 * 60 * 1000;
// Bound a caller-supplied client_tag so it can't bloat the persisted ledger
// (the tag is an idempotency key — 256 chars is far more than any real one).
const CLIENT_TAG_MAX = 256;

// Where the echo-guard ledger persists. BEEPERBOX_SENT_LEDGER overrides
// explicitly; otherwise a per-user XDG path under the config home. This is one
// code path for BOTH deployments — no container-detection — because os.homedir()
// is /root in the container (so the file lands on the persisted /root/.config
// volume) and the real user's home in lite mode (so a non-root host process can
// actually write it). The old hardcoded /root/.config/... default silently
// failed to persist on any normal host, degrading the echo-guard across
// restarts; this is the fix.
function ledgerPath() {
  if (process.env.BEEPERBOX_SENT_LEDGER) return process.env.BEEPERBOX_SENT_LEDGER;
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'beeperbox', 'sent-ledger.json');
}

// ─── stores two processes may share ───────────────────────────────
// The HTTP server and a --stdio process can use one config dir. So every access
// goes through readStore, which parses the file again only when it changed since
// this process last read or wrote it, and a change is read, mutate, write with no
// await in between. No lock: two writes within the same moment can lose one.
const ledgerStore = { data: null, stamp: null };
const bookmarkStore = { data: null, stamp: null };

// A rename over a file changes this. Errors (ENOENT…) are stamps too.
function fileStamp(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}`;
  } catch (e) { return e.code; }
}

function readStore(store, file, load) {
  const stamp = fileStamp(file);
  if (`${file} ${stamp}` !== store.stamp) {
    store.data = load(file);
    // load may have moved a bad file aside; without this the next access would
    // load again and drop what could not be written since.
    store.stamp = `${file} ${fileStamp(file) === 'ENOENT' ? 'ENOENT' : stamp}`;
  }
  return store.data;
}

// Throws like writeJsonAtomic.
function writeStore(store, file) {
  store.stamp = `${file} ${writeJsonAtomic(file, store.data)}`;
}

// array of { chat_id, addressed_chat_id?, sent_ids[], resolved, text_hash, client_tag, ts }

function textHash(text) {
  return crypto.createHash('sha256')
    .update(String(text == null ? '' : text).trim())
    .digest('hex')
    .slice(0, 16);
}

function readLedgerFile(file) {
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(arr)) return arr.slice(-LEDGER_MAX);
  } catch { /* best-effort: no ledger yet, unreadable, or bad json → start empty */ }
  return [];
}

function loadLedger() {
  return readStore(ledgerStore, ledgerPath(), readLedgerFile);
}

let ledgerPersistWarned = false;
function persistLedger() {
  try {
    // writeJsonAtomic creates the per-user XDG dir (absent on a fresh host) and
    // renames a tmp file into place, so a crash mid-write can't truncate the ledger.
    writeStore(ledgerStore, ledgerPath());
  } catch (e) {
    // Swallow — a degraded echo-guard must never take down a send. Warn once.
    if (!ledgerPersistWarned) {
      ledgerPersistWarned = true;
      process.stderr.write(`[beeperbox-mcp] sent-ledger persist failed (${e.code || e.message}) — echo-guard degrades to in-memory for this run\n`);
    }
  }
}

function recordSent({ chat_id, addressed_chat_id, sent_id, text, client_tag }) {
  const entry = {
    chat_id,
    // Carries every id this send is known by — the pendingMessageID now, the
    // resolved bridge id once addResolvedId() lands it. `resolved` flips true
    // when we have the authoritative final id (retires the text fallback).
    sent_ids: sent_id ? [String(sent_id)] : [],
    resolved: false,
    text_hash: textHash(text),
    client_tag: client_tag ? String(client_tag).slice(0, CLIENT_TAG_MAX) : null,
    ts: Date.now(),
  };
  // Merged chat: the send returns a child id, a read-back may carry either.
  if (addressed_chat_id && addressed_chat_id !== chat_id) entry.addressed_chat_id = addressed_chat_id;
  appendToLedger(loadLedger(), entry);
  persistLedger();
  return entry; // so the caller can attach the resolved id (addResolvedId)
}

function appendToLedger(entries, entry) {
  entries.push(entry);
  if (entries.length > LEDGER_MAX) entries.splice(0, entries.length - LEDGER_MAX);
}

// Attach the resolved final bridge id to a ledger entry and mark it exact-id
// authoritative, then persist so the resolution survives a restart. Idempotent.
function addResolvedId(entry, finalID) {
  if (!entry || !finalID) return;
  const s = String(finalID);
  // The ledger may have been read again since recordSent returned `entry`: change
  // the one in it now, and put ours back if another process's write dropped it.
  const entries = loadLedger();
  let now = entries.find((e) => e.ts === entry.ts && e.chat_id === entry.chat_id && e.sent_ids?.[0] === entry.sent_ids?.[0]);
  if (!now) appendToLedger(entries, now = entry);
  if (!now.sent_ids) now.sent_ids = [];
  if (!now.sent_ids.includes(s)) now.sent_ids.push(s);
  now.resolved = true;
  persistLedger();
}

// Best-effort resolve a pendingMessageID to the final bridge id Beeper assigns
// on ack. The ack is asynchronous, so GET the message back a few times until
// its id differs from the pending one. Returns the final id, or null if it
// never swapped within the retry budget (caller keeps the pending id + text
// fallback). Never throws — a degraded echo-guard must never fail a send.
async function resolveSentId(chatID, pendingMessageID) {
  const pend = pendingMessageID ? String(pendingMessageID) : '';
  if (!pend || !chatID || RESOLVE_RETRIES <= 0) return null;
  for (let attempt = 0; attempt < RESOLVE_RETRIES; attempt++) {
    try {
      const m = await beeperFetch(
        `/v1/chats/${encodeURIComponent(chatID)}/messages/${encodeURIComponent(pend)}`,
        { timeoutMs: RESOLVE_TIMEOUT_MS },
      );
      // GET is by id → a single message object. Only trust that shape: a
      // list/other response would let us read an arbitrary message's id and
      // store the WRONG final id, which would mis-tag an unrelated read-back.
      const id = m && m.id != null ? String(m.id) : null;
      if (id && id !== pend) {
        return id; // swapped to the real bridge id
      }
    } catch { /* not acked yet, timed out, or transient — retry */ }
    if (attempt < RESOLVE_RETRIES - 1 && RESOLVE_DELAY_MS > 0) {
      await new Promise((r) => setTimeout(r, RESOLVE_DELAY_MS));
    }
  }
  return null;
}

// True when a ledger entry was sent to this chat, under either of its ids.
function entryInChat(e, chatID) {
  return e.chat_id === chatID || (!!e.addressed_chat_id && e.addressed_chat_id === chatID);
}

// Pure: decide api-vs-external origin + echoed client_tag for one message
// given the ledger entries and a `now`. Exact id match first (high
// confidence); content fallback only for our own recent same-chat sends.
function matchSentMessage(msg, entries, now) {
  const mid = String(msg.id);
  // 1. Exact id match — high confidence. Checks every id the send is known by:
  //    the pendingMessageID and (once resolved) the final bridge id, so a
  //    read-back matches whether or not Beeper swapped the id on ack. Tolerates
  //    the legacy single-`sent_id` entry shape for ledgers written pre-upgrade.
  for (const e of entries) {
    if (!entryInChat(e, msg.chat_id)) continue;
    const ids = e.sent_ids || (e.sent_id ? [e.sent_id] : []);
    for (const id of ids) {
      if (id && String(id) === mid) return { source: 'api', client_tag: e.client_tag || null };
    }
  }
  // 2. Last-ditch text fallback — ONLY for our own (is_self) messages, same
  //    chat, recent window, AND only against entries whose final id we could
  //    NOT resolve (resolved !== true). Once an entry is resolved, step 1 is
  //    authoritative for it; skipping its text match is what keeps a human
  //    re-typing identical text from being mis-tagged as ours and dropped.
  if (msg.is_self) {
    const h = textHash(msg.text);
    for (const e of entries) {
      if (!entryInChat(e, msg.chat_id)) continue;
      if (e.resolved === true) continue;
      if (e.text_hash === h && (now - e.ts) <= LEDGER_TEXT_WINDOW_MS) {
        return { source: 'api', client_tag: e.client_tag || null };
      }
    }
  }
  return { source: 'external', client_tag: null };
}

// Stamp source/client_tag onto already-normalized messages.
function applyEchoTags(messages, now) {
  const entries = loadLedger();
  return messages.map((m) => {
    const meta = matchSentMessage(
      { id: m.id, chat_id: m.chat_id, text: m.text, is_self: m.sender.is_self },
      entries,
      now,
    );
    return { ...m, source: meta.source, client_tag: meta.client_tag };
  });
}

// ─── tool registry ────────────────────────────────────────────────

const AGENT_NAME_DESCRIPTION = 'Optional, opt-in. Omit for Beeper\'s own unread state. Pass a name to use that agent\'s own read pointer, moved by read_chat and by confirmed poll_messages batches with the same name; until one of them has set a pointer for a chat the count is Beeper\'s unread count (a first poll_messages sets one for every listed chat that has messages). One agent reading never changes another\'s.';

const TOOLS = [
  {
    name: 'list_accounts',
    description: 'List all messaging accounts (networks) connected to this Beeper account. Each account corresponds to one platform — WhatsApp, Telegram, Discord, etc. Use this to see which platforms are reachable before calling other tools, or to discover what kinds of chats exist. Returns network slug (machine-readable, e.g. "whatsapp"), network label (human, e.g. "WhatsApp"), the underlying account ID, the bridge connection `status` ("connected", "connecting", etc. — lets you tell a still-syncing account from a real one rather than reading a transient as "gone"), and the user\'s display name on that platform.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_chat',
    description: 'Fetch metadata for one specific chat by ID. Returns the same Chat schema as list_inbox so the caller does not need to learn a second shape. Use this when you have a chat ID from a previous call (e.g. from list_inbox or search_messages) and need its current state — most often to check unread_count, last_message_at, or title before replying. unread_count is Beeper\'s own unread state. Opt-in: pass agent_name to also get agent_unread_count, counted from your own read pointer (messages from others, reactions excluded, since your own read_chat or confirmed poll_messages; the human reading does not change it); until one of those has set your pointer for the chat it shows Beeper\'s unread count. agent_unread_capped:true means the count is a lower bound. A result with merged_into_chat_id is one member of a merged chat: use that id for the whole conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat ID to fetch (the `id` field from any Chat object returned by list_inbox or get_chat).' },
        agent_name: { type: 'string', description: AGENT_NAME_DESCRIPTION },
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_chat',
    description: 'Fetch the most recent messages from one chat. If you pass agent_name (optional, opt-in), moves that agent\'s own read pointer up to the newest message, even if limit is smaller than the unread count; pass limit >= agent_unread_count to see every unread message. Without agent_name no pointer is touched. Returns messages in chronological order (oldest to newest within the page) with normalized sender info, network, and chat_id propagated to every message. Use this to read context before replying, or to pull the last few messages of a conversation for the LLM to reason about.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat ID to read from (the `id` field from any Chat object).' },
        limit: { type: 'integer', description: 'Max messages to return (default 20)', default: 20, minimum: 1, maximum: 100 },
        agent_name: { type: 'string', description: AGENT_NAME_DESCRIPTION },
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'archive_chat',
    description: 'Archive or unarchive a chat. Archived chats are moved out of the active inbox (list_inbox no longer returns them) but messages and history are preserved. Use this to clean up handled chats after replying or processing them. Beeper does not expose a mark-as-read endpoint, so archiving is the closest primitive for the "I am done with this conversation" pattern. Pass archived=false to unarchive.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat ID to archive (the `id` field from any Chat object).' },
        archived: { type: 'boolean', description: 'true to archive (default), false to unarchive', default: true },
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_inbox',
    description: 'List the most recently active chats from the user\'s connected messaging accounts. Excludes the bot\'s own note-to-self chat (use note_to_self for that). Returns chat metadata including network (whatsapp/telegram/imessage/etc.), title, unread count, and last activity timestamp.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max chats to return (default 20)', default: 20, minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_messages',
    description: 'Full-text search across all messages in all chats. Returns matching messages with chat_id and network propagated so the LLM can immediately tell which conversation each hit belongs to without a second lookup. Use this for follow-up questions ("what did Sara say about the contract?"), historical lookups, or finding old context the agent does not have in its current window. Older history may not be indexed if Beeper has not synced it — see the "top 20 active chats" caveat in the GUIDE.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The text to search for. Plain text — no special operators.', minLength: 1 },
        limit: { type: 'integer', description: 'Max messages to return (default 20, max 20: Beeper rejects more)', default: 20, minimum: 1, maximum: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'note_to_self',
    description: 'Send a message to the bot\'s own Note to self chat — the dedicated command/control channel for the agent itself. Use this for agent self-notes ("processed 5 customer messages"), debugging output, scheduled reminders to self, or anything you want recorded but NOT seen by anyone else. Auto-resolves the correct chat ID, so no chat_id parameter needed. The note-to-self chat is excluded from list_inbox / list_unread / search_messages, so messages here will not pollute customer inbox views.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note text. Markdown supported.', minLength: 1 },
        client_tag: { type: 'string', description: 'Optional idempotency/echo tag. Recorded against this send and echoed back on the message as `client_tag` when it reappears in poll_messages / read_chat (where it is also marked source:"api"), so an agent can recognize and skip its own programmatic sends.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send a text message to a chat. The headline write operation. Use this to reply to a customer, send a notification, or initiate a conversation. The chat must already exist (use a chat_id from list_inbox / list_unread / search_messages / get_chat). Markdown is supported in the text. To reply specifically to one message rather than just adding to the conversation, pass reply_to_message_id. Returns the new message ID for downstream operations like react_to_message. Pass keep_unread:true to keep the chat showing unread in Beeper if it was unread before this send (a send otherwise marks the chat read); the exact unread divider cannot be restored (Beeper limitation). A send never moves an agent\'s own read pointer (agent_name): only read_chat and poll_messages do. Before an agent has a pointer for a chat its agent_unread_count is Beeper\'s own count, which a send clears.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat ID to send to (the `id` field from any Chat object).' },
        text: { type: 'string', description: 'The message body. Markdown supported.', minLength: 1 },
        reply_to_message_id: { type: 'string', description: 'Optional. Pass a message_id to send this as a reply to that specific message instead of as a new conversation entry.' },
        client_tag: { type: 'string', description: 'Optional idempotency/echo tag. Recorded against this send and echoed back on the message as `client_tag` when it reappears in poll_messages / read_chat (where it is also marked source:"api"), so an agent can recognize and skip its own programmatic sends.' },
        keep_unread: { type: 'boolean', description: 'Optional (default false). If the chat is unread before the send, re-flag it unread afterwards. Result adds kept_unread (true only when re-flagged) and, on failure, keep_unread_warning. Never fails the send.', default: false },
      },
      required: ['chat_id', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'react_to_message',
    description: 'Add an emoji reaction to a specific message. The lightest possible "I saw it" or "ack" signal — use this when you want to acknowledge a message without sending a full reply. Pass the unicode emoji directly (e.g. "👍", "❤️", "✅"). Reactions are visible to the message sender on every supported network (WhatsApp, iMessage, Telegram, Discord, Slack, Signal, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'The chat ID containing the message (the `chat_id` field from any Message object).' },
        message_id: { type: 'string', description: 'The message ID to react to (the `id` field from any Message object).' },
        emoji: { type: 'string', description: 'The unicode emoji to react with (e.g. "👍", "❤️", "✅").' },
      },
      required: ['chat_id', 'message_id', 'emoji'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_unread',
    description: 'List chats that have one or more unread messages. Same Chat schema as list_inbox, filtered to only chats where unread_count > 0 or marked_unread is true (manually flagged unread, e.g. via send_message keep_unread). Without agent_name that is Beeper\'s own unread state. Opt-in: with agent_name, each result also carries agent_unread_count (your own read pointer, moved by read_chat and poll_messages; Beeper\'s unread count while you have no pointer for a chat), and chats with agent_unread_count > 0 are listed too. A chat can be listed with agent_unread_count 0 (the human has not read it in Beeper, but you have). marked_unread is Beeper\'s flag for the human and stays set until the human opens the chat, even if you have read or answered it; agent_unread_count is your own count. Use this as the primary "what needs my attention right now?" tool — agents typically call this first to triage, then read_chat on each result to fetch the actual unread messages.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max chats to return (default 20)', default: 20, minimum: 1, maximum: 100 },
        agent_name: { type: 'string', description: AGENT_NAME_DESCRIPTION },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'poll_messages',
    description: 'Passive "what is new since I last looked?" feed — the watch primitive for a poll loop. Returns new messages across recent chats (or one chat if chat_id is given), each in the normalized Message schema, plus a cursor. Handle the messages, then save the cursor to disk and pass it back on the next call, also after a restart. It never marks anything read in Beeper, never archives, never sends. If has_more is true, poll again with the new cursor before sleeping. failed_chats (present only then) lists chat ids Beeper could not return: that is not "nothing new", and their messages come on a later poll. If every chat fails, the call errors instead. Includes the account\'s own messages (sender.is_self may be true) on purpose: the owner messaging themselves in Note to self is a real inbound signal. To avoid answering your own sends, branch on `source`, NOT is_self: "api" means this beeperbox sent it via send_message / note_to_self (skip these), "external" is everything else (the owner\'s own typing included). A message with type "REACTION" is an emoji reaction: reply_to is the message reacted to (null once the reaction is removed), and the emoji is in that message\'s `reactions` (read_chat shows the current list). Some reactions never bring a message (in WhatsApp groups, other people\'s on each other\'s messages), and changing or removing one may not either. The first reaction you add to a message with react_to_message comes back too, as "external". The first call (omit cursor) SEEDS: {cursor, messages: [], seeded: true}, meaning "from now"; later calls return what has arrived since. Passing a returned cursor back marks that batch read for this caller; an unconfirmed batch comes again (at least once). Each poll asks Beeper about each of the 100 most recent chats (about 100 requests, with or without agent_name): every 20 s is a good interval, shorter is your choice and costs CPU. WITHOUT agent_name: the read state is kept by the server under a generated name carried in the cursor, apart from every agent_name. If that state is lost, or unused for 30 days, it is rebuilt from the cursor, which is never refused for that. WITH agent_name (opt-in): follows and writes that agent\'s own read pointer, shared with read_chat and the unread counts. Messages from before the name\'s first use are never delivered; the first call can return messages if the name was already used.',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: { type: 'string', description: 'Opaque cursor from a previous poll_messages response. Omit on the first call to seed from now. Pass back verbatim — never construct or parse it.' },
        chat_id: { type: 'string', description: 'Optional. Restrict the feed to one chat (the `id` from any Chat object). Omit to watch all recent chats.' },
        agent_name: { type: 'string', description: AGENT_NAME_DESCRIPTION },
        limit: { type: 'integer', description: 'Max messages to return this call (default 50). If more are pending, has_more is true and they come on the next poll.', default: 50, minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'download_asset',
    description: 'Download the bytes of a message attachment (image, PDF, document, voice note, etc.) and return them base64-encoded. This is the MCP-only way to reach an attachment\'s actual content — use it after read_chat / poll_messages surfaces a message whose `attachments[]` carries a `src_url`. Reference the attachment EITHER by passing its `src_url` directly (the value from a normalized attachment — an mxc:// / localmxc:// URL, or a file:// URL inside Beeper\'s local media cache; arbitrary file:// paths and other schemes are refused), OR by `chat_id` + `message_id` (+ optional `index` to pick one of several attachments), in which case beeperbox resolves the src_url for you and also returns the attachment\'s file_name / mime_type / size. Returns { content_type, bytes, encoding: "base64", data_base64, ... }. Large files are capped (default 8 MiB) to keep the JSON-RPC result bounded — raise BEEPERBOX_MAX_ASSET_BYTES if you need bigger.',
    inputSchema: {
      type: 'object',
      properties: {
        src_url: { type: 'string', description: 'The attachment\'s `src_url` from a normalized Message attachment — an mxc:// / localmxc:// URL or a file:// URL inside Beeper\'s media cache. Arbitrary file:// paths and other schemes are refused. Provide this, OR chat_id + message_id.' },
        chat_id: { type: 'string', description: 'The chat containing the message. Required if src_url is omitted (used with message_id to resolve the attachment).' },
        message_id: { type: 'string', description: 'The message whose attachment to download. Required if src_url is omitted.' },
        index: { type: 'integer', description: 'Which attachment to download when resolving by message_id and the message has more than one (default 0).', default: 0, minimum: 0 },
      },
      additionalProperties: false,
    },
  },
];

// The chats a poll scans: one if chat_id is given, else the first 100 listed.
async function pollChats(args) {
  const accounts = await getAccountMap();
  const raw = args.chat_id
    ? [await beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}`)]
    : unwrapList(await beeperFetch('/v1/chats?limit=100'), 'chats');
  // `pointers` is internal (for agent_name): a poll never returns these objects.
  return { accounts, chats: raw.map((c) => ({ ...normalizeChat(c, accounts), pointers: mergedMembers(c) || [c.id] })) };
}

async function pollMessages(args) {
  if (args.agent_name) return pollAgentMessages(args);
  const cur = decodeCursor(args.cursor); // null ⇒ first call
  const name = cur ? cur.name : crypto.randomUUID();
  const listed = await pollChats(args);
  // Only now, so a failed chat list leaves no half-made state behind. A state
  // that has gone (lost, or cleaned up) starts again at the cursor's ts.
  const created = generatedState(name, cur?.ts);
  // An old cursor's ids name no chat: they count as read in each one.
  if (created && cur?.known.length) confirmRead(name, listed.chats.flatMap((c) => c.pointers.map((id) => [id, cur.known])));
  confirmRead(name, cur?.moves || []);

  // A first or old-cursor call makes its state under a new name: if it fails, the
  // caller never gets that name, so the state goes too.
  const pollNew = async (limit) => {
    try {
      return await pollPointers(name, listed, limit);
    } catch (e) {
      if (!cur || cur.old) dropState(name);
      throw e;
    }
  };

  if (!cur) {
    // Seed: what is there already counts as seen. It goes into the cursor, which
    // confirms it on the next call, also into a rebuilt state.
    const { moves, failed } = await pollNew(Infinity);
    const ts = agentRecord(name).since;
    return { cursor: encodeNamelessCursor(name, moves, ts), messages: [], has_more: false, seeded: true, ...failedChats(failed) };
  }

  const page = Math.min(Math.max(args.limit || 50, 1), 100);
  const { delivered, moves, hasMore, failed } = await pollNew(page);
  // An old cursor is replaced even with nothing to deliver: it carries no name.
  if (!delivered.length && !cur.old) return { cursor: args.cursor, messages: [], has_more: hasMore, ...failedChats(failed) };
  // Its ids were marked read in every chat; the new cursor keeps them per chat.
  const confirmed = !cur.old ? cur.moves : listed.chats.flatMap((c) => c.pointers
    .map((id) => [id, cur.known.filter((k) => getBookmark(name, id)?.ids.includes(k))])
    .filter((m) => m[1].length));
  let ts = cur.ts;
  for (const m of delivered) if (Date.parse(m.timestamp) > Date.parse(ts)) ts = m.timestamp;
  // While ts stands still, ids confirmed earlier may be stamped at or after it:
  // keep them, or a rebuilt state would deliver them again.
  return {
    cursor: encodeNamelessCursor(name, ts === cur.ts ? [...confirmed, ...moves] : moves, ts),
    messages: applyEchoTags(delivered, Date.now()),
    has_more: hasMore,
    ...failedChats(failed),
  };
}

// One entry per chat, newest ids kept within what validMoves accepts.
function encodeNamelessCursor(auto, moves, ts) {
  const byChat = new Map();
  for (const [chatID, ids] of moves) byChat.set(chatID, [...new Set([...(byChat.get(chatID) || []), ...ids])]);
  let kept = [...byChat].slice(-CURSOR_MOVES_MAX);
  let over = kept.reduce((n, m) => n + m[1].length, 0) - CURSOR_IDS_MAX;
  kept = kept.map(([chatID, ids]) => {
    const drop = Math.max(0, Math.min(over, ids.length));
    over -= drop;
    return [chatID, ids.slice(drop)];
  });
  return Buffer.from(JSON.stringify({ auto, moves: kept, ts }), 'utf8').toString('base64');
}

// ─── agent bookmarks ──────────────────────────────────────────────
// Each poller's own read pointer per chat, independent of the human's Beeper
// read marker: { agent_name: { since, chats: { chat_id: { cursor, ids } } } }.
// The name is the caller's agent_name, or one generated for a poll without it;
// only those carry `used`, the day of their last poll.
// `since` is the agent's first use: anything stamped earlier is history to it. A
// pointer is a Beeper-issued cursor ('' = none yet) plus the message ids already
// read after it. Stored beside the sent-ledger.
function bookmarksPath() {
  return path.join(path.dirname(ledgerPath()), 'agent-bookmarks.json');
}

let bookmarksPersistWarned = false;

function bookmarksLog(m) { process.stderr.write(`[beeperbox-mcp] agent-bookmarks: ${m}\n`); }

// Caller-supplied, so bounded like client_tag.
function agentKey(agentName) {
  return String(agentName).slice(0, CLIENT_TAG_MAX);
}

// Both levels are keyed by caller-supplied strings: null prototypes keep
// "__proto__" / "constructor" ordinary keys.
const nullProto = (obj) => Object.assign(Object.create(null), obj);

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isBookmark = (b) => isPlainObject(b) && typeof b.cursor === 'string'
  && Array.isArray(b.ids) && b.ids.every((id) => typeof id === 'string');

function readBookmarksFile(file) {
  const bookmarks = Object.create(null);
  // v0.11.0 kept sortKey positions, which cannot become cursors.
  const old = path.join(path.dirname(ledgerPath()), 'agent-positions.json');
  if (fs.existsSync(old)) bookmarksLog(`${old} is no longer used; ${moveAside(old, 'replaced')}`);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') {
      bookmarksLog(`${file} unreadable (${e.code || e.message}); ${moveAside(file, 'unreadable')}; starting empty`);
    }
    return bookmarks;
  }
  let j;
  let reason = null;
  try { j = JSON.parse(raw); } catch (e) { reason = `not valid JSON (${e.message})`; }
  const isAgent = (v) => isPlainObject(v) && Number.isFinite(Date.parse(v.since))
    && (v.used === undefined || Number.isFinite(v.used))
    && isPlainObject(v.chats) && Object.values(v.chats).every(isBookmark);
  if (!reason && !(isPlainObject(j) && Object.values(j).every(isAgent))) {
    reason = 'not {agent: {since, chats: {chat: {cursor, ids}}}}';
  }
  if (reason) {
    bookmarksLog(`${file} is corrupt (${reason}); ${moveAside(file, 'corrupt')}; starting empty`);
    return bookmarks;
  }
  for (const [agent, v] of Object.entries(j)) bookmarks[agent] = { since: v.since, used: v.used, chats: nullProto(v.chats) };
  return bookmarks;
}

function loadBookmarks() {
  return readStore(bookmarkStore, bookmarksPath(), readBookmarksFile);
}

function saveBookmarks() {
  try {
    writeStore(bookmarkStore, bookmarksPath());
  } catch (e) {
    // Best-effort: a bookmark that fails to persist must never fail a tool call.
    if (!bookmarksPersistWarned) {
      bookmarksPersistWarned = true;
      bookmarksLog(`persist failed (${e.code || e.message}) — bookmarks are in-memory only for this run`);
    }
  }
}

// The agent's record, created on first use: the only writer of `since` (whole
// seconds, as some networks stamp; a rebuilt state passes its own, exact).
function agentRecord(agentName, since) {
  const all = loadBookmarks();
  const agent = agentKey(agentName);
  if (!all[agent]) {
    all[agent] = { since: since || new Date(Math.floor(nowFn() / 1000) * 1000).toISOString(), chats: Object.create(null) };
    saveBookmarks();
  }
  return all[agent];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const GENERATED_KEEP_MS = 30 * DAY_MS;

// The state of a generated name: created if missing (true), and dropping the
// ones unused too long. The only writer of `used`, at most once a day.
function generatedState(name, since) {
  const all = loadBookmarks();
  const now = nowFn();
  const known = all[name];
  if (known) {
    if (now - known.used >= DAY_MS) { known.used = now; saveBookmarks(); }
    return false;
  }
  for (const [other, v] of Object.entries(all)) {
    if (now - v.used > GENERATED_KEEP_MS) delete all[other]; // named agents have no `used`
  }
  agentRecord(name, since).used = now;
  saveBookmarks();
  return true;
}

// For a generated name no cursor carries.
function dropState(name) {
  delete loadBookmarks()[name];
  saveBookmarks();
}

function getBookmark(agentName, chatID) {
  return loadBookmarks()[agentKey(agentName)]?.chats[chatID];
}

// A merged chat (`merge.chatIDs`) has no read pointer: Beeper keeps one per
// member, and the merged chat's cursor cannot serve as one. So agent pointers are
// kept under member ids. Returns those ids, or null for a chat that is not merged.
function mergedMembers(raw) {
  return raw.merge?.chatIDs?.length ? raw.merge.chatIDs : null;
}

// merge.chatIDs lists every membership, also chats that are not on this device
// (404). Like Beeper, skip such a member. Ask this about merged members only.
const notOnDevice = (e) => e.httpStatus === 404;

// The only writer of a chat's pointer; whole records: agentRecord, generatedState, dropState.
function setBookmark(agentName, chatID, { cursor, ids }) {
  agentRecord(agentName).chats[chatID] = { cursor, ids };
  saveBookmarks();
}

// Write-tmp-then-rename (mode 0600), creating the parent dir. Throws on failure;
// each caller decides how to degrade. Returns the new file's stamp, taken before
// the rename (which keeps it) so another process's write cannot slip in between.
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  const stamp = fileStamp(tmp);
  fs.renameSync(tmp, file);
  return stamp;
}

// A chat's messages, following Beeper's cursors until `max` are held or Beeper
// has no more (the route has no limit parameter; pages are ~20-25). Default:
// from the newest page backwards. With `after`: forwards from that cursor. With
// `reached`, stop after a page (of raw messages) it returns true for.
// Returns { items, more (Beeper has further pages), first (the first page),
// oldestCursor (of the last page fetched) }.
async function fetchMessages(chatID, max, { reached, after } = {}) {
  const base = `/v1/chats/${encodeURIComponent(chatID)}/messages`;
  const [direction, nextKey] = after ? ['after', 'newestCursor'] : ['before', 'oldestCursor'];
  const from = (cursor) => `${base}?cursor=${encodeURIComponent(cursor)}&direction=${direction}`;
  const items = [];
  let url = after ? from(after) : base;
  let first;
  let oldestCursor;
  let more = false;
  while (items.length < max) {
    const raw = await beeperFetch(url);
    const page = unwrapList(raw, 'messages');
    first = first || { items: page, oldestCursor: raw.oldestCursor, newestCursor: raw.newestCursor };
    items.push(...page);
    oldestCursor = raw.oldestCursor;
    more = page.length > 0 && raw.hasMore === true && !!raw[nextKey];
    if (!more || (reached && reached(page))) break;
    url = from(raw[nextKey]);
  }
  return { items, more, first, oldestCursor };
}

// ─── what is new for an agent ─────────────────────────────────────
// Beyond this many messages after the pointer a fetch stops; the rest follow
// once these are read (the count is then a lower bound).
const AGENT_UNREAD_MAX = 100;

// The one answer to "what is new for this agent in this chat", for the count and
// for poll_messages: after the pointer, not already read, and stamped at or after
// the agent's `since`. Returns { items (raw), more }.
// Pages holding nothing new are stepped over and the pointer saved past them; it
// stays one page behind, so a same-second arrival is still after the cursor.
async function agentNewMessages(chatID, agentName) {
  const since = Date.parse(agentRecord(agentName).since);
  const stored = getBookmark(agentName, chatID);
  const read = new Set(stored?.ids);
  const old = (m) => !(Date.parse(m.timestamp) >= since);
  const isNew = (m) => !read.has(String(m.id)) && !old(m);
  let cursor = stored?.cursor || '';
  let items = [];
  let more = false;
  let next = null; // the pointer to save: only ever past messages with nothing new
  if (cursor) {
    let at = cursor;
    while (items.length < AGENT_UNREAD_MAX) {
      const r = await fetchMessages(chatID, 1, { after: at }); // one page
      items.push(...r.items);
      more = r.more && r.first.newestCursor !== at;
      if (!more) break;
      at = r.first.newestCursor;
      if (!items.some(isNew)) { cursor = at; items = []; }
    }
    if (cursor !== stored.cursor) next = { cursor, ids: items.map((m) => String(m.id)).filter((id) => read.has(id)) };
  } else {
    // First look: newest backwards until a whole page is older than `since`. The far
    // end of that walk is the pointer, unless something new sits right at it (a chat
    // with no older history): what is at the cursor is not after it.
    const r = await fetchMessages(chatID, Infinity, { reached: (page) => page.every(old) });
    items = r.items;
    const end = items.at(-1)?.timestamp;
    if (r.oldestCursor && !items.some((m) => isNew(m) && m.timestamp <= end)) {
      next = { cursor: String(r.oldestCursor), ids: items.filter((m) => !isNew(m)).map((m) => String(m.id)) };
    }
  }
  // Not if read_chat or a confirmation moved the pointer while we were fetching,
  // here or in another process. By value: a file read again makes new objects.
  if (next && JSON.stringify(getBookmark(agentName, chatID)) === JSON.stringify(stored)) setBookmark(agentName, chatID, next);
  return { items: items.filter(isNew), more };
}

// Agent unread for one RAW chat: what is new, minus our own and hidden
// (reactions). No pointer yet: Beeper's own unreadCount, with no request. With
// `previewShortcut`, no request (count 0) when the latest message is already
// read. A merged chat is the sum of its members; one without a pointer adds its
// own unreadCount. Returns { count, capped } or null on failure.
async function agentUnreadFor(raw, agentName, { previewShortcut } = {}) {
  agentRecord(agentName);
  const members = mergedMembers(raw);
  const ids = members || [raw.id];
  if (!ids.some((id) => getBookmark(agentName, id))) return { count: raw.unreadCount || 0, capped: false };
  // Not for a merged chat: the preview proves a read in one member only.
  if (previewShortcut && !members && getBookmark(agentName, raw.id)?.ids.includes(String(raw.preview?.id))) return { count: 0, capped: false };
  try {
    let count = 0;
    let capped = false;
    for (const id of ids) {
      try {
        if (!getBookmark(agentName, id)) {
          count += (await beeperFetch(`/v1/chats/${encodeURIComponent(id)}`)).unreadCount || 0;
          continue;
        }
        const { items, more } = await agentNewMessages(id, agentName);
        count += items.filter((m) => !m.isSender && !m.isHidden).length;
        capped = capped || more;
      } catch (e) {
        if (!(members && notOnDevice(e))) throw e;
      }
    }
    return { count, capped };
  } catch (e) {
    bookmarksLog(`unread count for ${raw.id} failed (${e.message})`);
    return null;
  }
}

// ─── agent poll ───────────────────────────────────────────────────
// poll_messages: with agent_name, or under a generated name. Its cursor is the
// confirmation: for each chat in the batch (in a merged chat, each member),
// [chat_id, delivered ids]. Passing it back marks those ids read. Ids are only
// ever added, so an old cursor cannot rewind anything.
const AGENT_POLL_PARALLEL = 4;

function encodeAgentCursor(agent, moves) {
  return Buffer.from(JSON.stringify({ agent, moves }), 'utf8').toString('base64');
}

function decodeAgentCursor(cursor, agent) {
  if (!cursor) return [];
  const bad = (why) => rpcError(-32602, `poll_messages: ${why}`);
  let c;
  try { c = JSON.parse(Buffer.from(String(cursor), 'base64').toString('utf8')); } catch { c = undefined; }
  if (isPlainObject(c) && typeof c.ts === 'string') {
    throw bad('this cursor is from a poll without agent_name — omit it on the first poll with agent_name');
  }
  if (!isPlainObject(c) || typeof c.agent !== 'string' || !validMoves(c.moves)) {
    throw bad('malformed cursor — pass back the exact cursor string from the previous response, or omit it');
  }
  if (c.agent !== agent) throw bad('this cursor belongs to another agent_name');
  return c.moves;
}

async function pollAgentMessages(args) {
  const name = args.agent_name;
  const agent = agentKey(name);
  const page = Math.min(Math.max(args.limit || 50, 1), 100);
  const moves = decodeAgentCursor(args.cursor, agent);
  // Starting over here would skip whatever arrived since that cursor, unnoticed.
  if (args.cursor && !loadBookmarks()[agent]) {
    throw rpcError(-32602, 'poll_messages: no saved read state for this agent_name (agent-bookmarks.json lost or not writable); omit the cursor to start from now, and use read_chat for what arrived meanwhile');
  }
  const seeding = Object.keys(agentRecord(name).chats).length === 0;
  confirmRead(name, moves);
  const r = await pollPointers(name, await pollChats(args), page);
  const out = {
    cursor: encodeAgentCursor(agent, r.moves),
    messages: applyEchoTags(r.delivered, Date.now()),
    has_more: r.hasMore,
    ...failedChats(r.failed),
  };
  if (seeding && !r.delivered.length) out.seeded = true;
  return out;
}

// Mark delivered ids read. Nothing is written for ids already there.
function confirmRead(name, moves) {
  for (const [chatID, ids] of moves) {
    const b = getBookmark(name, chatID);
    if (b && ids.every((id) => b.ids.includes(id))) continue;
    setBookmark(name, chatID, { cursor: b?.cursor || '', ids: [...new Set([...(b?.ids || []), ...ids])] });
  }
}

// What is new for `name` across the listed chats: the oldest `page` of it, the
// moves that would confirm that, whether more is waiting, and `failed`: the listed
// chats Beeper could not return (in a merged chat, any member). Throws the first
// error when no listed chat could be read at all.
async function pollPointers(name, { accounts, chats }, page) {
  // One entry per pointer: a merged chat has one per member.
  const queue = chats.flatMap((chat) => chat.pointers.map((id) => ({ id, chat })));
  const fresh = [];
  const pointerOf = new Map(); // message → the chat id its pointer is kept under
  let more = false;
  const failed = new Set();
  const answered = new Set(); // listed chats with at least one member read
  let firstError = null;
  const worker = async () => {
    for (let q = queue.shift(); q; q = queue.shift()) {
      try {
        const r = await agentNewMessages(q.id, name);
        answered.add(q.chat.id);
        for (const m of r.items) {
          const msg = normalizeMessage(m, q.chat, accounts);
          pointerOf.set(msg, q.id);
          fresh.push(msg);
        }
        more = more || r.more;
      } catch (e) {
        if (q.id !== q.chat.id && notOnDevice(e)) continue; // an absent merged member
        // Nothing of this chat is marked read, so it comes on a later poll.
        failed.add(q.chat.id);
        firstError = firstError || e;
        bookmarksLog(`poll of ${q.id} failed (${e.message})`);
      }
    }
  };
  await Promise.all(Array.from({ length: AGENT_POLL_PARALLEL }, worker));
  if (failed.size && chats.every((c) => failed.has(c.id) && !answered.has(c.id))) throw firstError;

  const { delivered, hasMore } = selectDelivery(fresh, page);
  const next = new Map();
  for (const m of delivered) {
    const chatID = pointerOf.get(m);
    if (!next.has(chatID)) next.set(chatID, []);
    next.get(chatID).push(m.id);
  }
  return { delivered, moves: [...next], hasMore: hasMore || more, failed: [...failed] };
}

// The response field: present only when some chat failed.
const failedChats = (ids) => (ids.length ? { failed_chats: ids } : {});

// Attach agent_unread_count (+ agent_unread_capped only when true) to a
// normalized chat. Only when agent_name is given; note-to-self is excluded; a
// failed count omits the field.
async function withAgentUnread(chat, raw, agentName, opts) {
  if (!agentName || chat.is_note_to_self) return chat;
  const r = await agentUnreadFor(raw, agentName, opts);
  if (!r) return chat;
  chat.agent_unread_count = r.count;
  if (r.capped) chat.agent_unread_capped = true;
  return chat;
}

async function callTool(name, args) {
  switch (name) {
    case 'list_accounts': {
      const list = accountList(await beeperFetch('/v1/accounts'));
      // A live read, so a 0 here is the backend's current truth — but that is far
      // more often "Beeper still syncing after a restart/account-add" than a real
      // empty account set. Log it so the operator can tell the difference instead
      // of silently relaying an ambiguous empty list.
      if (list.length === 0) {
        process.stderr.write('[beeperbox-mcp] list_accounts: backend /v1/accounts returned 0 accounts — Beeper may still be syncing (retry shortly)\n');
      }
      return list.map(normalizeAccount);
    }

    case 'get_chat': {
      if (!args.chat_id) throw rpcError(-32602, 'get_chat requires chat_id');
      const [accounts, raw] = await Promise.all([
        getAccountMap(),
        beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}`),
      ]);
      return withAgentUnread(normalizeChat(raw, accounts), raw, args.agent_name);
    }

    case 'read_chat': {
      if (!args.chat_id) throw rpcError(-32602, 'read_chat requires chat_id');
      const limit = Math.min(Math.max(args.limit || 20, 1), 100);
      const chatReq = beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}`);
      // Merged chat with agent_name: each member's newest page, read BEFORE the
      // returned page, so a message arriving in between stays unread.
      const membersReq = args.agent_name && chatReq.then((raw) => Promise.all(
        (mergedMembers(raw) || []).map(async (id) => {
          try {
            return [id, (await fetchMessages(id, 1)).first];
          } catch (e) {
            if (!notOnDevice(e)) throw e;
            return [id]; // no page, so no pointer
          }
        }),
      ));
      const pageReq = () => fetchMessages(args.chat_id, limit);
      const [accounts, chatRaw, { items: list, first }, members] = await Promise.all([
        getAccountMap(),
        chatReq,
        membersReq ? membersReq.then(pageReq) : pageReq(),
        membersReq,
      ]);
      const chat = normalizeChat(chatRaw, accounts);
      // Beeper returns newest first; reverse so oldest comes first within the page
      // (more natural for an LLM building a conversation thread).
      const page = list.slice(0, limit);
      const msgs = page.map((m) => normalizeMessage(m, chat, accounts)).reverse();
      // Read up to the newest message, whatever the limit: bookmark one page
      // back (Beeper's own cursor) plus every id on that newest page, so a
      // same-second arrival is still after the cursor and not yet read.
      // A merged chat does this for each member instead.
      if (args.agent_name) {
        for (const [id, newest] of mergedMembers(chatRaw) ? members : [[args.chat_id, first]]) {
          if (newest?.items.length && newest.oldestCursor) {
            setBookmark(args.agent_name, id, { cursor: String(newest.oldestCursor), ids: newest.items.map((m) => String(m.id)) });
          }
        }
      }
      return applyEchoTags(msgs, Date.now());
    }

    case 'archive_chat': {
      if (!args.chat_id) throw rpcError(-32602, 'archive_chat requires chat_id');
      const archived = args.archived !== false; // default true
      await beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}/archive`, {
        method: 'POST',
        body: { archived },
      });
      return { chat_id: args.chat_id, archived };
    }

    case 'list_inbox': {
      const limit = Math.min(Math.max(args.limit || 20, 1), 100);
      // Fetch at least 25 so a small `limit` can still be filled after the
      // note-to-self filter, then slice client-side.
      const [accounts, raw] = await Promise.all([
        getAccountMap(),
        beeperFetch(`/v1/chats?limit=${Math.max(limit, 25)}`),
      ]);
      const list = unwrapList(raw, 'chats');
      return list
        .map((c) => normalizeChat(c, accounts))
        .filter((c) => !c.is_note_to_self)
        .slice(0, limit);
    }

    case 'search_messages': {
      if (!args.query) throw rpcError(-32602, 'search_messages requires query');
      const limit = Math.min(Math.max(args.limit || 20, 1), 20);
      const [accounts, raw] = await Promise.all([
        getAccountMap(),
        beeperFetch(`/v1/messages/search?query=${encodeURIComponent(args.query)}&limit=${limit}`),
      ]);
      const items = raw?.items || [];
      const chatsMap = raw?.chats || {};
      // Pre-normalize the chat map so each hit can carry network info cheaply.
      const normalizedChats = {};
      for (const [id, c] of Object.entries(chatsMap)) {
        normalizedChats[id] = normalizeChat(c, accounts);
      }
      const msgs = items.slice(0, limit).map((m) => {
        const chat = normalizedChats[m.chatID] || { network: 'unknown', network_label: 'Unknown' };
        return normalizeMessage(m, chat, accounts);
      });
      return applyEchoTags(msgs, Date.now());
    }

    case 'note_to_self': {
      if (!args.text) throw rpcError(-32602, 'note_to_self requires text');
      const chatID = await getNoteToSelfChatID();
      const sent = await beeperFetch(
        `/v1/chats/${encodeURIComponent(chatID)}/messages`,
        { method: 'POST', body: { text: args.text } },
      );
      const pendingID = String(sent?.pendingMessageID || '');
      // Echo-guard: record so poll_messages / read_chat can tag this
      // self-note source:'api' and the agent won't re-process its own note.
      const entry = recordSent({ chat_id: chatID, sent_id: pendingID, text: args.text, client_tag: args.client_tag });
      // Resolve the pending id to the final bridge id so the guard matches the
      // read-back by exact id, not fragile text. Best-effort — null on timeout.
      const finalID = await resolveSentId(chatID, pendingID);
      if (finalID) addResolvedId(entry, finalID);
      return {
        chat_id: chatID,
        message_id: finalID || pendingID,
        pending_message_id: pendingID,
        resolved: !!finalID,
        client_tag: args.client_tag || null,
        status: 'sent',
      };
    }

    case 'send_message': {
      if (!args.chat_id) throw rpcError(-32602, 'send_message requires chat_id');
      if (!args.text) throw rpcError(-32602, 'send_message requires text');
      const body = { text: args.text };
      if (args.reply_to_message_id) body.replyToMessageID = args.reply_to_message_id;
      // keep_unread: remember whether the chat was unread BEFORE the send
      // (a send moves Beeper's read marker). A failed look-up never blocks the send.
      let wasUnread = false;
      let keepWarning = null;
      if (args.keep_unread === true) {
        try {
          const before = await beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}`);
          wasUnread = (before?.unreadCount || 0) > 0 || before?.isMarkedUnread === true;
        } catch (e) {
          keepWarning = `could not read chat state before send: ${e.message}`;
        }
      }
      const sent = await beeperFetch(
        `/v1/chats/${encodeURIComponent(args.chat_id)}/messages`,
        { method: 'POST', body },
      );
      const chatID = sent?.chatID || args.chat_id;
      const pendingID = String(sent?.pendingMessageID || '');
      // Echo-guard: record so a poll_messages loop can skip the bot's own
      // reply (source:'api') instead of treating it as a new inbound message.
      const entry = recordSent({ chat_id: chatID, addressed_chat_id: args.chat_id, sent_id: pendingID, text: args.text, client_tag: args.client_tag });
      // Resolve the pending id to the final bridge id so the guard matches the
      // read-back by exact id, not fragile text. Best-effort — null on timeout.
      const finalID = await resolveSentId(chatID, pendingID);
      if (finalID) addResolvedId(entry, finalID);
      const result = {
        chat_id: chatID,
        message_id: finalID || pendingID,
        pending_message_id: pendingID,
        resolved: !!finalID,
        client_tag: args.client_tag || null,
        status: 'sent',
      };
      if (args.keep_unread === true) {
        let kept = false;
        if (wasUnread) {
          // Best-effort, once: the send already happened, so never throw/retry/resend.
          // The addressed chat, not `chatID`: a merged chat's send returns a child.
          try {
            await beeperFetch(`/v1/chats/${encodeURIComponent(args.chat_id)}/unread`, { method: 'POST', body: {} });
            kept = true;
          } catch (e) {
            keepWarning = `could not re-flag chat unread: ${e.message}`;
          }
        }
        result.kept_unread = kept;
        if (keepWarning) result.keep_unread_warning = keepWarning;
      }
      return result;
    }

    case 'react_to_message': {
      if (!args.chat_id) throw rpcError(-32602, 'react_to_message requires chat_id');
      if (!args.message_id) throw rpcError(-32602, 'react_to_message requires message_id');
      if (!args.emoji) throw rpcError(-32602, 'react_to_message requires emoji');
      await beeperFetch(
        `/v1/chats/${encodeURIComponent(args.chat_id)}/messages/${encodeURIComponent(args.message_id)}/reactions`,
        { method: 'POST', body: { reactionKey: args.emoji } },
      );
      return { chat_id: args.chat_id, message_id: args.message_id, emoji: args.emoji, status: 'reacted' };
    }

    case 'list_unread': {
      const limit = Math.min(Math.max(args.limit || 20, 1), 100);
      // Pull a wider page than the user's limit so the unread filter has
      // headroom — most chats will be already-read so we need to over-fetch.
      const [accounts, raw] = await Promise.all([
        getAccountMap(),
        beeperFetch(`/v1/chats?limit=100`),
      ]);
      const list = unwrapList(raw, 'chats');
      // Agent counts only for the chats in this page (bounded), sequentially.
      const out = [];
      for (const rawChat of list) {
        const c = normalizeChat(rawChat, accounts);
        if (c.is_note_to_self) continue;
        await withAgentUnread(c, rawChat, args.agent_name, { previewShortcut: true });
        if (c.unread_count > 0 || c.marked_unread || c.agent_unread_count > 0) out.push(c);
        if (out.length >= limit) break;
      }
      return out;
    }

    case 'poll_messages':
      return pollMessages(args);

    case 'download_asset': {
      // Two ways to reference the attachment: a src_url directly (cheapest —
      // multis already has it from the normalized message), or chat_id +
      // message_id (+ index), where we fetch the message and read the src_url
      // off attachments[index] — which also lets us return its file metadata.
      let srcURL = args.src_url ? String(args.src_url) : '';
      let meta = {};
      if (!srcURL) {
        if (!args.chat_id || !args.message_id) {
          throw rpcError(-32602, 'download_asset requires src_url, or both chat_id and message_id');
        }
        const raw = await beeperFetch(
          `/v1/chats/${encodeURIComponent(args.chat_id)}/messages/${encodeURIComponent(args.message_id)}`,
        );
        const atts = normalizeAttachments(raw);
        const idx = Math.max(parseInt(args.index, 10) || 0, 0);
        const att = atts[idx];
        if (!att) throw rpcError(-32602, `message has no attachment at index ${idx} (found ${atts.length})`);
        if (!att.src_url) throw rpcError(-32004, `attachment ${idx} has no src_url to download`);
        srcURL = att.src_url;
        meta = { file_name: att.file_name, mime_type: att.mime_type, size: att.size };
      }
      // Confine the src_url to a real attachment (mxc/localmxc, or file:// inside
      // the media cache) BEFORE the fetch — defense-in-depth over Beeper serve's
      // own path guard, covering both ref paths. See assertServableSrcUrl.
      assertServableSrcUrl(srcURL);
      // /v1/assets/serve streams the bytes for an mxc:// / localmxc:// URL.
      // beeperFetch raw-mode returns the buffer + content-type, enforces the
      // byte cap (header pre-check + buffered post-check), and the timeout
      // bounds a hung/slow-drip source.
      const { bytes, content_type } = await beeperFetch(
        `/v1/assets/serve?url=${encodeURIComponent(srcURL)}`,
        { raw: true, maxBytes: MAX_ASSET_BYTES, timeoutMs: ASSET_TIMEOUT_MS },
      );
      return {
        src_url: srcURL,
        ...meta,
        content_type: content_type || meta.mime_type || null,
        bytes: bytes.length,
        encoding: 'base64',
        data_base64: bytes.toString('base64'),
      };
    }
    default:
      throw rpcError(-32601, `unknown tool: ${name}`);
  }
}

// ─── jsonrpc dispatch ─────────────────────────────────────────────

function rpcError(code, message) {
  const e = new Error(message);
  e.rpcCode = code;
  return e;
}

async function handleRequest(req) {
  if (req === null || typeof req !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request must be a JSON object' } };
  }

  // Notifications carry no id; the spec says no response is sent.
  const isNotification = req.id === undefined;

  if (req.jsonrpc !== '2.0') {
    if (isNotification) return null;
    return { jsonrpc: '2.0', id: req.id ?? null, error: { code: -32600, message: 'jsonrpc must be "2.0"' } };
  }

  try {
    let result;
    switch (req.method) {
      case 'initialize':
        result = {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'beeperbox', version: VERSION },
          capabilities: { tools: {} },
        };
        break;

      case 'notifications/initialized':
        // Client tells us it finished initializing. No response.
        return null;

      case 'tools/list':
        result = { tools: TOOLS };
        break;

      case 'tools/call': {
        const params = req.params || {};
        const name = params.name;
        const args = params.arguments || {};
        if (!name) throw rpcError(-32602, 'tools/call requires params.name');
        const data = await callTool(name, args);
        // MCP wraps tool results in a content array of typed parts.
        result = { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        break;
      }

      default:
        throw rpcError(-32601, `unknown method: ${req.method}`);
    }

    if (isNotification) return null;
    return { jsonrpc: '2.0', id: req.id, result };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      error: { code: err.rpcCode || -32603, message: err.message },
    };
  }
}

// ─── startup preflight ────────────────────────────────────────────
// Fire-and-forget boot probe. Calls /v1/accounts once (token-gated, so it
// proves reachability AND that the token is accepted in a single hit) and logs
// one clear verdict. Best-effort and non-fatal: a down API or unset token must
// NOT stop the server from booting (the container's first run has no token /
// no login yet, by design). Always logs to stderr — never the protocol channel
// — so it's safe under both HTTP and stdio transports.
async function preflight() {
  if (process.env.BEEPERBOX_PREFLIGHT === '0') return;
  const say = (m) => process.stderr.write(`[beeperbox-mcp] ${m}\n`);
  if (!BEEPER_TOKEN) {
    say('preflight: BEEPER_TOKEN not set — skipping reachability check (tool calls will fail until it is set)');
    return;
  }
  try {
    const list = accountList(await beeperFetch('/v1/accounts', { timeoutMs: PREFLIGHT_TIMEOUT_MS }));
    say(`preflight OK: ${BEEPER_API} reachable, token accepted, ${list.length} account(s)`);
  } catch (e) {
    say(`preflight FAIL: ${BEEPER_API} unreachable or token rejected — ${e.message}`);
  }
}

// ─── http transport ───────────────────────────────────────────────

function startHttpTransport() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const denied = httpGuard(req);
    if (denied) {
      res.writeHead(denied.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: denied.message } }));
      return;
    }

    let body = '';
    let aborted = false;
    // Decode as one stream: a character split across two chunks stays whole.
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (aborted) return;
      body += chunk;
      if (body.length > MCP_MAX_BODY) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `request body exceeds ${MCP_MAX_BODY} bytes` } }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (aborted) return;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
        return;
      }

      const response = await handleRequest(parsed);
      if (response === null) {
        res.writeHead(204).end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));
      }
    });
  });

  server.listen(PORT, BIND_ADDR, () => {
    console.log(`[beeperbox-mcp] listening on http://${BIND_ADDR}:${PORT}${BIND_ADDR === '0.0.0.0' ? ' (all interfaces — rely on a loopback publish or set MCP_AUTH_TOKEN)' : ' (loopback only)'}`);
    console.log(`[beeperbox-mcp] beeper api: ${BEEPER_API}`);
    console.log(`[beeperbox-mcp] beeper token: ${BEEPER_TOKEN ? 'set' : 'NOT SET (set BEEPER_TOKEN env var)'}`);
    console.log(`[beeperbox-mcp] http auth: ${MCP_AUTH_TOKEN ? 'required (MCP_AUTH_TOKEN set)' : 'OPEN — set MCP_AUTH_TOKEN to require a bearer token'}`);
    console.log(`[beeperbox-mcp] allowed hosts: ${[...MCP_ALLOWED_HOSTS].join(', ')}`);
    preflight();
  });
}

// ─── stdio transport ──────────────────────────────────────────────
// Newline-delimited JSON-RPC over stdin/stdout. Used when the MCP
// client (Claude Code, Cursor, Cline, bareagent) spawns the server
// as a subprocess — typically via `docker exec -i beeperbox node
// /opt/mcp/server.js --stdio`. Stdout is reserved for the protocol;
// all logging goes to stderr.

function startStdioTransport() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
        continue;
      }
      const response = await handleRequest(req);
      if (response !== null) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    }
  });
  // Do NOT process.exit() on stdin end — Node's event loop will exit
  // naturally once all pending async handlers settle. Exiting eagerly
  // drops in-flight tool responses (async fetch() to the Beeper API).
  // Stderr — stdout is the protocol channel and must not carry chatter.
  process.stderr.write('[beeperbox-mcp] stdio transport ready\n');
  process.stderr.write(`[beeperbox-mcp] beeper api: ${BEEPER_API}\n`);
  process.stderr.write(`[beeperbox-mcp] beeper token: ${BEEPER_TOKEN ? 'set' : 'NOT SET'}\n`);
  preflight();
}

// ─── webhook (opt-in "ping" notifications) ───────────────────────
// Off unless BEEPERBOX_WEBHOOK_URL is set. An in-process loop drives
// pollMessages with its OWN persisted cursor and POSTs one Standard Webhooks
// envelope per batch. At-least-once: the cursor advances only on a 2xx, and a
// batch is persisted as `pending` (with its webhook-id) BEFORE the POST, so a
// restart retries the same id. Messages with source:"api" never trigger it.
const WEBHOOK_TIMEOUT_MS = 10000;
// Receivers (e.g. OpenBot) reject bodies over 64 KiB with a 413 forever — a
// retried poison pill. Full mode falls back to the ping shape past this size.
const WEBHOOK_MAX_BODY_BYTES = 65536;
const WEBHOOK_MAX_BACKOFF_MS = 300000;
const WEBHOOK_MIN_INTERVAL_MS = 1000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);

// Pure: validate env → { enabled:false } | { enabled:true, ... }. Throws Error
// with a clear message on any misconfiguration (caller fails fast).
function webhookConfig(env) {
  const rawUrl = env.BEEPERBOX_WEBHOOK_URL;
  if (!rawUrl) return { enabled: false };
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('BEEPERBOX_WEBHOOK_URL is not a valid URL'); }
  if (u.username || u.password) {
    throw new Error('BEEPERBOX_WEBHOOK_URL must not contain credentials (user:pass@) — use BEEPERBOX_WEBHOOK_SECRET for signing');
  }
  const loopback = LOOPBACK_HOSTS.has(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('BEEPERBOX_WEBHOOK_URL must be https:// (http:// is allowed only for a loopback host)');
  }
  let key = null;
  const secret = env.BEEPERBOX_WEBHOOK_SECRET;
  if (secret) {
    // Match Standard Webhooks / OpenBot: canonical base64, >= 16 bytes. Anything
    // else would make the receiver HMAC with the raw string → silent permanent 401.
    const enc = secret.replace(/^whsec_/, '');
    key = Buffer.from(enc, 'base64');
    if (key.length < 16 || key.toString('base64') !== enc) {
      throw new Error('BEEPERBOX_WEBHOOK_SECRET must be whsec_<base64> of at least 16 bytes (e.g. the secret OpenBot/Svix shows)');
    }
  } else if (!loopback) {
    throw new Error('BEEPERBOX_WEBHOOK_SECRET is required for a non-loopback webhook URL');
  }
  const mode = env.BEEPERBOX_WEBHOOK_MODE || 'ping';
  if (mode !== 'ping' && mode !== 'full') throw new Error(`BEEPERBOX_WEBHOOK_MODE must be "ping" or "full" (got "${mode}")`);
  let interval = parseInt(env.BEEPERBOX_WEBHOOK_INTERVAL_MS || '', 10);
  const notes = [];
  if (!Number.isFinite(interval)) interval = 20000;
  else if (interval < WEBHOOK_MIN_INTERVAL_MS) {
    notes.push(`BEEPERBOX_WEBHOOK_INTERVAL_MS=${interval} is below the 1000 floor — using 1000`);
    interval = WEBHOOK_MIN_INTERVAL_MS;
  }
  return { enabled: true, url: u.href, host: `${u.protocol}//${u.host}`, key, mode, interval, notes };
}

function webhookStatePath() {
  if (process.env.BEEPERBOX_WEBHOOK_STATE) return process.env.BEEPERBOX_WEBHOOK_STATE;
  return path.join(path.dirname(ledgerPath()), 'webhook-state.json');
}

// Standard Webhooks signature: v1,base64(HMAC-SHA256(key, "id.ts.body")).
function signWebhook(key, id, ts, body) {
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
}

// Pure: envelope for one batch. Ping mode carries ids/counts only — no text,
// attachments or sender data. Full mode adds the normalized messages.
function buildWebhookPayload(messages, mode, now) {
  const byChat = new Map();
  for (const m of messages) {
    let c = byChat.get(m.chat_id);
    if (!c) { c = { chat_id: m.chat_id, network: m.network, count: 0, latest_at: null, message_ids: [] }; byChat.set(m.chat_id, c); }
    c.count++;
    c.message_ids.push(m.id);
    if (m.timestamp && (!c.latest_at || m.timestamp > c.latest_at)) c.latest_at = m.timestamp;
  }
  const data = { chats: [...byChat.values()] };
  const env = { type: 'messages.new', timestamp: new Date(now).toISOString(), data };
  if (mode === 'full') {
    data.messages = messages;
    if (Buffer.byteLength(JSON.stringify(env)) > WEBHOOK_MAX_BODY_BYTES) {
      delete data.messages;
      data.messages_omitted = true;
    }
  }
  return env;
}

// Why a fetch failed (ECONNREFUSED, …); undefined when there is no cause.
const fetchCause = (e) => e.cause && (e.cause.code || e.cause.message);

// "Can't reach Beeper": a bare fetch network failure (TypeError + cause). Beeper
// HTTP errors and local errors (bad cursor, no token) are rpcErrors, not this.
const isNetworkError = (e) => e.name === 'TypeError' && !!e.cause;

// A failed seed/poll. Network failures log once per outage (st.waiting);
// anything else logs every time, as before.
function webhookFetchFailed(st, deps, what, e) {
  if (!isNetworkError(e)) { deps.log(`${what} failed: ${e.message}`); return; }
  if (st.waiting) return;
  st.waiting = true;
  deps.log(`waiting for Beeper API (${fetchCause(e) || e.message})`);
}
function webhookFetchOk(st, deps) {
  if (!st.waiting) return;
  st.waiting = false;
  deps.log('Beeper API reachable');
}

// One loop step. `st` = { cursor, pending, failures }. deps = { pollMessages,
// post(pending) → HTTP status (throws on network error), save(st), now(), mode,
// interval, host, log }. Returns the delay (ms) before the next tick.
async function webhookTick(st, deps) {
  const { interval } = deps;
  let hasMore = false;
  if (!st.cursor) {
    // Never fall back to an empty cursor: a failed seed just retries.
    try {
      const r = await deps.pollMessages({});
      webhookFetchOk(st, deps);
      st.cursor = r.cursor;
      deps.save(st);
    } catch (e) {
      webhookFetchFailed(st, deps, 'seed', e);
    }
    return interval;
  }
  if (!st.pending) {
    let r;
    try {
      r = await deps.pollMessages({ cursor: st.cursor, limit: 100 });
    } catch (e) {
      webhookFetchFailed(st, deps, 'poll', e);
      return interval;
    }
    webhookFetchOk(st, deps);
    const msgs = r.messages.filter((m) => m.source !== 'api');
    if (msgs.length === 0) {
      if (r.cursor !== st.cursor) { // advance past skipped api messages; no write when idle
        st.cursor = r.cursor;
        deps.save(st);
      }
      return r.has_more ? 0 : interval;
    }
    st.pending = {
      id: 'msg_' + crypto.randomUUID(),
      body: JSON.stringify(buildWebhookPayload(msgs, deps.mode, deps.now())),
      next_cursor: r.cursor,
    };
    deps.save(st);
    hasMore = !!r.has_more;
  }
  try {
    const status = await deps.post(st.pending);
    if (status >= 200 && status < 300) {
      st.cursor = st.pending.next_cursor;
      st.pending = null;
      st.failures = 0;
      st.authRejects = 0;
      st.authWarned = false;
      deps.save(st);
      return hasMore ? 0 : interval;
    }
    deps.log(`POST to ${deps.host} failed: HTTP ${status}`);
    if (status === 401 || status === 403) {
      st.authRejects = (st.authRejects || 0) + 1;
      if (st.authRejects >= 3 && !st.authWarned) {
        st.authWarned = true;
        deps.log(`${deps.host} rejected 3 deliveries in a row (HTTP ${status}) — check BEEPERBOX_WEBHOOK_SECRET and BEEPERBOX_WEBHOOK_URL; still retrying`);
      }
    } else st.authRejects = 0;
  } catch (e) {
    st.authRejects = 0;
    const why = e.name === 'TimeoutError' ? 'timeout' : e.message;
    const cause = fetchCause(e);
    deps.log(`POST to ${deps.host} failed: ${why}${cause ? ` (${cause})` : ''}`);
  }
  st.failures = (st.failures || 0) + 1;
  return Math.min(interval * 2 ** st.failures, WEBHOOK_MAX_BACKOFF_MS);
}

// One POST attempt → HTTP status. Fresh timestamp per attempt; redirects are
// NOT followed (a 3xx is a failure); bounded by a timeout.
async function sendWebhook(cfg, pending, fetchFn = fetch, nowMs = Date.now) {
  const ts = String(Math.floor(nowMs() / 1000));
  const headers = { 'content-type': 'application/json', 'webhook-id': pending.id, 'webhook-timestamp': ts };
  if (cfg.key) headers['webhook-signature'] = signWebhook(cfg.key, pending.id, ts, pending.body);
  const res = await fetchFn(cfg.url, { method: 'POST', headers, body: pending.body, redirect: 'manual', signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
  return res.status;
}

// Missing file → fresh, silently. An unreadable or invalid file is NOT the same
// as "no state yet": it may hold a pending batch, so warn loudly and move it
// aside rather than silently reseed over it.
function moveAside(file, tag) {
  const aside = `${file}.${tag}-${Date.now()}`;
  try { fs.renameSync(file, aside); return `moved to ${aside}`; } catch (e) { return `could not be moved aside (${e.code || e.message}) and may be overwritten`; }
}

function cursorDecodes(c) {
  try { decodeCursor(c); return true; } catch { return false; }
}

function loadWebhookState(file, log) {
  const fresh = () => ({ cursor: null, pending: null, failures: 0 });
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') {
      // Not "no state yet": it may hold a pending batch the next save would
      // overwrite. Move it aside like the corrupt branch (best-effort).
      const moved = moveAside(file, 'unreadable');
      log(`state file ${file} unreadable (${e.code || e.message}); ${moved}; starting fresh — any pending batch in it is not restored`);
    }
    return fresh();
  }
  let reason = null;
  let j;
  try { j = JSON.parse(raw); } catch (e) { reason = `not valid JSON (${e.message})`; }
  if (!reason) {
    const p = j && j.pending;
    if (!j || typeof j !== 'object' || Array.isArray(j)) reason = 'not a JSON object';
    else if (!(j.cursor === null || typeof j.cursor === 'string')) reason = 'cursor is not a string or null';
    else if (j.cursor && !cursorDecodes(j.cursor)) reason = 'cursor is malformed';
    else if (!(p === null || (p && typeof p === 'object' && typeof p.id === 'string' && typeof p.body === 'string' && typeof p.next_cursor === 'string' && cursorDecodes(p.next_cursor)))) reason = 'pending is malformed';
  }
  if (!reason) return { cursor: j.cursor, pending: j.pending, failures: 0 };
  const moved = moveAside(file, 'corrupt');
  log(`state file ${file} is corrupt (${reason}); ${moved}; reseeding — any pending batch in it is lost`);
  return fresh();
}

function saveWebhookState(file, s, log) {
  try {
    writeJsonAtomic(file, { cursor: s.cursor, pending: s.pending });
  } catch (e) { log(`state persist failed (${e.code || e.message})`); }
}

function startWebhookLoop(cfg) {
  const log = (m) => process.stderr.write(`[beeperbox-mcp] webhook: ${m}\n`);
  const file = webhookStatePath();
  const st = loadWebhookState(file, log);
  const save = (s) => saveWebhookState(file, s, log);
  const post = (pending) => sendWebhook(cfg, pending);
  const deps = { pollMessages, post, save, now: () => Date.now(), mode: cfg.mode, interval: cfg.interval, host: cfg.host, log };
  const run = async () => {
    let delay = cfg.interval;
    try { delay = await webhookTick(st, deps); } catch (e) { log(`tick error: ${e.message}`); }
    setTimeout(run, delay);
  };
  setTimeout(run, 0);
}

// ─── pick transport ───────────────────────────────────────────────

// Only boot a transport when run as the entrypoint (`node server.js` /
// `--stdio`). When require()'d — by the unit tests — skip the listeners and
// just expose the pure helpers below.
if (require.main === module) {
  // Validate the webhook config BEFORE booting anything: a bad config must
  // fail fast (non-zero exit), never silently disable the feature.
  let webhookCfg;
  try {
    webhookCfg = webhookConfig(process.env);
  } catch (e) {
    process.stderr.write(`[beeperbox-mcp] webhook config error: ${e.message}\n`);
    process.exit(1);
  }
  const stdio = process.argv.includes('--stdio');
  if (stdio) {
    startStdioTransport();
  } else {
    startHttpTransport();
  }
  if (webhookCfg.enabled && stdio) {
    // A client's stdio process beside the HTTP server would deliver every batch twice.
    process.stderr.write('[beeperbox-mcp] webhook: not started in --stdio mode (runs with the HTTP server only)\n');
  } else if (webhookCfg.enabled) {
    for (const n of webhookCfg.notes) process.stderr.write(`[beeperbox-mcp] webhook: ${n}\n`);
    process.stderr.write(`[beeperbox-mcp] webhook on: ${webhookCfg.host} interval=${webhookCfg.interval}ms mode=${webhookCfg.mode} signing=${webhookCfg.key ? 'on' : 'off'}\n`);
    startWebhookLoop(webhookCfg);
  }
}

// Test surface — only the pure logic the unit suite exercises (the
// seed/poll/dedup bug-class core + the echo-guard matcher). The HTTP/stdio
// handlers and normalizers are covered black-box by the guard/smoke scripts.
module.exports = {
  // Parity surface — lite mode and the container run THIS file, so asserting the
  // version + tool names here is what guarantees the two builds can't drift.
  VERSION,
  callTool,
  normalizeChat,
  TOOL_NAMES: TOOLS.map((t) => t.name),
  BIND_ADDR,
  ledgerPath,
  webhookConfig,
  webhookStatePath,
  signWebhook,
  sendWebhook,
  buildWebhookPayload,
  webhookTick,
  loadWebhookState,
  saveWebhookState,
  decodeCursor,
  pollMessages,
  textHash,
  normalizeAttachments,
  normalizeAccount,
  assertServableSrcUrl,
  matchSentMessage,
  recordSent,
  addResolvedId,
  loadLedger,
  // test hook: drop the cached ledger and bookmarks so a test can re-load them from a fresh path
  _resetStores: () => { ledgerStore.stamp = null; ledgerPersistWarned = false; bookmarkStore.stamp = null; bookmarksPersistWarned = false; },
  bookmarksPath,
  getBookmark,
  setBookmark,
  // account-map cache surface (resilience): the map + its TTL/empty-cache rules.
  getAccountMap,
  _resetAccountCache: () => { accountCache = null; },
  _setNow: (fn) => { nowFn = fn || (() => Date.now()); },
};
