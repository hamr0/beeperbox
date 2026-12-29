// Unit tests for the pure cursor / dedup / echo-guard logic in server.js.
// Run: node --test mcp/server.test.js
//
// These cover exactly the seed/poll/dedup bug-class poll_messages exists to
// retire, plus the source:'api'-vs-'external' echo-guard matcher. They need
// NO live Beeper account — the I/O wiring around these helpers is exercised
// end-to-end by the guard/smoke scripts against the real image instead.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

// Every temp file goes in one folder (os.tmpdir() reads TMPDIR), removed when this process ends.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beeperbox-test-'));
process.env.TMPDIR = TMP;
// A helper removes it, not an 'exit' hook: that does not run on Ctrl-C or a kill. Its
// stdin closes when this process is gone; detached, so Ctrl-C does not reach it.
const cleaner = require('node:child_process').spawn(process.execPath,
  ['-e', `process.stdin.resume().on('end', () => fs.rmSync(${JSON.stringify(TMP)}, { recursive: true, force: true }))`],
  { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
cleaner.unref();
cleaner.stdin.unref();

// beeperFetch refuses to run without a token (read at module load), and the
// account-map tests below drive it through a stubbed global.fetch.
process.env.BEEPER_TOKEN = process.env.BEEPER_TOKEN || 'test-token';

const S = require('./server.js');

// A poll cursor as releases up to v0.12.0 made it.
const oldCursor = (ts, ids = []) => Buffer.from(JSON.stringify({ ts, ids })).toString('base64');

// ── cursor encode/decode ──────────────────────────────────────────
test('absent cursor decodes to null (seed mode)', () => {
  assert.equal(S.decodeCursor(undefined), null);
  assert.equal(S.decodeCursor(''), null);
});

test('malformed cursor is rejected with -32602, not silently treated as seed', () => {
  // A silent fall-through to seed would re-deliver nothing and lose the
  // caller's place — worse than a loud error. Garbage base64 (bad JSON):
  assert.throws(() => S.decodeCursor('not-valid-base64-json!!!'), /malformed cursor/);
  // Valid base64 but wrong shape (missing ids):
  const badShape = Buffer.from(JSON.stringify({ ts: 'x' }), 'utf8').toString('base64');
  assert.throws(() => S.decodeCursor(badShape), /malformed cursor/);
});

test('decodeCursor rejects an oversized ids array (crafted cursor, CPU-amplification guard)', () => {
  // A real cursor only holds the ids sharing one high-water millisecond (a
  // handful); anything large is crafted/corrupt and must not be paid for.
  const big = oldCursor('2026-06-15T10:00:00.000Z', Array.from({ length: 5000 }, (_, i) => 'i' + i));
  assert.throws(() => S.decodeCursor(big), /cursor too large/);
});

test('decodeCursor still accepts a normal-sized ids array', () => {
  const ok = oldCursor('2026-06-15T10:00:00.000Z', ['a', 'b', 'c']);
  assert.equal(S.decodeCursor(ok).known.length, 3);
});

// ── normalizeAttachments (pure passthrough of raw attachments[]) ──
test('normalizeAttachments: maps a raw attachment to the normalized shape', () => {
  const raw = {
    attachments: [{
      type: 'file',
      fileName: 'invoice.pdf',
      mimeType: 'application/pdf',
      srcURL: 'mxc://beeper.com/abc123',
      fileSize: 20480,
      isVoiceNote: false,
    }],
  };
  assert.deepEqual(S.normalizeAttachments(raw), [{
    type: 'file',
    file_name: 'invoice.pdf',
    mime_type: 'application/pdf',
    src_url: 'mxc://beeper.com/abc123',
    size: 20480,
    is_voice_note: false,
  }]);
});

test('normalizeAttachments: a message with no attachments yields [] (always an array)', () => {
  assert.deepEqual(S.normalizeAttachments({ text: 'hi', type: 'TEXT' }), []);
  assert.deepEqual(S.normalizeAttachments({}), []);
  assert.deepEqual(S.normalizeAttachments(null), []);
  // Defensive: a non-array attachments field must not throw or pass through.
  assert.deepEqual(S.normalizeAttachments({ attachments: 'oops' }), []);
});

test('normalizeAttachments: missing optional fields become null / false, not undefined', () => {
  // A media attachment that only carries a src_url — file_name/mime_type/size
  // absent. They must normalize to null (not undefined) so the JSON shape is
  // stable, and is_voice_note to a real boolean.
  const [att] = S.normalizeAttachments({ attachments: [{ srcURL: 'mxc://h/x' }] });
  assert.deepEqual(att, {
    type: null, file_name: null, mime_type: null,
    src_url: 'mxc://h/x', size: null, is_voice_note: false,
  });
});

test('normalizeAttachments: a non-numeric fileSize does not leak through as size', () => {
  // Guards the byte cap / consumers from a stray string sneaking into `size`.
  const [att] = S.normalizeAttachments({ attachments: [{ srcURL: 'mxc://h/x', fileSize: '20480' }] });
  assert.equal(att.size, null);
});

test('normalizeAttachments: preserves order and maps every entry of a multi-attachment message', () => {
  const out = S.normalizeAttachments({ attachments: [
    { srcURL: 'mxc://h/1', fileName: 'a.png', type: 'image' },
    { srcURL: 'mxc://h/2', fileName: 'b.pdf', type: 'file' },
  ] });
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((a) => a.file_name), ['a.png', 'b.pdf']);
  assert.deepEqual(out.map((a) => a.src_url), ['mxc://h/1', 'mxc://h/2']);
});

// ── assertServableSrcUrl (download_asset local-file-read guard) ───
// Real attachment src_urls (verified live) are mxc:// / localmxc:// for remote
// media, and file:///root/.config/BeeperTexts/media/... once Beeper caches the
// file locally. The guard must serve all three yet refuse file:// outside that
// cache (and other schemes) — else an MCP caller reads arbitrary local files.
const MEDIA = 'file:///root/.config/BeeperTexts/media/';

test('assertServableSrcUrl: allows mxc:// and localmxc:// (remote attachment schemes)', () => {
  assert.doesNotThrow(() => S.assertServableSrcUrl('mxc://beeper.com/abc'));
  assert.doesNotThrow(() => S.assertServableSrcUrl('localmxc://beeper.com/cached'));
  assert.doesNotThrow(() => S.assertServableSrcUrl('MXC://BEEPER.COM/ABC')); // scheme is case-insensitive
});

test('assertServableSrcUrl: allows file:// INSIDE the Beeper media cache (the cached-attachment case)', () => {
  assert.doesNotThrow(() => S.assertServableSrcUrl(MEDIA + 'local.beeper.com/x.pdf'));
  assert.doesNotThrow(() => S.assertServableSrcUrl(MEDIA + 'a/b/c/deep.bin'));
});

test('assertServableSrcUrl: refuses file:// OUTSIDE the cache — the arbitrary-local-file-read vector', () => {
  // The load-bearing security assertion: these would read secrets via serve.
  assert.throws(() => S.assertServableSrcUrl('file:///etc/passwd'), /refused/);
  assert.throws(() => S.assertServableSrcUrl('file:///root/.config/beeperbox-sent-ledger.json'), /refused/);
  // A sibling dir that shares the prefix but isn't the cache (trailing-slash guard).
  assert.throws(() => S.assertServableSrcUrl('file:///root/.config/BeeperTexts/mediahack/x'), /refused/);
});

test('assertServableSrcUrl: refuses ../ and percent-encoded traversal out of the cache', () => {
  // new URL() does NOT collapse ../, so the guard decodes + path.normalize()s
  // before the prefix check. These must NOT escape to /etc or the config dir.
  assert.throws(() => S.assertServableSrcUrl(MEDIA + '../../../etc/passwd'), /refused/);
  assert.throws(() => S.assertServableSrcUrl(MEDIA + '..%2f..%2f..%2fetc/passwd'), /refused/);
  assert.throws(() => S.assertServableSrcUrl(MEDIA + '%2e%2e/%2e%2e/beeperbox-sent-ledger.json'), /refused/);
});

test('assertServableSrcUrl: refuses DOUBLE-encoded traversal (%252e) without re-decoding it open', () => {
  // %252e -> one decode -> %2e (a literal dot-encoding). The guard refuses any
  // residual %2e/%2f after a single decode rather than forwarding it — serve
  // single-decodes too, so this never reaches the filesystem either way.
  assert.throws(() => S.assertServableSrcUrl(MEDIA + '%252e%252e/%252e%252e/etc/passwd'), /refused/);
  assert.throws(() => S.assertServableSrcUrl(MEDIA + 'a%252fb'), /refused/);
});

test('assertServableSrcUrl: refuses a file:// URL with a non-empty host (authority is forwarded, not path-checked)', () => {
  // file://attacker/<media-path> has a valid-looking pathname but a host the
  // pathname check would miss; the original url (host and all) is what we
  // forward, so reject any authority. file://localhost/… is fine (host empties).
  assert.throws(() => S.assertServableSrcUrl('file://attacker/root/.config/BeeperTexts/media/x'), /refused/);
  assert.doesNotThrow(() => S.assertServableSrcUrl('file://localhost/root/.config/BeeperTexts/media/x'));
});

test('assertServableSrcUrl: refuses http(s):// (SSRF) and other non-Matrix schemes', () => {
  assert.throws(() => S.assertServableSrcUrl('http://169.254.169.254/latest/meta-data/'), /refused/);
  assert.throws(() => S.assertServableSrcUrl('https://evil.example/x'), /refused/);
  assert.throws(() => S.assertServableSrcUrl('ftp://h/x'), /refused/);
  assert.throws(() => S.assertServableSrcUrl(''), /refused/);
});

// ── echo-guard matcher (pure) ─────────────────────────────────────
const NOW = 1_750_000_000_000;
test('matchSentMessage: exact id match is source:api and echoes client_tag', () => {
  const entries = [{ chat_id: 'c1', sent_id: 'p99', text_hash: S.textHash('hi'), client_tag: 'job-7', ts: NOW }];
  const got = S.matchSentMessage({ id: 'p99', chat_id: 'c1', text: 'anything', is_self: true }, entries, NOW);
  assert.deepEqual(got, { source: 'api', client_tag: 'job-7' });
});

test('matchSentMessage: content fallback tags our own recent same-chat send', () => {
  // id was swapped on bridge-ack, so id no longer matches — content does.
  const entries = [{ chat_id: 'c1', sent_id: 'pendingX', text_hash: S.textHash('on my way'), client_tag: null, ts: NOW }];
  const got = S.matchSentMessage({ id: 'realY', chat_id: 'c1', text: 'on my way', is_self: true }, entries, NOW);
  assert.equal(got.source, 'api');
});

test('matchSentMessage: identical text from someone else (not is_self) stays external', () => {
  // Asymmetric-risk guard: never drop a human message just because its text
  // collides with something we sent.
  const entries = [{ chat_id: 'c1', sent_id: 'p1', text_hash: S.textHash('ok'), client_tag: null, ts: NOW }];
  const got = S.matchSentMessage({ id: 'other', chat_id: 'c1', text: 'ok', is_self: false }, entries, NOW);
  assert.equal(got.source, 'external');
});

test('matchSentMessage: content match outside the time window stays external', () => {
  const stale = NOW - (16 * 60 * 1000); // 16 min ago > 15 min window
  const entries = [{ chat_id: 'c1', sent_id: 'p1', text_hash: S.textHash('ping'), client_tag: null, ts: stale }];
  const got = S.matchSentMessage({ id: 'other', chat_id: 'c1', text: 'ping', is_self: true }, entries, NOW);
  assert.equal(got.source, 'external');
});

test('matchSentMessage: same text but different chat stays external', () => {
  const entries = [{ chat_id: 'c1', sent_id: 'p1', text_hash: S.textHash('hello'), client_tag: null, ts: NOW }];
  const got = S.matchSentMessage({ id: 'x', chat_id: 'c2', text: 'hello', is_self: true }, entries, NOW);
  assert.equal(got.source, 'external');
});

test('matchSentMessage: no match is external with no tag', () => {
  const got = S.matchSentMessage({ id: 'z', chat_id: 'c1', text: 'novel', is_self: false }, [], NOW);
  assert.deepEqual(got, { source: 'external', client_tag: null });
});

// ── Ask A: reliable echo via resolved bridge id ───────────────────
test('matchSentMessage: a read-back is tagged by its RESOLVED final bridge id', () => {
  // After send, pendingMessageID 'p1' was resolved to final id 'b908'; the
  // ledger holds both. The message reappears under the final id → exact match.
  const entries = [{ chat_id: 'c1', sent_ids: ['p1', 'b908'], resolved: true, text_hash: S.textHash('hey'), client_tag: 'job-9', ts: NOW }];
  const got = S.matchSentMessage({ id: 'b908', chat_id: 'c1', text: 'hey', is_self: true }, entries, NOW);
  assert.deepEqual(got, { source: 'api', client_tag: 'job-9' });
});

test('matchSentMessage: once resolved, a human re-typing identical text is NOT mis-tagged (Ask A acceptance)', () => {
  // The load-bearing acceptance criterion. The bot sent "on my way" (resolved
  // to final id b908). The human owner later types the exact same words. Exact
  // id is authoritative for the resolved entry, so its text fallback is OFF —
  // the human message stays external instead of being swallowed as our echo.
  const entries = [{ chat_id: 'c1', sent_ids: ['p1', 'b908'], resolved: true, text_hash: S.textHash('on my way'), client_tag: null, ts: NOW }];
  assert.equal(S.matchSentMessage({ id: 'b908', chat_id: 'c1', text: 'on my way', is_self: true }, entries, NOW).source, 'api');
  assert.equal(S.matchSentMessage({ id: 'human1', chat_id: 'c1', text: 'on my way', is_self: true }, entries, NOW).source, 'external');
});

test('matchSentMessage: two identical-text sends are each matched by their OWN resolved id', () => {
  // Identical text, two separate sends — exact-id keeps them distinct so each
  // read-back echoes its own client_tag (text matching alone could not).
  const entries = [
    { chat_id: 'c1', sent_ids: ['pA', 'bA'], resolved: true, text_hash: S.textHash('ok'), client_tag: 'a', ts: NOW },
    { chat_id: 'c1', sent_ids: ['pB', 'bB'], resolved: true, text_hash: S.textHash('ok'), client_tag: 'b', ts: NOW },
  ];
  assert.deepEqual(S.matchSentMessage({ id: 'bA', chat_id: 'c1', text: 'ok', is_self: true }, entries, NOW), { source: 'api', client_tag: 'a' });
  assert.deepEqual(S.matchSentMessage({ id: 'bB', chat_id: 'c1', text: 'ok', is_self: true }, entries, NOW), { source: 'api', client_tag: 'b' });
});

test('matchSentMessage: a legacy {sent_id} entry (pre-upgrade ledger) still id-matches AND text-falls-back', () => {
  // Back-compat: ledgers written before this change have `sent_id` (no
  // `sent_ids[]`, no `resolved`). Both echo paths must still work for them.
  const entries = [{ chat_id: 'c1', sent_id: 'legacyP', text_hash: S.textHash('hi there'), client_tag: 'old', ts: NOW }];
  // exact id via the legacy single field
  assert.deepEqual(S.matchSentMessage({ id: 'legacyP', chat_id: 'c1', text: 'hi there', is_self: true }, entries, NOW), { source: 'api', client_tag: 'old' });
  // id swapped & never resolved (resolved is undefined → not true) → text fallback still fires
  assert.equal(S.matchSentMessage({ id: 'swapped', chat_id: 'c1', text: 'hi there', is_self: true }, entries, NOW).source, 'api');
});

test('matchSentMessage: an UNRESOLVED entry keeps the text fallback as a safety net', () => {
  // Resolution failed (slow ack) so we only have the pending id and the read-
  // back uses a swapped id we never learned. The text fallback (resolved:false)
  // still catches our own send — preserving today's behavior when resolution
  // is unavailable, which is exactly when the net is needed.
  const entries = [{ chat_id: 'c1', sent_ids: ['pending-only'], resolved: false, text_hash: S.textHash('ping'), client_tag: 'j1', ts: NOW }];
  const got = S.matchSentMessage({ id: 'swapped-unknown', chat_id: 'c1', text: 'ping', is_self: true }, entries, NOW);
  assert.deepEqual(got, { source: 'api', client_tag: 'j1' });
});

test('addResolvedId attaches the final id, retires the text fallback, and persists', () => {
  const file = path.join(os.tmpdir(), `bb-resolve-test-${process.pid}.json`);
  try { fs.unlinkSync(file); } catch { /* not there */ }
  process.env.BEEPERBOX_SENT_LEDGER = file;
  try {
    S._resetStores();
    const entry = S.recordSent({ chat_id: 'c1', sent_id: 'pending1', text: 'hi', client_tag: 't' });
    assert.equal(entry.resolved, false);
    S.addResolvedId(entry, 'final1');

    // Matches by the resolved id AND still by the original pending id (covers a
    // platform/read path that never swapped).
    assert.equal(S.matchSentMessage({ id: 'final1', chat_id: 'c1', text: 'hi', is_self: true }, S.loadLedger(), Date.now()).source, 'api');
    assert.equal(S.matchSentMessage({ id: 'pending1', chat_id: 'c1', text: 'hi', is_self: true }, S.loadLedger(), Date.now()).source, 'api');

    // Reload from disk → the resolution survived a "restart".
    S._resetStores();
    const reloaded = S.loadLedger();
    assert.equal(reloaded[0].resolved, true);
    assert.deepEqual([...reloaded[0].sent_ids].sort(), ['final1', 'pending1']);
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    delete process.env.BEEPERBOX_SENT_LEDGER;
    S._resetStores();
  }
});

test('recordSent caps an oversized client_tag (ledger-bloat guard)', () => {
  const file = path.join(os.tmpdir(), `bb-cap-test-${process.pid}.json`);
  try { fs.unlinkSync(file); } catch { /* not there */ }
  process.env.BEEPERBOX_SENT_LEDGER = file;
  try {
    S._resetStores();
    S.recordSent({ chat_id: 'c1', sent_id: 'p1', text: 'hi', client_tag: 'y'.repeat(5000) });
    const led = S.loadLedger();
    assert.equal(led[0].client_tag.length, 256);
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    delete process.env.BEEPERBOX_SENT_LEDGER;
    S._resetStores();
  }
});

// ── lite/container parity (gap 6) ─────────────────────────────────
// Lite mode and the Docker build run THIS same file, so the only way they can
// diverge is the version string or the tool set. Pin both to a single source.
test('serverInfo version is single-sourced from package.json (no drift)', () => {
  const pkg = require('./package.json');
  assert.equal(S.VERSION, pkg.version);
});

test('the tool registry is exactly the 12 documented verbs', () => {
  const expected = [
    'list_accounts', 'list_inbox', 'list_unread', 'get_chat', 'read_chat',
    'search_messages', 'send_message', 'note_to_self', 'react_to_message',
    'archive_chat', 'poll_messages', 'download_asset',
  ].sort();
  assert.deepEqual([...S.TOOL_NAMES].sort(), expected);
});

// ── lite-mode bind is loopback by default (security) ──────────────
// The MCP server used to bind 0.0.0.0 unconditionally; in lite mode (no Docker
// loopback publish in front) that put the full tool surface on the LAN. The
// default must be loopback so `npx beeperbox` is safe out of the box; the
// container opts back into 0.0.0.0 via MCP_BIND_ADDR in the image ENV.
test('BIND_ADDR defaults to loopback (127.0.0.1), not 0.0.0.0', () => {
  // No MCP_BIND_ADDR is set in the test env, so this asserts the safe default.
  assert.equal(process.env.MCP_BIND_ADDR, undefined);
  assert.equal(S.BIND_ADDR, '127.0.0.1');
});

// ── ledgerPath: per-user default, not /root (gap 2) ───────────────
// The container-only /root default silently failed to persist on any normal
// host. The default must now be a writable per-user XDG path, with the env
// override still winning.
test('ledgerPath: XDG default, homedir fallback, and explicit override', () => {
  const origXdg = process.env.XDG_CONFIG_HOME;
  const origLedger = process.env.BEEPERBOX_SENT_LEDGER;
  try {
    delete process.env.BEEPERBOX_SENT_LEDGER;

    // XDG_CONFIG_HOME honored when set.
    process.env.XDG_CONFIG_HOME = '/tmp/xdg-test';
    assert.equal(S.ledgerPath(), path.join('/tmp/xdg-test', 'beeperbox', 'sent-ledger.json'));

    // Without XDG → ~/.config/beeperbox/sent-ledger.json (per-user, never a bare
    // hardcoded /root on a non-root host).
    delete process.env.XDG_CONFIG_HOME;
    assert.equal(S.ledgerPath(), path.join(os.homedir(), '.config', 'beeperbox', 'sent-ledger.json'));

    // Explicit override always wins.
    process.env.BEEPERBOX_SENT_LEDGER = '/tmp/custom-ledger.json';
    assert.equal(S.ledgerPath(), '/tmp/custom-ledger.json');
  } finally {
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = origXdg;
    if (origLedger === undefined) delete process.env.BEEPERBOX_SENT_LEDGER; else process.env.BEEPERBOX_SENT_LEDGER = origLedger;
  }
});

test('persistLedger creates the parent dir on a fresh host (no pre-existing config dir)', () => {
  const dir = path.join(os.tmpdir(), `bb-mkdir-test-${process.pid}`, 'nested', 'beeperbox');
  const file = path.join(dir, 'sent-ledger.json');
  try { fs.rmSync(path.join(os.tmpdir(), `bb-mkdir-test-${process.pid}`), { recursive: true, force: true }); } catch { /* not there */ }
  process.env.BEEPERBOX_SENT_LEDGER = file;
  try {
    S._resetStores();
    assert.ok(!fs.existsSync(dir), 'precondition: dir does not exist yet');
    S.recordSent({ chat_id: 'c1', sent_id: 'p1', text: 'hi', client_tag: null });
    assert.ok(fs.existsSync(file), 'ledger persisted into a freshly-created dir');
  } finally {
    try { fs.rmSync(path.join(os.tmpdir(), `bb-mkdir-test-${process.pid}`), { recursive: true, force: true }); } catch { /* ignore */ }
    delete process.env.BEEPERBOX_SENT_LEDGER;
    S._resetStores();
  }
});

// ── ledger persistence round-trip (real temp file) ────────────────
test('recordSent persists and loadLedger restores across a "restart"', () => {
  const file = path.join(os.tmpdir(), `bb-ledger-test-${process.pid}.json`);
  try { fs.unlinkSync(file); } catch { /* not there yet */ }
  process.env.BEEPERBOX_SENT_LEDGER = file;
  try {
    S._resetStores();
    S.recordSent({ chat_id: 'c1', sent_id: 'p1', text: 'persist me', client_tag: 'tag-1' });
    assert.ok(fs.existsSync(file), 'ledger file should be written');

    // Simulate a fresh process: forget the in-memory ledger, reload from disk.
    S._resetStores();
    const reloaded = S.loadLedger();
    assert.equal(reloaded.length, 1);
    const got = S.matchSentMessage({ id: 'p1', chat_id: 'c1', text: 'persist me', is_self: true }, reloaded, Date.now());
    assert.deepEqual(got, { source: 'api', client_tag: 'tag-1' });
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
    delete process.env.BEEPERBOX_SENT_LEDGER;
    S._resetStores();
  }
});

// ── account-map cache resilience ──────────────────────────────────
// The multis "added WhatsApp via noVNC → it didn't show, and a plain docker
// restart didn't fix it, it recovered later" wedge. Root cause: getAccountMap
// cached the accountID->network map for the whole process life with no TTL and
// happily froze an EMPTY map captured during the backend's post-restart sync
// window. These prove the bound + never-cache-empty behavior; each is written
// to FAIL against the old unbounded cache.
const REAL_FETCH = global.fetch;

function stubAccounts(seq) {
  let i = 0, calls = 0;
  global.fetch = async () => {
    calls++;
    const body = seq[Math.min(i++, seq.length - 1)];
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return () => calls;
}
function acct(id, network, status = 'connected') {
  return { accountID: id, network, status, user: { fullName: id } };
}

test('getAccountMap: an empty /v1/accounts is NOT cached (sync-window self-heals next call)', async () => {
  S._resetAccountCache();
  S._setNow(() => 1000);
  const calls = stubAccounts([ [], [acct('matrix', 'Beeper')] ]);
  try {
    const first = await S.getAccountMap();          // backend mid-sync returns []
    assert.deepEqual(first, {});                     // serve empty for THIS call
    const second = await S.getAccountMap();          // must re-read, not freeze []
    assert.ok(second.matrix, 'second call picks up the now-synced account');
    assert.equal(calls(), 2, 'empty result forced a re-read instead of freezing');
  } finally { S._setNow(null); global.fetch = REAL_FETCH; }
});

test('getAccountMap: a populated map IS cached within the TTL (one fetch for rapid calls)', async () => {
  S._resetAccountCache();
  S._setNow(() => 5000);
  const calls = stubAccounts([ [acct('matrix', 'Beeper')] ]);
  try {
    await S.getAccountMap();
    await S.getAccountMap();
    assert.equal(calls(), 1, 'second call within TTL served from cache');
  } finally { S._setNow(null); global.fetch = REAL_FETCH; }
});

test('getAccountMap: a runtime-added account becomes visible after the TTL, no process restart', async () => {
  // The headline regression: old code froze the first map forever, so a WhatsApp
  // account added via noVNC stayed network:"unknown" until the process restarted.
  S._resetAccountCache();
  let t = 10000;
  S._setNow(() => t);
  const calls = stubAccounts([
    [acct('matrix', 'Beeper')],
    [acct('matrix', 'Beeper'), acct('local-whatsapp_x', 'WhatsApp')],
  ]);
  try {
    const before = await S.getAccountMap();
    assert.ok(!before['local-whatsapp_x'], 'whatsapp not present yet');
    t += 60001;                                       // advance past the 60s TTL — NO restart
    const after = await S.getAccountMap();
    assert.ok(after['local-whatsapp_x'], 'whatsapp visible after TTL without a restart');
    assert.equal(after['local-whatsapp_x'].network, 'whatsapp');
    assert.equal(calls(), 2);
  } finally { S._setNow(null); global.fetch = REAL_FETCH; }
});

test('normalizeAccount surfaces the backend connection status (observability)', () => {
  const out = S.normalizeAccount(acct('telegram', 'Telegram', 'connecting'));
  assert.equal(out.status, 'connecting', 'status must be relayed so connecting != connected is visible');
  assert.equal(out.network, 'telegram');
  assert.equal(out.account_id, 'telegram');
});

// ── poll_messages seed: existing high-water messages are marked seen ──
// Old code seeded {ts: maxTs, ids: []}, so the first poll redelivered EVERY
// existing message sharing the high-water ts (live: 5 old WhatsApp messages).
function stubBeeper(state) {
  global.fetch = async (url) => {
    const u = String(url);
    let body;
    if (u.includes('/v1/accounts')) body = [acct('matrix', 'Beeper')];
    else if (/\/v1\/chats\/[^/?]+\/messages/.test(u)) {
      const id = decodeURIComponent(u.match(/\/v1\/chats\/([^/?]+)\/messages/)[1]);
      body = { items: state.msgs[id] || [] };
    } else if (/\/v1\/chats\/[^/?]+$/.test(u)) {
      const id = decodeURIComponent(u.match(/\/v1\/chats\/([^/?]+)$/)[1]);
      body = state.chats.find((c) => c.id === id);
    } else if (u.includes('/v1/chats')) body = { items: state.chats };
    else body = {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}
const T0 = '2026-06-15T10:00:00.000Z';
const T1 = '2026-06-15T10:00:05.000Z';
const pm = (id, ts) => ({ id, chatID: 'c1', timestamp: ts, text: id, type: 'TEXT' });

// poll_messages keeps state beside the ledger now: a temp one, and a set clock.
const seededAt = (at, fn) => () => withLedger(async () => {
  S._resetAccountCache();
  S._setNow(() => Date.parse(at));
  try { await fn(); } finally { global.fetch = REAL_FETCH; S._setNow(); S._resetAccountCache(); }
});

for (const mode of ['inbox', 'chat_id']) {
  test(`pollMessages seed (${mode}): no redelivery of existing msgs; a new msg in the same second is delivered`, seededAt(T1, async () => {
    const state = {
      chats: [{ id: 'c1', title: 'one', accountID: 'matrix', lastActivity: T1 }],
      msgs: { c1: [pm('b', T1), pm('a', T1), pm('old', T0)] },
    };
    stubBeeper(state);
    const base = mode === 'chat_id' ? { chat_id: 'c1' } : {};
    const seed = await S.pollMessages({ ...base });
    assert.equal(seed.seeded, true);
    assert.deepEqual(seed.messages, []);
    assert.equal(seed.has_more, false);

    // Same data again: zero messages.
    const p1 = await S.pollMessages({ ...base, cursor: seed.cursor });
    assert.deepEqual(p1.messages, []);

    // A genuinely new message in the SAME second must still arrive (never-miss).
    state.msgs.c1 = [pm('new', T1), pm('b', T1), pm('a', T1), pm('old', T0)];
    const p2 = await S.pollMessages({ ...base, cursor: p1.cursor });
    assert.deepEqual(p2.messages.map((m) => m.id), ['new']);
  }));
}

// ── replies and reactions: Beeper's linkedMessageID and reactions[] ──
const linked = () => ({
  plain: pm('plain', T1),
  reply: { ...pm('reply', T1), linkedMessageID: 'plain' },
  reaction: { ...pm('reaction', T1), type: 'REACTION', text: undefined, linkedMessageID: 'plain' },
});
const reactionList = [
  { id: 'u1x', reactionKey: '👍', participantID: 'u1', emoji: true },
  { id: 'u2x', reactionKey: 'partyparrot', participantID: 'u2', emoji: false, imgURL: 'mxc://h/parrot' },
];
for (const tool of ['read_chat', 'poll_messages']) {
  const output = async () => {
    const { plain, reply, reaction } = linked();
    const state = { chats: [{ id: 'c1', title: 'one', accountID: 'matrix', lastActivity: T1 }], msgs: { c1: [pm('old', T0)] } };
    stubBeeper(state);
    const seed = tool === 'poll_messages' ? await S.pollMessages({}) : null;
    state.msgs.c1 = [reaction, reply, { ...plain, reactions: reactionList }, ...state.msgs.c1];
    const list = seed ? (await S.pollMessages({ cursor: seed.cursor })).messages : await S.callTool('read_chat', { chat_id: 'c1' });
    return Object.fromEntries(list.map((m) => [m.id, m]));
  };
  test(`${tool}: reply_to is Beeper's linkedMessageID on a reply, null without one`, seededAt(T1, async () => {
    const out = await output();
    assert.equal(out.reply.reply_to, 'plain');
    assert.equal(out.plain.reply_to, null);
  }));
  test(`${tool}: a REACTION message points reply_to at the message reacted to`, seededAt(T1, async () => {
    const { reaction } = await output();
    assert.deepEqual([reaction.type, reaction.text, reaction.reply_to], ['REACTION', '[REACTION]', 'plain']);
  }));
  test(`${tool}: reactions are Beeper's array unchanged, [] without one`, seededAt(T1, async () => {
    const out = await output();
    assert.deepEqual(out.plain.reactions, reactionList);
    assert.deepEqual(out.reply.reactions, []);
  }));
}

test('pollMessages seed (fetch failure): a failing chat does not fail the seed, and its history is not replayed', seededAt(T1, async () => {
  const mk = (chat, id, ts) => ({ id, chatID: chat, timestamp: ts, text: id, type: 'TEXT' });
  const state = {
    chats: [{ id: 'A', title: 'a', accountID: 'matrix' }, { id: 'B', title: 'b', accountID: 'matrix' }],
    msgs: { A: [mk('A', 'a-old', T0)], B: [mk('B', 'b-old', T0)] },
  };
  stubBeeper(state);
  const stub = global.fetch;
  let failB = true;
  global.fetch = async (url, ...rest) => {
    if (failB && /\/v1\/chats\/B\/messages/.test(String(url))) {
      return { ok: false, status: 500, text: async () => 'boom' };
    }
    return stub(url, ...rest);
  };
  const seed = await S.pollMessages({});
  assert.equal(seed.seeded, true);
  failB = false;
  state.msgs.B = [mk('B', 'b-new', T1), ...state.msgs.B];
  assert.deepEqual((await S.pollMessages({ cursor: seed.cursor })).messages.map((m) => m.id), ['b-new']);
}));

// ── bearer-token guard: accept/reject matrix over real HTTP ────────
// Pins the accept/reject behaviour of the MCP_AUTH_TOKEN check (exact match on
// `Bearer <token>`, nothing else) so swapping the comparison for a
// constant-time one cannot change who gets in. Real child server, no stubs.
test('bearer guard: only the exact `Bearer <token>` header is accepted (401 for everything else, incl. other lengths and no header)', async () => {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const port = await new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, MCP_PORT: String(port), MCP_AUTH_TOKEN: 'ci-secret', BEEPERBOX_PREFLIGHT: '0', BEEPER_TOKEN: 'test-token' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bearer-guard test server never logged "listening"')), 5000);
      child.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(timer); resolve(); } });
      child.on('exit', (c) => reject(new Error(`bearer-guard test server exited early (${c})`)));
    });
    const status = async (headers) => (await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    })).status;
    const cases = [
      ['correct token', { Authorization: 'Bearer ci-secret' }, 200],
      ['no header', {}, 401],
      ['empty header', { Authorization: '' }, 401],
      ['wrong, same length', { Authorization: 'Bearer ci-secreX' }, 401],
      ['wrong, shorter', { Authorization: 'Bearer ci-' }, 401],
      ['wrong, longer', { Authorization: 'Bearer ci-secret-and-more' }, 401],
      ['bare token, no scheme', { Authorization: 'ci-secret' }, 401],
      ['lowercase scheme', { Authorization: 'bearer ci-secret' }, 401],
      ['scheme only', { Authorization: 'Bearer ' }, 401],
    ];
    for (const [name, headers, want] of cases) {
      assert.equal(await status(headers), want, name);
    }
  } finally { child.kill(); }
});

// Chunked encoding keeps the two writes as two 'data' chunks in the server,
// however TCP delivers them, so the split inside the character is certain.
test('HTTP body: a multi-byte character split across two writes comes back intact', async () => {
  const { spawn } = require('node:child_process');
  const http = require('node:http');
  const net = require('node:net');
  const port = await new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, MCP_PORT: String(port), MCP_AUTH_TOKEN: '', BEEPERBOX_PREFLIGHT: '0', BEEPER_TOKEN: 'test-token' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('split-body test server never logged "listening"')), 5000);
      child.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(timer); resolve(); } });
      child.on('exit', (c) => reject(new Error(`split-body test server exited early (${c})`)));
    });
    const id = 'split-€-end';
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }));
    const cut = body.indexOf(Buffer.from('€')) + 1; // one byte into the 3-byte character
    const reply = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST' }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject);
      req.write(body.subarray(0, cut));
      req.write(body.subarray(cut));
      req.end();
    });
    assert.equal(reply.id, id);
  } finally { child.kill(); }
});

// ── webhook (opt-in ping mode) ────────────────────────────────────
const WH_KEY_B64 = Buffer.from('super-secret-key-bytes').toString('base64');
const whEnv = (o) => ({ BEEPERBOX_WEBHOOK_URL: 'https://hooks.example.com/x?token=abc', BEEPERBOX_WEBHOOK_SECRET: 'whsec_' + WH_KEY_B64, ...o });

// Real child server: startup wiring lives behind require.main, so only a spawn sees it.
test('webhook: a --stdio process does not start the loop (HTTP transport only)', async () => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-stdio-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--stdio'], {
    env: {
      ...process.env, XDG_CONFIG_HOME: dir, BEEPERBOX_SENT_LEDGER: '', BEEPERBOX_WEBHOOK_STATE: '',
      BEEPERBOX_WEBHOOK_URL: 'http://127.0.0.1:9/hook', BEEPERBOX_WEBHOOK_SECRET: '', BEEPERBOX_WEBHOOK_MODE: '',
      BEEPER_API: 'http://127.0.0.1:9', BEEPER_TOKEN: 'test-token', BEEPERBOX_PREFLIGHT: '0',
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  try {
    // With stdin closed the process exits by itself unless the loop (a timer) is
    // running. 'close' comes after stderr is drained, so no startup line is still
    // on its way when we look.
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stdio server did not exit: ${err}`)), 10000);
      child.on('close', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
    assert.doesNotMatch(err, /webhook on:/);
    assert.match(err, /webhook: not started in --stdio mode/);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('webhook config: unset or empty URL is off', () => {
  assert.equal(S.webhookConfig({}).enabled, false);
  assert.equal(S.webhookConfig({ BEEPERBOX_WEBHOOK_URL: '' }).enabled, false);
});

test('webhook config: http to a non-loopback host is rejected', () => {
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_URL: 'http://hooks.example.com/x' })), /https/);
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_URL: 'not a url' })), /valid URL/);
});

test('webhook config: URL with userinfo credentials is rejected without echoing it', () => {
  for (const u of ['https://user:pw@host/hook', 'https://user@host/hook']) {
    let err;
    try { S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_URL: u })); } catch (e) { err = e; }
    assert.ok(err, `expected throw for ${u}`);
    assert.match(err.message, /must not contain credentials/);
    assert.ok(!/pw|user|hook/.test(err.message.replace(/BEEPERBOX_WEBHOOK_(SECRET|URL)|user:pass@/g, '')), err.message);
  }
  assert.equal(S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_URL: 'https://host.example.com/hook' })).enabled, true);
});

test('webhook config: https without a secret is rejected; loopback http without one is allowed', () => {
  assert.throws(() => S.webhookConfig({ BEEPERBOX_WEBHOOK_URL: 'https://hooks.example.com/x' }), /SECRET is required/);
  for (const u of ['http://127.0.0.1:9/x', 'http://localhost:9/x', 'http://[::1]:9/x']) {
    const c = S.webhookConfig({ BEEPERBOX_WEBHOOK_URL: u });
    assert.equal(c.enabled, true);
    assert.equal(c.key, null);
  }
});

test('webhook config: secret is base64-decoded (prefix optional); empty decode is invalid', () => {
  const k = Buffer.from('super-secret-key-bytes');
  assert.ok(S.webhookConfig(whEnv({})).key.equals(k));
  assert.ok(S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: WH_KEY_B64 })).key.equals(k));
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: 'whsec_' })), /SECRET/);
});

test('webhook config: interval default, clamp to 1000, non-numeric -> default; host hides path/query', () => {
  assert.equal(S.webhookConfig(whEnv({})).interval, 20000);
  const c = S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_INTERVAL_MS: '50' }));
  assert.equal(c.interval, 1000);
  assert.equal(c.notes.length, 1);
  assert.equal(S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_INTERVAL_MS: 'abc' })).interval, 20000);
  assert.equal(c.host, 'https://hooks.example.com');
});

test('webhook config: mode defaults to ping; a bad mode is rejected', () => {
  assert.equal(S.webhookConfig(whEnv({})).mode, 'ping');
  assert.equal(S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_MODE: 'full' })).mode, 'full');
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_MODE: 'loud' })), /MODE/);
});

test('webhook state path: override env, else next to the sent-ledger', () => {
  const sv = { s: process.env.BEEPERBOX_WEBHOOK_STATE, l: process.env.BEEPERBOX_SENT_LEDGER };
  try {
    delete process.env.BEEPERBOX_WEBHOOK_STATE;
    process.env.BEEPERBOX_SENT_LEDGER = '/tmp/zz/sent-ledger.json';
    assert.equal(S.webhookStatePath(), '/tmp/zz/webhook-state.json');
    process.env.BEEPERBOX_WEBHOOK_STATE = '/tmp/other/s.json';
    assert.equal(S.webhookStatePath(), '/tmp/other/s.json');
  } finally {
    for (const [k, v] of [['BEEPERBOX_WEBHOOK_STATE', sv.s], ['BEEPERBOX_SENT_LEDGER', sv.l]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// Harness: scripted pollMessages results, recorded posts/saves.
function whHarness({ polls = [], statuses = [], mode = 'ping' } = {}) {
  const h = { posts: [], saves: [], logs: [], polls: [...polls], statuses: [...statuses], clock: 1_700_000_000_000 };
  h.deps = {
    mode, interval: 1000, host: 'https://hooks.example.com',
    pollMessages: async (a) => { h.pollArgs = a; const r = h.polls.shift(); if (r instanceof Error) throw r; return r; },
    post: async (p) => {
      h.posts.push({ ...p });
      const s = h.statuses.shift();
      if (s instanceof Error) throw s;
      return s === undefined ? 200 : s;
    },
    save: (s) => h.saves.push(JSON.parse(JSON.stringify(s))),
    now: () => h.clock,
    log: (m) => h.logs.push(m),
  };
  return h;
}
const wm = (id, chat, ts, extra) => ({ id, chat_id: chat, network: 'whatsapp', text: 'SECRET TEXT', timestamp: ts, source: 'external', attachments: [{ src_url: 'file:///x' }], sender: { id: 's', name: 'Bob', is_self: false }, ...extra });

test('webhook seed: saves the cursor and POSTs nothing', async () => {
  const h = whHarness({ polls: [{ cursor: 'C0', messages: [], seeded: true }] });
  const st = { cursor: null, pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.pollArgs, {});
  assert.equal(h.saves.at(-1).cursor, 'C0');
});

test('webhook seed error: cursor stays unset and the next tick re-seeds (no empty-cursor fallback)', async () => {
  const h = whHarness({ polls: [new Error('boom'), { cursor: 'C0', messages: [] }] });
  const st = { cursor: null, pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, null);
  assert.equal(h.posts.length, 0);
  assert.equal(h.saves.length, 0);
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.deepEqual(h.pollArgs, {});
});

test('webhook ping: new messages -> exactly one POST, ids/counts only, no text', async () => {
  const msgs = [wm('a', 'c1', '2026-01-01T00:00:01Z'), wm('b', 'c1', '2026-01-01T00:00:05Z'), wm('c', 'c2', '2026-01-01T00:00:03Z')];
  const h = whHarness({ polls: [{ cursor: 'C1', messages: msgs, has_more: false }] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.pollArgs, { cursor: 'C0', limit: 100 });
  const body = JSON.parse(h.posts[0].body);
  assert.equal(body.type, 'messages.new');
  assert.equal(body.timestamp, new Date(h.clock).toISOString());
  assert.deepEqual(body.data.chats, [
    { chat_id: 'c1', network: 'whatsapp', count: 2, latest_at: '2026-01-01T00:00:05Z', message_ids: ['a', 'b'] },
    { chat_id: 'c2', network: 'whatsapp', count: 1, latest_at: '2026-01-01T00:00:03Z', message_ids: ['c'] },
  ]);
  assert.equal(body.data.messages, undefined);
  assert.ok(!h.posts[0].body.includes('SECRET TEXT'));
  assert.ok(!h.posts[0].body.includes('"text"'));
  assert.ok(!h.posts[0].body.includes('Bob'));
  assert.match(h.posts[0].id, /^msg_/);
  assert.equal(st.cursor, 'C1');
  assert.equal(st.pending, null);
});

test('webhook full: data.messages carries the normalized messages', async () => {
  const msgs = [wm('a', 'c1', '2026-01-01T00:00:01Z')];
  const h = whHarness({ mode: 'full', polls: [{ cursor: 'C1', messages: msgs }] });
  await S.webhookTick({ cursor: 'C0', pending: null, failures: 0 }, h.deps);
  assert.deepEqual(JSON.parse(h.posts[0].body).data.messages, msgs);
});

test('webhook echo-guard: an api-only batch POSTs nothing but advances the cursor; api msgs are dropped from mixed batches', async () => {
  const h = whHarness({ polls: [
    { cursor: 'C1', messages: [wm('a', 'c1', 't', { source: 'api' })] },
    { cursor: 'C2', messages: [wm('b', 'c1', 't', { source: 'api' }), wm('c', 'c1', 't')] },
  ] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 0);
  assert.equal(st.cursor, 'C1');
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(JSON.parse(h.posts[0].body).data.chats[0].message_ids, ['c']);
});

test('webhook retry: 500 then 200 reuses the same webhook-id, holds the cursor, grows the backoff', async () => {
  const h = whHarness({ polls: [{ cursor: 'C1', messages: [wm('a', 'c1', 't')] }], statuses: [500, 500, 200] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  const d1 = await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.ok(st.pending);
  assert.equal(d1, 2000);
  const d2 = await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.equal(d2, 4000);
  const d3 = await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 3);
  assert.equal(new Set(h.posts.map((p) => p.id)).size, 1);
  assert.equal(new Set(h.posts.map((p) => p.body)).size, 1);
  assert.equal(st.cursor, 'C1');
  assert.equal(st.pending, null);
  assert.equal(st.failures, 0);
  assert.equal(d3, 1000);
  // pending was persisted BEFORE the first POST
  assert.ok(h.saves[0].pending);
});

test('webhook: two separate batches carry different webhook-ids', async () => {
  const h = whHarness({ polls: [
    { cursor: 'C1', messages: [wm('a', 'c1', 't')] },
    { cursor: 'C2', messages: [wm('b', 'c1', 't')] },
  ] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 2);
  assert.notEqual(h.posts[0].id, h.posts[1].id);
});

test('webhook backoff is capped at 300000ms', async () => {
  const h = whHarness({ statuses: [500] });
  const st = { cursor: 'C0', pending: { id: 'msg_x', body: '{}', next_cursor: 'C1' }, failures: 30 };
  assert.equal(await S.webhookTick(st, h.deps), 300000);
});

test('webhook: a 3xx redirect and a network error are failures', async () => {
  const h = whHarness({ statuses: [302, new Error('ECONNREFUSED')] });
  const st = { cursor: 'C0', pending: { id: 'msg_x', body: '{}', next_cursor: 'C1' }, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.ok(st.pending);
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.equal(st.failures, 2);
  assert.ok(h.logs.every((l) => !l.includes('/x')));
});

test('webhook restart: a persisted pending is retried under the same id without polling', async () => {
  const h = whHarness({});
  const st = { cursor: 'C0', pending: { id: 'msg_persisted', body: '{"a":1}', next_cursor: 'C9' }, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts[0].id, 'msg_persisted');
  assert.equal(h.pollArgs, undefined);
  assert.equal(st.cursor, 'C9');
});

test('webhook has_more: next tick is immediate after a successful POST', async () => {
  const h = whHarness({ polls: [{ cursor: 'C1', messages: [wm('a', 'c1', 't')], has_more: true }] });
  assert.equal(await S.webhookTick({ cursor: 'C0', pending: null, failures: 0 }, h.deps), 0);
});

test('webhook signature matches an independent HMAC-SHA256 over id.ts.body', () => {
  const key = Buffer.from('super-secret-key-bytes');
  const id = 'msg_1', ts = '1700000000', body = '{"x":1}';
  const expect = 'v1,' + require('node:crypto').createHmac('sha256', key).update(id + '.' + ts + '.' + body).digest('base64');
  assert.equal(S.signWebhook(key, id, ts, body), expect);
  assert.notEqual(S.signWebhook(key, id, '1700000001', body), expect);
});

test('webhook send: headers, independent signature, manual redirects, fresh timestamp per attempt', async () => {
  const key = Buffer.from('super-secret-key-bytes');
  const cfg = { url: 'https://hooks.example.com/x', key };
  const pending = { id: 'msg_abc', body: '{"type":"messages.new"}' };
  const calls = [];
  const fakeFetch = async (url, init) => { calls.push({ url, init }); return { status: 204 }; };
  assert.equal(await S.sendWebhook(cfg, pending, fakeFetch, () => 1_700_000_000_500), 204);
  await S.sendWebhook(cfg, pending, fakeFetch, () => 1_700_000_007_000);
  const [a, b] = calls.map((c) => c.init);
  assert.equal(a.method, 'POST');
  assert.equal(a.redirect, 'manual');
  assert.ok(a.signal);
  assert.equal(a.body, pending.body);
  assert.equal(a.headers['content-type'], 'application/json');
  assert.equal(a.headers['webhook-id'], 'msg_abc');
  assert.equal(a.headers['webhook-timestamp'], '1700000000');
  assert.equal(b.headers['webhook-timestamp'], '1700000007');
  assert.equal(b.headers['webhook-id'], 'msg_abc');
  const expect = 'v1,' + require('node:crypto').createHmac('sha256', key).update(`msg_abc.1700000000.${pending.body}`).digest('base64');
  assert.equal(a.headers['webhook-signature'], expect);
  assert.notEqual(b.headers['webhook-signature'], a.headers['webhook-signature']);
  // no secret -> no signature header
  await S.sendWebhook({ url: cfg.url, key: null }, pending, fakeFetch);
  assert.equal(calls[2].init.headers['webhook-signature'], undefined);
});

test('webhook idle tick: an empty poll with an unchanged cursor does not write state', async () => {
  const h = whHarness({ polls: [{ cursor: 'C0', messages: [], has_more: false }] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(h.saves.length, 0);
  assert.equal(h.posts.length, 0);
  assert.equal(st.cursor, 'C0');
});

test('webhook POST failure log includes the underlying fetch cause, host only', async () => {
  const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const h = whHarness({ statuses: [err] });
  const st = { cursor: 'C0', pending: { id: 'msg_x', body: '{}', next_cursor: 'C1' }, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /fetch failed/);
  assert.match(h.logs[0], /ECONNREFUSED/);
  assert.ok(h.logs[0].includes('https://hooks.example.com'));
  assert.ok(!h.logs[0].includes('token'));
});

test('webhook full mode: a batch over 64 KiB falls back to the ping shape with messages_omitted', () => {
  const big = Array.from({ length: 100 }, (_, i) => wm('m' + i, 'c1', '2026-01-01T00:00:0' + (i % 10) + 'Z', { text: 'x'.repeat(2000) }));
  const p = S.buildWebhookPayload(big, 'full', 1_700_000_000_000);
  const body = JSON.stringify(p);
  assert.ok(Buffer.byteLength(body) <= 65536);
  assert.equal(p.data.messages, undefined);
  assert.equal(p.data.messages_omitted, true);
  assert.equal(p.data.chats[0].count, 100);
  assert.equal(p.data.chats[0].message_ids.length, 100);
});

test('webhook full mode: a small batch keeps messages and has no messages_omitted', () => {
  const p = S.buildWebhookPayload([wm('a', 'c1', 't')], 'full', 1_700_000_000_000);
  assert.equal(p.data.messages.length, 1);
  assert.equal('messages_omitted' in p.data, false);
});

test('webhook config: secret must be canonical base64 of at least 16 bytes', () => {
  const enc = (n) => Buffer.alloc(n, 7).toString('base64');
  assert.equal(S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: 'whsec_' + enc(16) })).key.length, 16);
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: 'whsec_' + enc(15) })), /at least 16 bytes/);
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: 'whsec_' + enc(16) + ' \n' })), /at least 16 bytes/);
  assert.throws(() => S.webhookConfig(whEnv({ BEEPERBOX_WEBHOOK_SECRET: 'whsec_not base64 !!' })), /at least 16 bytes/);
  // applies to loopback URLs too
  assert.throws(() => S.webhookConfig({ BEEPERBOX_WEBHOOK_URL: 'http://127.0.0.1:9/x', BEEPERBOX_WEBHOOK_SECRET: 'whsec_' + enc(15) }), /at least 16 bytes/);
});

// ── webhook state: corrupt files are moved aside, never silently reseeded ──
function whTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'whstate-')); }
const FRESH = { cursor: null, pending: null, failures: 0 };

test('webhook state: save -> load round-trips cursor and pending; mode 0600', () => {
  const d = whTmp(); const f = path.join(d, 'sub', 'ws.json'); const logs = [];
  const st = { cursor: oldCursor(T0), pending: { id: 'msg_1', body: '{"a":1}', next_cursor: oldCursor(T1, ['x']) }, failures: 3 };
  S.saveWebhookState(f, st, (m) => logs.push(m));
  assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), { cursor: st.cursor, pending: st.pending, failures: 0 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(logs, []);
});

test('webhook state: missing file -> fresh, silently', () => {
  const d = whTmp(); const logs = [];
  assert.deepEqual(S.loadWebhookState(path.join(d, 'nope.json'), (m) => logs.push(m)), FRESH);
  assert.deepEqual(logs, []);
});

for (const [name, content] of [['truncated JSON', '{"cursor":"C1","pend'], ['wrong field names', '{"cursr":"x"}'], ['empty file', ''], ['bad pending', '{"cursor":"C","pending":{"id":1}}'], ['not an object', '[1]']]) {
  test(`webhook state: ${name} -> WARN, moved to .corrupt-*, fresh`, () => {
    const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
    fs.writeFileSync(f, content);
    assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), FRESH);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /corrupt|invalid/i);
    assert.ok(!fs.existsSync(f));
    const moved = fs.readdirSync(d).filter((n) => n.startsWith('ws.json.corrupt-'));
    assert.equal(moved.length, 1);
    assert.equal(fs.readFileSync(path.join(d, moved[0]), 'utf8'), content);
  });
}

// ── seed on an inbox with no activity yet (the post-restart sync window) ──
const lazyOld = (n) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, chatID: 'c1', timestamp: new Date(Date.UTC(2026, 5, 15, 10, 0, i)).toISOString(), text: 't', type: 'TEXT' })).reverse();
const lazyTs = (i) => new Date(Date.UTC(2026, 5, 15, 10, 0, i)).toISOString();

const lazyFlow = (base) => seededAt(lazyTs(200), async () => {
  const state = { chats: [{ id: 'c1', title: 'one', accountID: 'matrix' }], msgs: { c1: [] } };
  stubBeeper(state);
  const seed = await S.pollMessages({ ...base });
  assert.equal(seed.seeded, true);
  assert.deepEqual(seed.messages, []);
  const idle = await S.pollMessages({ ...base, cursor: seed.cursor });
  assert.equal(idle.messages.length, 0);
  assert.equal(idle.cursor, seed.cursor);
  // activity + 100 old messages appear
  state.msgs.c1 = lazyOld(100);
  state.chats = [{ id: 'c1', title: 'one', accountID: 'matrix', lastActivity: lazyTs(99) }];
  const done = await S.pollMessages({ ...base, cursor: idle.cursor });
  assert.equal(done.messages.length, 0);
  // one genuinely new message: delivered once
  state.msgs.c1 = [{ id: 'new1', chatID: 'c1', timestamp: lazyTs(500), text: 'n', type: 'TEXT' }, ...state.msgs.c1];
  const got = await S.pollMessages({ ...base, cursor: done.cursor });
  assert.deepEqual(got.messages.map((m) => m.id), ['new1']);
  const again = await S.pollMessages({ ...base, cursor: got.cursor });
  assert.equal(again.messages.length, 0);
});

test('pollMessages seed (inbox, no activity): history appearing later is not replayed, a new message arrives once', lazyFlow({}));
test('pollMessages seed (chat_id, no activity): history appearing later is not replayed, a new message arrives once', lazyFlow({ chat_id: 'c1' }));

test('pollMessages seed (zero chats): polling the seed cursor stays empty', seededAt(T1, async () => {
  stubBeeper({ chats: [], msgs: {} });
  const seed = await S.pollMessages({});
  assert.equal(seed.seeded, true);
  const r = await S.pollMessages({ cursor: seed.cursor });
  assert.equal(r.messages.length, 0);
  assert.equal(r.cursor, seed.cursor);
}));

test('webhookTick + real pollMessages: empty ticks log/POST nothing; old history appearing POSTs nothing; then 1 new message POSTs exactly it', seededAt(lazyTs(200), async () => {
  const state = { chats: [{ id: 'c1', title: 'one', accountID: 'matrix' }], msgs: { c1: [] } };
  stubBeeper(state);
  const h = whHarness();
  h.deps.pollMessages = S.pollMessages;
  const st = { cursor: null, pending: null, failures: 0 };
  for (let i = 0; i < 3; i++) await S.webhookTick(st, h.deps);
  assert.deepEqual(h.logs, []);
  assert.equal(h.posts.length, 0);
  state.msgs.c1 = lazyOld(100);
  state.chats = [{ id: 'c1', title: 'one', accountID: 'matrix', lastActivity: lazyTs(99) }];
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 0);
  state.msgs.c1 = [{ id: 'new1', chatID: 'c1', timestamp: lazyTs(500), text: 'n', type: 'TEXT' }, ...state.msgs.c1];
  await S.webhookTick(st, h.deps);
  await S.webhookTick(st, h.deps);
  assert.equal(h.posts.length, 1);
  const body = JSON.parse(h.posts[0].body);
  assert.deepEqual(body.data.chats.flatMap((c) => c.message_ids), ['new1']);
  assert.deepEqual(h.logs, []);
}));

test('webhookTick: a seed-fetch failure (beeper api 503) leaves cursor null, saves nothing, POSTs nothing', async () => {
  const h = whHarness({ polls: [new Error('beeper api 503')] });
  const st = { cursor: null, pending: null, failures: 0 };
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, null);
  assert.equal(h.saves.length, 0);
  assert.equal(h.posts.length, 0);
  assert.ok(h.logs.some((l) => /seed failed: beeper api 503/.test(l)));
});

// ── webhook state: an unreadable file is moved aside, never overwritten ──
test('webhook state: unreadable (EACCES) file with a pending batch -> WARN, moved to .unreadable-*, batch preserved', (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip('root ignores chmod; cannot make a file unreadable');
  const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
  const content = JSON.stringify({ cursor: 'C1', pending: { id: 'msg_1', body: '{"x":1}', next_cursor: 'C2' } });
  fs.writeFileSync(f, content); fs.chmodSync(f, 0);
  const st = S.loadWebhookState(f, (m) => logs.push(m));
  assert.deepEqual(st, FRESH);
  S.saveWebhookState(f, { cursor: 'C5', pending: null, failures: 0 }, (m) => logs.push(m));
  const moved = fs.readdirSync(d).filter((n) => n.startsWith('ws.json.unreadable-'));
  assert.equal(moved.length, 1);
  const mp = path.join(d, moved[0]);
  fs.chmodSync(mp, 0o600);
  assert.equal(fs.readFileSync(mp, 'utf8'), content);
  assert.ok(logs.some((l) => /unreadable/.test(l) && /EACCES/.test(l) && /unreadable-/.test(l)), logs.join('|'));
});

// ── v0.10.2 webhook log/robustness fixes ──
test('webhook state: a garbage cursor string -> WARN, moved to .corrupt-*, fresh (would otherwise loop "malformed cursor" forever)', () => {
  const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
  const content = '{"cursor":"garbage!","pending":null}';
  fs.writeFileSync(f, content);
  assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), FRESH);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /corrupt/);
  assert.match(logs[0], /cursor is malformed/);
  const moved = fs.readdirSync(d).filter((n) => n.startsWith('ws.json.corrupt-'));
  assert.equal(moved.length, 1);
  assert.equal(fs.readFileSync(path.join(d, moved[0]), 'utf8'), content);
});

test('webhook state: a garbage pending.next_cursor -> WARN, moved to .corrupt-*, fresh (would otherwise loop "malformed cursor" after the next 2xx)', () => {
  const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
  const content = JSON.stringify({ cursor: oldCursor(T0), pending: { id: 'msg_1', body: '{}', next_cursor: 'garbage!' } });
  fs.writeFileSync(f, content);
  assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), FRESH);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /pending is malformed/);
  const moved = fs.readdirSync(d).filter((n) => n.startsWith('ws.json.corrupt-'));
  assert.equal(moved.length, 1);
  assert.equal(fs.readFileSync(path.join(d, moved[0]), 'utf8'), content);
});

// A cursor as this release makes it.
const newCursor = Buffer.from(JSON.stringify({ auto: '00000000-0000-4000-8000-000000000000', moves: [['c1', ['a']]], ts: '2026-01-01T00:00:00.000Z' })).toString('base64');

test('webhook state: legitimate pending.next_cursor values (new, old and old empty-ts) are accepted', () => {
  for (const next_cursor of [newCursor, oldCursor(''), oldCursor('2026-01-01T00:00:00.000Z', ['a', 'b'])]) {
    const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
    const pending = { id: 'msg_1', body: '{}', next_cursor };
    fs.writeFileSync(f, JSON.stringify({ cursor: null, pending }));
    assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), { cursor: null, pending, failures: 0 });
    assert.deepEqual(logs, []);
  }
});

test('webhook state: an empty-string cursor and new, old and old empty-ts cursors are accepted', () => {
  for (const cursor of ['', newCursor, oldCursor(''), oldCursor('2026-01-01T00:00:00.000Z', ['a'])]) {
    const d = whTmp(); const f = path.join(d, 'ws.json'); const logs = [];
    fs.writeFileSync(f, JSON.stringify({ cursor, pending: null }));
    assert.deepEqual(S.loadWebhookState(f, (m) => logs.push(m)), { cursor, pending: null, failures: 0 });
    assert.deepEqual(logs, []);
    assert.equal(fs.readdirSync(d).length, 1);
  }
});

const AUTHWARN = /BEEPERBOX_WEBHOOK_SECRET/;
const pend = () => ({ id: 'msg_x', body: '{}', next_cursor: 'C1' });

test('webhook auth: 3 consecutive 401s warn exactly once; 4th/5th stay quiet; per-attempt line kept; backoff and pending unchanged', async () => {
  const h = whHarness({ statuses: [401, 401, 401, 401, 401] });
  const st = { cursor: 'C0', pending: pend(), failures: 0 };
  const delays = [];
  for (let i = 0; i < 2; i++) delays.push(await S.webhookTick(st, h.deps));
  assert.equal(h.logs.filter((l) => AUTHWARN.test(l)).length, 0);
  delays.push(await S.webhookTick(st, h.deps));
  const w = h.logs.filter((l) => AUTHWARN.test(l));
  assert.equal(w.length, 1);
  assert.equal(w[0], 'https://hooks.example.com rejected 3 deliveries in a row (HTTP 401) — check BEEPERBOX_WEBHOOK_SECRET and BEEPERBOX_WEBHOOK_URL; still retrying');
  assert.match(w[0], /BEEPERBOX_WEBHOOK_URL/);
  for (let i = 0; i < 2; i++) delays.push(await S.webhookTick(st, h.deps));
  assert.equal(h.logs.filter((l) => AUTHWARN.test(l)).length, 1);
  assert.equal(h.logs.filter((l) => /failed: HTTP 401/.test(l)).length, 5);
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000]);
  assert.deepEqual(st.pending, pend());
  assert.equal(st.cursor, 'C0');
  assert.ok(h.posts.every((p) => p.id === 'msg_x'));
});

test('webhook auth: a 200 resets counter and latch, so three more 401s warn again', async () => {
  const h = whHarness({ statuses: [401, 401, 401, 200] });
  const st = { cursor: 'C0', pending: pend(), failures: 0 };
  for (let i = 0; i < 4; i++) await S.webhookTick(st, h.deps);
  assert.equal(h.logs.filter((l) => AUTHWARN.test(l)).length, 1);
  assert.equal(st.pending, null);
  h.polls.push({ cursor: 'C2', messages: [wm('a', 'c1', 't')] });
  h.statuses.push(403, 403, 403);
  for (let i = 0; i < 4; i++) await S.webhookTick(st, h.deps);
  const w = h.logs.filter((l) => AUTHWARN.test(l));
  assert.equal(w.length, 2);
  assert.match(w[1], /HTTP 403/);
});

test('webhook auth: 500 x3 and a network error do not warn, and break an auth streak', async () => {
  const h = whHarness({ statuses: [500, 500, 500] });
  const st = { cursor: 'C0', pending: pend(), failures: 0 };
  for (let i = 0; i < 3; i++) await S.webhookTick(st, h.deps);
  assert.equal(h.logs.filter((l) => AUTHWARN.test(l)).length, 0);
  const h2 = whHarness({ statuses: [401, 401, new Error('ECONNREFUSED'), 401, 401] });
  const st2 = { cursor: 'C0', pending: pend(), failures: 0 };
  for (let i = 0; i < 5; i++) await S.webhookTick(st2, h2.deps);
  assert.equal(h2.logs.filter((l) => AUTHWARN.test(l)).length, 0);
});

const netErr = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ' + code), { code }) });

test('webhook waiting: 3 seed network failures log once with the cause; success -> one "reachable"; failing again logs again', async () => {
  const h = whHarness({ polls: [netErr('ECONNREFUSED'), netErr('ECONNREFUSED'), netErr('ECONNREFUSED'), { cursor: 'C0', messages: [] }, netErr('ECONNREFUSED')] });
  const st = { cursor: null, pending: null, failures: 0 };
  for (let i = 0; i < 3; i++) assert.equal(await S.webhookTick(st, h.deps), 1000);
  assert.deepEqual(h.logs, ['waiting for Beeper API (ECONNREFUSED)']);
  await S.webhookTick(st, h.deps);
  assert.equal(st.cursor, 'C0');
  assert.deepEqual(h.logs.slice(1), ['Beeper API reachable']);
  st.cursor = null;
  await S.webhookTick(st, h.deps);
  assert.deepEqual(h.logs.slice(2), ['waiting for Beeper API (ECONNREFUSED)']);
});

test('webhook waiting: same for poll failures', async () => {
  const h = whHarness({ polls: [netErr('ECONNREFUSED'), netErr('ECONNREFUSED'), netErr('ECONNREFUSED'), { cursor: 'C0', messages: [] }, netErr('ECONNRESET')] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  for (let i = 0; i < 3; i++) assert.equal(await S.webhookTick(st, h.deps), 1000);
  assert.deepEqual(h.logs, ['waiting for Beeper API (ECONNREFUSED)']);
  await S.webhookTick(st, h.deps);
  assert.deepEqual(h.logs.slice(1), ['Beeper API reachable']);
  await S.webhookTick(st, h.deps);
  assert.deepEqual(h.logs.slice(2), ['waiting for Beeper API (ECONNRESET)']);
});

test('webhook waiting: non-network errors (HTTP status, malformed cursor) keep logging every time, never latch', async () => {
  const bad = () => Object.assign(new Error('poll_messages: malformed cursor'), { rpcCode: -32602 });
  const http = () => Object.assign(new Error('beeper api 503: x'), { rpcCode: -32001 });
  const h = whHarness({ polls: [bad(), bad(), http(), http()] });
  const st = { cursor: 'C0', pending: null, failures: 0 };
  for (let i = 0; i < 2; i++) await S.webhookTick(st, h.deps);
  st.cursor = null;
  for (let i = 0; i < 2; i++) await S.webhookTick(st, h.deps);
  assert.equal(h.logs.filter((l) => /poll failed: poll_messages: malformed cursor/.test(l)).length, 2);
  assert.equal(h.logs.filter((l) => /seed failed: beeper api 503/.test(l)).length, 2);
  assert.ok(h.logs.every((l) => !/waiting for Beeper|reachable/.test(l)));
});

// ── send_message keep_unread (#48) + Chat.marked_unread ───────────
// Records every Beeper call as "METHOD path" so ordering/absence is assertable.
function stubKeepUnread({ chat, getFails = false, unreadFails = false, sendChatID = 'c1' }) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, '');
    const method = init.method || 'GET';
    calls.push({ key: `${method} ${u}`, body: init.body });
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (u.includes('/v1/accounts')) return ok([acct('matrix', 'Beeper')]);
    if (method === 'POST' && u.endsWith('/messages')) return ok({ chatID: sendChatID, pendingMessageID: 'p1' });
    if (method === 'GET' && u.endsWith('/messages/p1')) return ok({ id: 'final1', sortKey: '100' });
    if (method === 'POST' && u.endsWith('/unread')) {
      return unreadFails ? { ok: false, status: 500, text: async () => 'boom' } : ok({});
    }
    if (method === 'GET' && /\/v1\/chats\/c1$/.test(u)) {
      return getFails ? { ok: false, status: 503, text: async () => 'down' } : ok(chat);
    }
    return ok({});
  };
  return calls;
}
const withLedger = async (fn) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bbx-ku-')), 'ledger.json');
  process.env.BEEPERBOX_SENT_LEDGER = file; S._resetStores();
  S._setNow(() => Date.parse(T0)); // agents start at T0, so T0-stamped messages are not history
  try { await fn(); } finally {
    S._setNow();
    global.fetch = REAL_FETCH; delete process.env.BEEPERBOX_SENT_LEDGER; S._resetStores(); S._resetAccountCache();
  }
};
const keys = (calls) => calls.map((c) => c.key.replace('/v1/chats/c1', 'C'));

test('send_message without keep_unread: no pre-GET, no /unread, no extra result fields', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 3 } });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi' });
  assert.deepEqual(keys(calls), ['POST C/messages', 'GET C/messages/p1']);
  assert.ok(!('kept_unread' in r) && !('keep_unread_warning' in r));
  assert.equal(r.message_id, 'final1');
}));

test('send_message keep_unread:true on an unread chat: GET, send, POST /unread {} in order; kept_unread true', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 2 } });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  const k = keys(calls);
  assert.equal(k[0], 'GET C');
  assert.equal(k[1], 'POST C/messages');
  assert.equal(k[k.length - 1], 'POST C/unread');
  assert.equal(calls[calls.length - 1].body, '{}');
  assert.equal(r.kept_unread, true);
  assert.ok(!('keep_unread_warning' in r));
}));

// A merged chat's send returns a child chat id; the caller's chat is the one to flag.
test('send_message keep_unread:true on a merged chat flags the addressed chat, not the returned child', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 2 }, sendChatID: 'child' });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  assert.deepEqual(keys(calls).filter((x) => x.endsWith('/unread')), ['POST C/unread']);
  assert.equal(keys(calls)[0], 'GET C');
  assert.equal(r.kept_unread, true);
}));

// Echo-guard on a merged chat: the read-back may carry the parent or the child id.
const readBack = (chat_id, id = 'final1', text = 'hi') =>
  S.matchSentMessage({ id, chat_id, text, is_self: true }, S.loadLedger(), Date.now());

test('echo-guard merged chat: a send reads back as api under the addressed parent AND the returned child', () => withLedger(async () => {
  stubKeepUnread({ chat: { id: 'c1' }, sendChatID: 'child' });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', client_tag: 't' });
  assert.equal(r.chat_id, 'child');
  S._resetStores(); // read from disk: the addressed id must be persisted
  assert.deepEqual(readBack('c1'), { source: 'api', client_tag: 't' });
  assert.deepEqual(readBack('child'), { source: 'api', client_tag: 't' });
  assert.equal(readBack('third').source, 'external');
}));

test('echo-guard merged chat: the unresolved text fallback matches under parent and child, not a third chat', () => withLedger(async () => {
  S.recordSent({ chat_id: 'child', addressed_chat_id: 'c1', sent_id: 'p1', text: 'hi', client_tag: 't' });
  assert.deepEqual(readBack('c1', 'swapped'), { source: 'api', client_tag: 't' });
  assert.equal(readBack('child', 'swapped').source, 'api');
  assert.equal(readBack('third', 'swapped').source, 'external');
}));

test('echo-guard: an ordinary send stores no addressed_chat_id; a legacy entry matches only its own chat', () => withLedger(async () => {
  stubKeepUnread({ chat: { id: 'c1' } });
  await S.callTool('send_message', { chat_id: 'c1', text: 'hi' });
  assert.ok(!('addressed_chat_id' in S.loadLedger()[0]));
  assert.equal(readBack('c1').source, 'api');
  for (const missing of [undefined, null]) {
    assert.equal(readBack(missing).source, 'external');
    assert.equal(readBack(missing, 'swapped').source, 'external');
  }
}));

test('send_message keep_unread:true on a manually-flagged chat (unreadCount 0, isMarkedUnread) re-flags', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 0, isMarkedUnread: true } });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  assert.equal(r.kept_unread, true);
  assert.ok(keys(calls).includes('POST C/unread'));
}));

test('send_message keep_unread:true on a read chat: no /unread call, kept_unread false, no warning', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 0, isMarkedUnread: false } });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  assert.ok(!keys(calls).includes('POST C/unread'));
  assert.equal(r.kept_unread, false);
  assert.ok(!('keep_unread_warning' in r));
}));

test('send_message keep_unread: /unread failure never throws or resends; one send call; warning set', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: { id: 'c1', unreadCount: 1 }, unreadFails: true });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  assert.equal(keys(calls).filter((x) => x === 'POST C/messages').length, 1);
  assert.equal(keys(calls).filter((x) => x === 'POST C/unread').length, 1);
  assert.equal(r.message_id, 'final1');
  assert.equal(r.status, 'sent');
  assert.equal(r.kept_unread, false);
  assert.match(r.keep_unread_warning, /500/);
}));

test('send_message keep_unread: pre-send GET failure still sends; kept_unread false + warning; no /unread', () => withLedger(async () => {
  const calls = stubKeepUnread({ chat: {}, getFails: true });
  const r = await S.callTool('send_message', { chat_id: 'c1', text: 'hi', keep_unread: true });
  assert.equal(keys(calls).filter((x) => x === 'POST C/messages').length, 1);
  assert.ok(!keys(calls).includes('POST C/unread'));
  assert.equal(r.status, 'sent');
  assert.equal(r.kept_unread, false);
  assert.match(r.keep_unread_warning, /503/);
}));

test('normalizeChat: marked_unread maps raw.isMarkedUnread, false when missing', () => {
  assert.equal(S.normalizeChat({ id: 'a', isMarkedUnread: true }, {}).marked_unread, true);
  assert.equal(S.normalizeChat({ id: 'a', isMarkedUnread: false }, {}).marked_unread, false);
  assert.equal(S.normalizeChat({ id: 'a' }, {}).marked_unread, false);
});

test('list_unread includes a chat with unreadCount 0 but isMarkedUnread, excludes plain read chats', async () => {
  S._resetAccountCache();
  const state = { chats: [
    { id: 'flag', title: 'f', accountID: 'matrix', unreadCount: 0, isMarkedUnread: true },
    { id: 'read', title: 'r', accountID: 'matrix', unreadCount: 0 },
    { id: 'cnt', title: 'c', accountID: 'matrix', unreadCount: 2 },
  ], msgs: {} };
  stubBeeper(state);
  try {
    const out = await S.callTool('list_unread', {});
    assert.deepEqual(out.map((c) => c.id).sort(), ['cnt', 'flag']);
  } finally { global.fetch = REAL_FETCH; S._resetAccountCache(); }
});

// ── agent unread count (PRD §11.1): opt-in, after the bookmark ───
// Models Beeper's per-chat cursor: history is oldest-first per chat, a cursor is
// an item's key, `after` is strictly greater-than, pages are 20, newest first
// within a page, and an empty page has no newestCursor. Records "METHOD path".
function stubAgent({ chats = [], history = {} }) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    calls.push(`${method} ${u.pathname}${u.search}`);
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/accounts') return ok([acct('matrix', 'Beeper')]);
    if (method === 'POST' && u.pathname.endsWith('/messages')) return ok({ chatID: 'c1', pendingMessageID: 'p1' });
    if (u.pathname.endsWith('/messages/p1')) return ok({ id: 'final1' });
    let m = u.pathname.match(/^\/v1\/chats\/([^/]+)\/messages$/);
    if (m) {
      const all = history[decodeURIComponent(m[1])] || [];
      const cur = u.searchParams.get('cursor');
      const after = u.searchParams.get('direction') === 'after';
      const pool = cur === null ? all : all.filter((x) => (after ? x.key > Number(cur) : x.key < Number(cur)));
      const page = after ? pool.slice(0, 20) : pool.slice(-20);
      return ok({
        items: [...page].reverse(),
        hasMore: pool.length > page.length,
        newestCursor: page.length ? String(page.at(-1).key) : null,
        oldestCursor: page.length ? String(page[0].key) : null,
      });
    }
    m = u.pathname.match(/^\/v1\/chats\/([^/]+)$/);
    if (m) return ok(chats.find((c) => c.id === decodeURIComponent(m[1])));
    if (u.pathname === '/v1/chats') return ok({ items: chats });
    return ok({});
  };
  return calls;
}
const item = (key, o = {}) => ({ id: `m${key}`, key, chatID: 'c1', isSender: false, text: 't', type: 'TEXT', timestamp: T0, ...o });
const items = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => item(from + i));
const chatRaw = (o = {}) => ({ id: 'c1', title: 'one', accountID: 'matrix', unreadCount: 0, ...o });
const count = async (args) => (await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a', ...args })).agent_unread_count;
const unread = (args) => S.callTool('list_unread', { agent_name: 'a', ...args });
const msgCalls = (calls) => calls.filter((k) => k.includes('/messages'));
const afterCalls = (calls) => calls.filter((k) => k.includes('direction=after'));

// Opt-in: no agent_name means Beeper's own unread state and nothing else.
for (const [what, name] of [['absent', {}], ['an empty string', { agent_name: '' }]]) {
  test(`opt-in: agent_name ${what} -> no agent fields, no /messages request, no bookmark`, () => withLedger(async () => {
    const chats = [chatRaw({ unreadCount: 2, lastReadMessageSortKey: '1' }), chatRaw({ id: 'c2', lastReadMessageSortKey: '1' })];
    const calls = stubAgent({ chats, history: { c1: items(1, 3), c2: items(1, 3) } });
    S.setBookmark('default', 'c2', { cursor: '1', ids: ['m1'] });
    const file = fs.readFileSync(bmFile(), 'utf8');
    const out = await S.callTool('list_unread', name);
    const one = await S.callTool('get_chat', { chat_id: 'c1', ...name });
    assert.deepEqual(out.map((c) => c.id), ['c1']);
    assert.ok(!('agent_unread_count' in out[0]) && !('agent_unread_count' in one));
    assert.equal(msgCalls(calls).length, 0);
    assert.equal(fs.readFileSync(bmFile(), 'utf8'), file);
  }));

  test(`opt-in: read_chat with agent_name ${what} writes no bookmark`, () => withLedger(async () => {
    stubAgent({ chats: [chatRaw()], history: { c1: items(1, 3) } });
    assert.equal((await S.callTool('read_chat', { chat_id: 'c1', ...name })).length, 3);
    assert.ok(!fs.existsSync(bmFile()));
  }));
}

test('no bookmark: the count is Beeper\'s unreadCount, never capped, with no request and nothing stored', () => withLedger(async () => {
  for (const [unreadCount, lastReadMessageSortKey] of [[4, '1'], [500, '1'], [4, undefined], [0, '1']]) {
    const chat = chatRaw({ unreadCount, lastReadMessageSortKey });
    const calls = stubAgent({ chats: [chat], history: { c1: items(1, 9) } });
    const one = await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' });
    assert.equal(one.agent_unread_count, unreadCount);
    assert.ok(!('agent_unread_capped' in one));
    assert.equal((await unread()).length, unreadCount ? 1 : 0);
    assert.equal(msgCalls(calls).length, 0);
    assert.equal(S.getBookmark('a', 'c1'), undefined);
  }
}));

test('no bookmark: the count follows Beeper\'s unreadCount when the human reads', () => withLedger(async () => {
  const chat = chatRaw({ unreadCount: 2, lastReadMessageSortKey: '1' });
  stubAgent({ chats: [chat], history: { c1: items(1, 3) } });
  assert.equal(await count(), 2);
  Object.assign(chat, { unreadCount: 0, lastReadMessageSortKey: '3' });
  assert.equal(await count(), 0);
}));

test('a bookmark at Beeper\'s read marker with unreadCount 0 is still fetched and counted', () => withLedger(async () => {
  const calls = stubAgent({ chats: [chatRaw({ lastReadMessageSortKey: '3' })], history: { c1: items(1, 4) } });
  S.setBookmark('a', 'c1', { cursor: '3', ids: ['m3'] });
  assert.equal(await count(), 1);
  assert.equal(afterCalls(calls).length, 1);
}));

test('agent unread: counts after the cursor, not the ids already read, our own sends or reactions', () => withLedger(async () => {
  const history = { c1: [item(1), item(2), item(3), item(4, { isSender: true }), item(5, { isHidden: true, text: undefined }), item(6)] };
  stubAgent({ chats: [chatRaw({ unreadCount: 9 })], history });
  S.setBookmark('a', 'c1', { cursor: '1', ids: ['m1', 'm2'] });
  const c = await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' });
  assert.equal(c.agent_unread_count, 2); // m3, m6
  assert.ok(!('agent_unread_capped' in c));
}));

test('agent unread: a message sharing the newest read key, arriving later, is still counted', () => withLedger(async () => {
  const history = { c1: [item(1), item(2)] };
  stubAgent({ chats: [chatRaw()], history });
  S.setBookmark('a', 'c1', { cursor: '1', ids: ['m1', 'm2'] });
  assert.equal(await count(), 0);
  history.c1.push(item(2, { id: 'tie' }));
  assert.equal(await count(), 1);
}));

test('agent unread: two agent_names are independent', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw()], history: { c1: items(1, 5) } });
  S.setBookmark('a', 'c1', { cursor: '4', ids: ['m4', 'm5'] });
  S.setBookmark('b', 'c1', { cursor: '1', ids: ['m1', 'm2'] });
  assert.equal(await count({ agent_name: 'a' }), 0);
  assert.equal(await count({ agent_name: 'b' }), 3);
  const out = await S.callTool('list_unread', { agent_name: 'b' });
  assert.equal(out[0].agent_unread_count, 3);
}));

test('agent unread: an empty after-page counts 0 and keeps the bookmark', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw({ unreadCount: 2 })], history: { c1: [item(1)] } });
  S.setBookmark('a', 'c1', { cursor: '1', ids: ['m1'] });
  assert.equal(await count(), 0);
  assert.deepEqual(S.getBookmark('a', 'c1'), { cursor: '1', ids: ['m1'] });
}));

for (const [n, want, capped, requests] of [[45, 45, false, 3], [100, 100, false, 5], [150, 100, true, 5]]) {
  test(`agent unread: ${n} messages after the cursor -> ${want}, capped ${capped}, ${requests} requests`, () => withLedger(async () => {
    const calls = stubAgent({ chats: [chatRaw()], history: { c1: items(0, n) } });
    S.setBookmark('a', 'c1', { cursor: '0', ids: ['m0'] });
    const c = await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' });
    assert.equal(c.agent_unread_count, want);
    assert.equal(c.agent_unread_capped, capped ? true : undefined);
    assert.equal(afterCalls(calls).length, requests);
  }));
}

test('list_unread: a chat whose preview id is already read counts 0 with no /messages request', () => withLedger(async () => {
  const calls = stubAgent({ chats: [chatRaw({ unreadCount: 1, preview: { id: 'm2' } })], history: { c1: items(1, 2) } });
  S.setBookmark('a', 'c1', { cursor: '1', ids: ['m1', 'm2'] });
  const out = await unread();
  assert.equal(out[0].agent_unread_count, 0);
  assert.ok(!calls.some((k) => k.includes('/messages')));
  await count(); // get_chat has no cheap path
  assert.equal(afterCalls(calls).length, 1);
}));

test('agent unread: a read_chat bookmark keeps its request count (get_chat fetches, preview shortcut skips)', () => withLedger(async () => {
  const chat = chatRaw({ lastReadMessageSortKey: '30', preview: { id: 'm30' } });
  const calls = stubAgent({ chats: [chat], history: { c1: items(1, 30) } });
  await S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a' });
  calls.length = 0;
  assert.equal(await count(), 0);
  assert.equal(msgCalls(calls).length, 1);
  calls.length = 0;
  await unread();
  assert.equal(msgCalls(calls).length, 0);
}));

test('agent unread: note-to-self gets no agent fields', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw({ participants: { total: 1, items: [{ isSelf: true }] } })], history: { c1: items(1, 3) } });
  assert.ok(!('agent_unread_count' in await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })));
}));

test('agent unread: a failed messages fetch omits the field and never throws', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw()], history: {} });
  S.setBookmark('a', 'c1', { cursor: '1', ids: [] });
  const f = global.fetch;
  global.fetch = async (url, init) => /\/messages\?/.test(String(url)) ? { ok: false, status: 500, text: async () => 'x' } : f(url, init);
  assert.ok(!('agent_unread_count' in await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })));
}));

test('list_unread includes a Beeper-read chat that is agent-unread, with the count; excludes read+caught-up', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw(), chatRaw({ id: 'c2' })], history: { c1: items(1, 3), c2: items(1, 3) } });
  S.setBookmark('a', 'c1', { cursor: '1', ids: ['m1'] });
  S.setBookmark('a', 'c2', { cursor: '1', ids: ['m1', 'm2', 'm3'] });
  const out = await unread();
  assert.deepEqual(out.map((c) => c.id), ['c1']);
  assert.equal(out[0].agent_unread_count, 2);
  assert.equal(out[0].unread_count, 0);
}));

test('list envelope unwrap: items / chats key / bare array all list the chat; unknown shape lists nothing', () => withLedger(async () => {
  const c = chatRaw({ unreadCount: 1 });
  for (const [shape, want] of [[{ items: [c] }, 1], [{ chats: [c] }, 1], [[c], 1], [{ other: [c] }, 0]]) {
    global.fetch = async (url) => {
      const u = String(url);
      const body = u.includes('/v1/accounts') ? [acct('matrix', 'Beeper')] : shape;
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    assert.equal((await S.callTool('list_inbox', {})).length, want);
  }
}));

test('list envelope unwrap: {messages:[...]} (no items) reaches read_chat and the agent-unread count', () => withLedger(async () => {
  const c = chatRaw();
  global.fetch = async (url) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, '');
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (u.includes('/v1/accounts')) return ok([acct('matrix', 'Beeper')]);
    if (/\/messages(\?|$)/.test(u)) return ok({ messages: [item(12), item(11)] });
    if (/\/v1\/chats\/c1$/.test(u)) return ok(c);
    return ok({ items: [c] });
  };
  S.setBookmark('a', 'c1', { cursor: '10', ids: [] });
  assert.equal((await unread())[0].agent_unread_count, 2);
  assert.equal((await S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a' })).length, 2);
}));

test('list_inbox does not carry agent_unread_count', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw()], history: {} });
  const out = await S.callTool('list_inbox', {});
  assert.ok(!('agent_unread_count' in out[0]));
}));

test('sent-ledger persist is atomic: a crash mid-write leaves the previous ledger loadable', () => withLedger(async () => {
  S.recordSent({ chat_id: 'c1', sent_id: 'p1', text: 'first' });
  S._resetStores();
  assert.equal(S.loadLedger().length, 1);
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (p, data, opts) => {
    realWrite(p, String(data).slice(0, Math.floor(String(data).length / 2)), opts);
    throw Object.assign(new Error('simulated crash'), { code: 'ECRASH' });
  };
  try { S.recordSent({ chat_id: 'c1', sent_id: 'p2', text: 'second' }); }
  finally { fs.writeFileSync = realWrite; }
  S._resetStores();
  const entries = S.loadLedger();
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].sent_ids, ['p1']);
}));

// ── /messages has no limit param: pages of ~20, followed by cursor ──
// Newest-first history of `newer` messages after the cursor, then 40 older ones.
function stubPaged(newer) {
  const at = (s) => new Date(Date.parse(T0) + s * 1000).toISOString();
  const all = [];
  for (let n = newer; n > -40; n--) all.push(pm(`m${n}`, at(n)));
  const calls = [];
  stubBeeper({ chats: [{ id: 'c1', title: 'one', accountID: 'matrix', lastActivity: at(newer) }], msgs: {} });
  const stub = global.fetch;
  global.fetch = async (url, ...rest) => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith('/messages')) return stub(url, ...rest);
    calls.push(u.search);
    const from = Number(u.searchParams.get('cursor') || 0);
    const body = { items: all.slice(from, from + 20), hasMore: from + 20 < all.length, oldestCursor: String(from + 20) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls };
}
const pollPaged = async (fn) => {
  S._resetAccountCache();
  try { await fn(); } finally { global.fetch = REAL_FETCH; S._resetAccountCache(); }
};

test('read_chat paging: limit is honoured across pages, oldest-first; a small limit costs one request', () => pollPaged(() => withLedger(async () => {
  const { calls } = stubPaged(5); // 45 messages: m5..m-39, pages of 20
  const out = await S.callTool('read_chat', { chat_id: 'c1', limit: 40 });
  assert.deepEqual(out.map((m) => m.id), Array.from({ length: 40 }, (_, i) => `m${i - 34}`));
  calls.length = 0;
  assert.equal((await S.callTool('read_chat', { chat_id: 'c1', limit: 5 })).length, 5);
  assert.equal(calls.length, 1);
})));

test('search_messages: a limit above Beeper\'s maximum of 20 is capped, not forwarded', () => pollPaged(async () => {
  const urls = [];
  stubBeeper({ chats: [], msgs: {} });
  const stub = global.fetch;
  global.fetch = async (url, ...rest) => { urls.push(String(url)); return stub(url, ...rest); };
  await S.callTool('search_messages', { query: 'x', limit: 50 });
  const search = urls.find((u) => u.includes('/v1/messages/search'));
  assert.equal(new URL(search).searchParams.get('limit'), '20');
}));

test('atomic write: the tmp file is per-process, so two processes never share one', () => withLedger(async () => {
  const origWrite = fs.writeFileSync;
  const paths = [];
  fs.writeFileSync = (...a) => { paths.push(String(a[0])); return origWrite(...a); };
  try { S.setBookmark('default', 'c1', { cursor: 'k', ids: [] }); } finally { fs.writeFileSync = origWrite; }
  assert.deepEqual([...new Set(paths)], [`${S.bookmarksPath()}.${process.pid}.tmp`]);
}));

// ── agent bookmarks (PRD §11.1 module 1): the store ───────────────
const bmFile = () => S.bookmarksPath();
const bmDir = () => fs.readdirSync(path.dirname(bmFile()));
const writeBm = (body) => fs.writeFileSync(bmFile(), body);

test('bookmark store: lives beside the sent-ledger, survives a restart, one entry per (agent, chat)', () => withLedger(async () => {
  assert.equal(bmFile(), path.join(path.dirname(S.ledgerPath()), 'agent-bookmarks.json'));
  S.setBookmark('a', 'c1', { cursor: 'k1', ids: ['m1'] });
  S.setBookmark('b', 'c1', { cursor: 'k2', ids: ['m2'] });
  S._resetStores();
  assert.deepEqual(S.getBookmark('a', 'c1'), { cursor: 'k1', ids: ['m1'] });
  assert.deepEqual(S.getBookmark('b', 'c1'), { cursor: 'k2', ids: ['m2'] });
  assert.equal(S.getBookmark('a', 'c2'), undefined);
  assert.equal(S.getBookmark('nobody', 'c1'), undefined);
}));

test('bookmark store: agent_name is length-bounded like client_tag', () => withLedger(async () => {
  S.setBookmark('default', 'c1', { cursor: 'k', ids: [] });
  S.setBookmark('x'.repeat(1000), 'c1', { cursor: 'long', ids: [] });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(bmFile(), 'utf8'))).map((k) => k.length).sort((a, b) => a - b), [7, 256]);
}));

test('bookmark store: an agent_name or chat_id of __proto__ is an ordinary key', () => withLedger(async () => {
  S.setBookmark('__proto__', '__proto__', { cursor: 'p', ids: [] });
  assert.equal(({}).__proto__.cursor, undefined);
  assert.equal(S.getBookmark('other', 'c1'), undefined);
  assert.equal(S.getBookmark('constructor', 'c1'), undefined);
  S._resetStores();
  assert.equal(S.getBookmark('__proto__', '__proto__').cursor, 'p');
}));

for (const [what, body] of [['bad JSON', '{not json'], ['a bookmark without ids', '{"a":{"c1":{"cursor":"k"}}}'], ['a non-object agent', '{"a":5}']]) {
  test(`bookmark store: a corrupt file (${what}) is moved aside and starts empty`, () => withLedger(async () => {
    writeBm(body);
    assert.equal(S.getBookmark('a', 'c1'), undefined);
    assert.ok(bmDir().some((f) => f.startsWith('agent-bookmarks.json.corrupt-')));
    assert.ok(!fs.existsSync(bmFile()));
  }));
}

test('bookmark store: the v0.11.0 agent-positions.json is moved aside, not converted', () => withLedger(async () => {
  const old = path.join(path.dirname(bmFile()), 'agent-positions.json');
  fs.writeFileSync(old, '{"c1":"10"}');
  assert.equal(S.getBookmark('default', 'c1'), undefined);
  assert.ok(!fs.existsSync(old));
  assert.equal(bmDir().filter((f) => f.startsWith('agent-positions.json.replaced-')).length, 1);
}));

test('bookmark store: list_unread, get_chat, read_chat and poll_messages take an optional agent_name', async () => {
  const { stdout } = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'server.js'), '--stdio'], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    env: { ...process.env, BEEPERBOX_PREFLIGHT: '0', BEEPERBOX_WEBHOOK_URL: '' },
    encoding: 'utf8',
    timeout: 10000,
  });
  const { tools } = JSON.parse(stdout).result;
  assert.deepEqual(tools.map((t) => t.name), S.TOOL_NAMES);
  for (const t of tools) {
    const has = !!t.inputSchema.properties.agent_name;
    assert.equal(has, ['list_unread', 'get_chat', 'read_chat', 'poll_messages'].includes(t.name), t.name);
    if (has) assert.ok(!(t.inputSchema.required || []).includes('agent_name'));
  }
});

test('mcp: a JSON null request is answered with -32600 and the server keeps serving', () => {
  const { status, stdout } = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'server.js'), '--stdio'], {
    input: 'null\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    env: { ...process.env, BEEPERBOX_PREFLIGHT: '0', BEEPERBOX_WEBHOOK_URL: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(status, 0);
  const [bad, next] = stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(bad.id, null);
  assert.equal(bad.error.code, -32600);
  assert.equal(next.id, 2);
});

// ── agent bookmarks (PRD §11.1 module 3): read_chat sets, send does not ──
const read = (args) => S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a', ...args });

test('read_chat bookmark: newest page\'s oldestCursor + every id on it, whatever the limit; count then 0, a new message 1', () => withLedger(async () => {
  const history = { c1: items(1, 45) };
  stubAgent({ chats: [chatRaw({ unreadCount: 30 })], history });
  assert.equal((await read({ limit: 5 })).length, 5);
  const b = S.getBookmark('a', 'c1');
  assert.equal(b.cursor, '26');
  assert.deepEqual([...b.ids].sort(), items(26, 45).map((m) => m.id).sort());
  assert.equal(await count(), 0);
  history.c1.push(item(46));
  assert.equal(await count(), 1);
}));

test('read_chat bookmark: a limit spanning pages still bookmarks the newest page', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw()], history: { c1: items(1, 45) } });
  assert.equal((await read({ limit: 40 })).length, 40);
  assert.equal(S.getBookmark('a', 'c1').cursor, '26');
  assert.equal(S.getBookmark('a', 'c1').ids.length, 20);
  assert.equal(await count(), 0);
}));

test('read_chat bookmark: a same-second message arriving after the read is counted', () => withLedger(async () => {
  const history = { c1: items(1, 3) };
  stubAgent({ chats: [chatRaw()], history });
  await read();
  history.c1.push(item(3, { id: 'tie' }));
  assert.equal(await count(), 1);
}));

test('read_chat bookmark: written for that agent_name only; a new message then counts 1 for it', () => withLedger(async () => {
  const history = { c1: items(1, 3) };
  stubAgent({ chats: [chatRaw({ unreadCount: 7, lastReadMessageSortKey: '0' })], history });
  await read({ agent_name: 'a' });
  assert.equal(await count({ agent_name: 'a' }), 0);
  assert.equal(await count({ agent_name: 'b' }), 7);
  history.c1.push(item(4));
  assert.equal(await count({ agent_name: 'a' }), 1);
  assert.equal(S.getBookmark('b', 'c1'), undefined);
}));

test('read_chat bookmark: an empty first page leaves the bookmark', () => withLedger(async () => {
  stubAgent({ chats: [chatRaw()], history: {} });
  S.setBookmark('a', 'c1', { cursor: '7', ids: ['m7'] });
  assert.deepEqual(await read(), []);
  assert.deepEqual(S.getBookmark('a', 'c1'), { cursor: '7', ids: ['m7'] });
}));

test('send_message leaves the bookmark and the agent count unchanged; no extra chat GET', () => withLedger(async () => {
  const history = { c1: items(1, 3) };
  const calls = stubAgent({ chats: [chatRaw({ unreadCount: 3 })], history });
  await read();
  history.c1.push(item(4), item(5, { isSender: true })); // one inbound, then ours
  const before = S.getBookmark('a', 'c1');
  calls.length = 0;
  await S.callTool('send_message', { chat_id: 'c1', text: 'hi' });
  assert.ok(!calls.includes('GET /v1/chats/c1'));
  assert.deepEqual(S.getBookmark('a', 'c1'), before);
  assert.equal(await count(), 1);
}));

// ── poll_messages with agent_name (PRD §11.2): the agent's own pointer ───
// A Beeper with a real log per chat: `key` is Beeper's order (arrival), the
// timestamp is independent of it; cursors are per chat and pages never split a key.
// `merges` (merged id → member ids) behaves like Beeper's merged chats: the list
// shows the merged chat instead of its members, and its pages carry ONE blob
// ({oldest, newest}: member → key) as both oldestCursor and newestCursor.
function logBeeper({ pageSize = 20 } = {}) {
  const chats = new Map();
  const calls = [];
  const failing = new Set();
  const merges = new Map();
  const gone = new Set(); // ids Beeper answers 404 for: not on this device
  const extra = new Map(); // chat id → more raw chat fields
  let key = 0;
  let n = 0;
  const ensure = (id) => { if (!chats.has(id)) chats.set(id, []); return chats.get(id); };
  const add = (chat, ts, o = {}) => {
    if (!o.tie) key++;
    const m = { id: `${chat}-${++n}`, chatID: chat, key, timestamp: new Date(ts).toISOString(), text: 't', type: 'TEXT', isSender: false, ...o };
    ensure(chat).push(m);
    return m.id;
  };
  const unreadOf = (id) => extra.get(id)?.unreadCount || 0;
  const chatRaw = (id) => {
    const of = merges.get(id);
    const last = (of || [id]).flatMap((x) => chats.get(x) || []).map((m) => m.timestamp).sort().at(-1);
    return {
      id, title: id, accountID: 'matrix', unreadCount: 0, ...(last && { lastActivity: last }), ...extra.get(id),
      ...(of && { unreadCount: of.reduce((n, x) => n + unreadOf(x), 0), merge: { chatIDs: of } }),
    };
  };
  const mergedPage = (of, cur, direction) => {
    const blob = cur === null ? null : JSON.parse(Buffer.from(cur, 'base64').toString());
    const after = !!blob && direction === 'after';
    const next = { oldest: { ...blob?.oldest }, newest: { ...blob?.newest } };
    let more = false;
    const items = of.flatMap((id) => {
      const from = (after ? blob.newest : blob?.oldest)?.[id];
      const pool = (chats.get(id) || []).filter((x) => from === undefined || (after ? x.key > Number(from) : x.key < Number(from)));
      const page = after ? pool.slice(0, pageSize) : pool.slice(-pageSize);
      more = more || pool.length > page.length;
      if (page.length) {
        if (!after || next.oldest[id] === undefined) next.oldest[id] = String(page[0].key);
        if (after || next.newest[id] === undefined) next.newest[id] = String(page.at(-1).key);
      }
      return page;
    }).sort((x, y) => y.timestamp.localeCompare(x.timestamp));
    const both = Buffer.from(JSON.stringify(next)).toString('base64');
    return { items, hasMore: more, newestCursor: both, oldestCursor: both };
  };
  global.fetch = async (url) => {
    const u = new URL(String(url));
    calls.push(`${u.pathname}${u.search}`);
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const boom = { ok: false, status: 500, text: async () => 'boom' };
    const asked = u.pathname.match(/^\/v1\/chats\/([^/]+)/);
    if (asked && gone.has(decodeURIComponent(asked[1]))) {
      return { ok: false, status: 404, text: async () => '{"message":"Chat not found","code":"NOT_FOUND"}' };
    }
    if (u.pathname === '/v1/accounts') return ok([acct('matrix', 'Beeper')]);
    if (u.pathname === '/v1/chats') {
      const members = new Set([...merges.values()].flat());
      return ok({ items: [...chats.keys()].filter((id) => !members.has(id)).concat([...merges.keys()]).slice(0, 100).map(chatRaw) });
    }
    let m = u.pathname.match(/^\/v1\/chats\/([^/]+)$/);
    if (m) return failing.has(decodeURIComponent(m[1])) ? boom : ok(chatRaw(decodeURIComponent(m[1])));
    m = u.pathname.match(/^\/v1\/chats\/([^/]+)\/messages$/);
    if (!m) return ok({});
    const id = decodeURIComponent(m[1]);
    if (failing.has(id)) return boom;
    const all = chats.get(id) || [];
    const cur = u.searchParams.get('cursor');
    if (merges.has(id)) return ok(mergedPage(merges.get(id), cur, u.searchParams.get('direction')));
    const after = u.searchParams.get('direction') === 'after';
    if (cur !== null) assert.ok(cur.startsWith(`${id}@`), `cursor ${cur} used on ${id}`);
    const at = cur === null ? null : Number(cur.slice(id.length + 1));
    const pool = at === null ? all : all.filter((x) => (after ? x.key > at : x.key < at));
    let from = 0;
    let to = pool.length;
    if (after) {
      to = Math.min(pageSize, pool.length);
      while (to < pool.length && pool[to].key === pool[to - 1].key) to++;
    } else {
      from = Math.max(0, pool.length - pageSize);
      while (from > 0 && pool[from - 1].key === pool[from].key) from--;
    }
    const page = pool.slice(from, to);
    return ok({
      items: [...page].reverse(),
      hasMore: after ? to < pool.length : from > 0,
      newestCursor: page.length ? `${id}@${page.at(-1).key}` : null,
      oldestCursor: page.length ? `${id}@${page[0].key}` : null,
    });
  };
  return { add, ensure, chats, calls, failing, merges, extra, gone };
}

const SINCE = Date.parse('2026-06-01T00:00:00.000Z');
const agentTest = (name, fn) => test(name, () => withLedger(async () => {
  S._resetAccountCache();
  S._setNow(() => SINCE);
  try { await fn(); } finally { S._setNow(); S._resetAccountCache(); }
}));
const later = (s) => SINCE + 1000 * s;
const history = (b, chat, count = 3) => { for (let i = count; i > 0; i--) b.add(chat, SINCE - 86400000 - i * 1000); };
const poll = (cursor, o = {}) => S.pollMessages({ agent_name: 'a', ...(cursor ? { cursor } : {}), ...o });
const idsOf = (r) => r.messages.map((m) => m.id);
// Poll and confirm until a batch is empty; returns everything delivered.
async function drain(cursor, o = {}) {
  const got = [];
  for (let i = 0; i < 200; i++) {
    const r = await poll(cursor, o);
    cursor = r.cursor;
    got.push(...idsOf(r));
    if (!r.messages.length && !r.has_more) return { got, cursor };
  }
  throw new Error('drain did not finish');
}
const sorted = (a) => [...a].sort();

agentTest('agent poll: first call seeds (no backlog, a pointer per chat, one page each); idle poll returns nothing', async () => {
  const b = logBeeper();
  history(b, 'c1', 50);
  history(b, 'c2');
  const seed = await poll();
  assert.deepEqual([seed.messages, seed.has_more, seed.seeded], [[], false, true]);
  assert.equal(b.calls.filter((c) => c.includes('/messages')).length, 2);
  assert.ok(S.getBookmark('a', 'c1') && S.getBookmark('a', 'c2'));
  const idle = await poll(seed.cursor);
  assert.deepEqual([idle.messages, idle.has_more, idle.seeded], [[], false, undefined]);
});

agentTest('agent poll: a message stamped earlier than others among 30 new is delivered with all of them', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  const want = [];
  for (let i = 0; i < 30; i++) want.push(b.add('c1', later(100 + i)));
  want.push(b.add('c1', later(1)));
  assert.deepEqual(sorted((await drain(cursor)).got), sorted(want));
});

agentTest('agent poll: a reply stamped earlier than an already delivered message is delivered', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seed = await poll();
  b.add('c1', later(50), { isSender: true });
  const first = await poll(seed.cursor);
  assert.equal(first.messages.length, 1);
  const reply = b.add('c1', later(20));
  assert.deepEqual(idsOf(await poll(first.cursor)), [reply]);
});

agentTest('agent poll: history loaded late is neither delivered nor counted, also after read_chat', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  for (let i = 0; i < 250; i++) b.add('c1', SINCE - 3600000 + i);
  const live = b.add('c1', later(5));
  assert.equal((await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 1);
  assert.deepEqual(idsOf(await poll(cursor)), [live]);
  b.calls.length = 0;
  await poll(cursor);
  assert.equal(b.calls.filter((c) => c.includes('/messages')).length, 1, 'history is not fetched again');
  await S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a' });
  for (let i = 0; i < 30; i++) b.add('c1', SINCE - 7200000 + i);
  assert.equal((await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 0);
  assert.deepEqual((await drain()).got, []);
});

agentTest('agent poll: an unconfirmed batch comes again, after a restart too; a confirmed one does not', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seed = await poll();
  const want = [b.add('c1', later(1)), b.add('c1', later(2))];
  const lost = await poll(seed.cursor);
  S._resetStores(); // restart: reload from disk
  const again = await poll(seed.cursor);
  assert.deepEqual([idsOf(lost), idsOf(again)], [want, want]);
  S._resetStores();
  assert.deepEqual(idsOf(await poll(again.cursor)), []);
  S._resetStores();
  assert.deepEqual(idsOf(await poll()), [], 'without any cursor');
  assert.deepEqual(idsOf(await poll(seed.cursor)), [], 'an old cursor does not rewind');
});

agentTest('agent poll: has_more drain of 250 messages across 3 chats delivers each exactly once', async () => {
  const b = logBeeper();
  for (const c of ['c1', 'c2', 'c3']) history(b, c);
  const { cursor } = await poll();
  const want = [];
  for (let i = 0; i < 250; i++) want.push(b.add(`c${1 + (i % 7 === 0 ? 1 : i % 11 === 0 ? 2 : 0)}`, later(1 + ((i * 37) % 250))));
  const first = await poll(cursor, { limit: 100 });
  assert.equal(first.has_more, true);
  assert.equal(first.messages.length, 100);
  assert.equal(first.gaps, undefined);
  const { got } = await drain(cursor, { limit: 100 });
  assert.equal(got.length, 250);
  assert.deepEqual(sorted(got), sorted(want));
  assert.ok(S.getBookmark('a', 'c1').ids.length <= 40, `ids bounded, got ${S.getBookmark('a', 'c1').ids.length}`);
});

agentTest('agent poll: same-second arrivals after a delivery are delivered', async () => {
  const b = logBeeper();
  history(b, 'c1');
  let { cursor } = await poll();
  const want = [b.add('c1', later(1)), b.add('c1', later(1), { tie: true })];
  const first = await poll(cursor);
  want.push(b.add('c1', later(1), { tie: true }));
  const rest = await drain(first.cursor); // ends on idle, confirmed polls
  want.push(b.add('c1', later(1), { tie: true }));
  const last = await drain(rest.cursor);
  assert.deepEqual(sorted([...idsOf(first), ...rest.got, ...last.got]), sorted(want));
});

agentTest('agent poll: read_chat between delivery and confirmation does not rewind the pointer', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seed = await poll();
  b.add('c1', later(1));
  const first = await poll(seed.cursor);
  for (let i = 0; i < 40; i++) b.add('c1', later(2 + i));
  await S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a' });
  const after = S.getBookmark('a', 'c1');
  const r = await poll(first.cursor);
  assert.deepEqual(idsOf(r), []);
  assert.equal(S.getBookmark('a', 'c1').cursor, after.cursor);
});

agentTest('agent poll: a read_chat landing while the poll is fetching is not overwritten by the poll', async () => {
  const b = logBeeper({ pageSize: 5 });
  history(b, 'c1');
  const { cursor } = await poll();
  for (let i = 0; i < 12; i++) b.add('c1', SINCE - 1000); // late history: the poll steps over it
  const inner = global.fetch;
  let once = false;
  let read;
  global.fetch = async (url) => {
    const res = await inner(url);
    if (!once && String(url).includes('direction=after')) {
      once = true;
      b.add('c1', later(1));
      await S.callTool('read_chat', { chat_id: 'c1', agent_name: 'a' });
      read = S.getBookmark('a', 'c1');
    }
    return res;
  };
  await poll(cursor);
  assert.ok(read, 'read_chat ran during the poll');
  assert.equal(S.getBookmark('a', 'c1'), read);
});

agentTest('agent poll: two agents are independent; a cursor of one is refused for the other', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const a = await poll();
  const other = await S.pollMessages({ agent_name: 'b' });
  const m = b.add('c1', later(1));
  const got = await poll(a.cursor);
  assert.deepEqual(idsOf(got), [m]);
  await poll(got.cursor);
  assert.deepEqual(idsOf(await S.pollMessages({ agent_name: 'b', cursor: other.cursor })), [m]);
  await assert.rejects(S.pollMessages({ agent_name: 'b', cursor: a.cursor }), /another agent_name/);
});

agentTest('agent poll: an old timestamp cursor, a crafted or an oversized one is refused', async () => {
  logBeeper();
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  await assert.rejects(poll(oldCursor(T0)), /omit/);
  await assert.rejects(poll('garbage'), /malformed/);
  await assert.rejects(poll(enc({ agent: 'a', moves: [['c1', 1]] })), /malformed/);
  await assert.rejects(poll(enc({ agent: 'a', moves: Array(101).fill(['c1', []]) })), /malformed/);
  await assert.rejects(poll(enc({ agent: 'a', moves: [['c1', Array(5000).fill('i')]] })), /malformed/);
});

agentTest('agent poll: a new chat delivers everything stamped since the agent started, however many', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  const want = [b.add('n1', later(1))];
  history(b, 'n2', 30);
  for (let i = 0; i < 130; i++) want.push(b.add('n2', later(2 + i)));
  assert.deepEqual(sorted((await drain(cursor)).got), sorted(want));
});

agentTest('agent poll: a busy new chat gets a cursor at first look, so later polls do not read it all again', async () => {
  for (const older of [0, 30]) { // a brand-new chat, and one with history
    S._resetStores();
    fs.rmSync(S.bookmarksPath(), { force: true });
    const b = logBeeper();
    history(b, 'c1');
    let { cursor } = await poll();
    history(b, 'n1', older);
    const want = [];
    const got = [];
    for (let i = 0; i < 100; i++) { // never quiet: one new message before every poll
      want.push(b.add('n1', later(i + 1)));
      b.calls.length = 0;
      const r = await poll(cursor);
      cursor = r.cursor;
      got.push(...idsOf(r));
    }
    assert.deepEqual(got, want);
    const requests = b.calls.filter((c) => c.startsWith('/v1/chats/n1/messages')).length;
    assert.ok(requests <= 2, `older ${older}: ${requests} requests on poll 100`);
    assert.ok(S.getBookmark('a', 'n1').ids.length <= 40, `older ${older}: ${S.getBookmark('a', 'n1').ids.length} ids`);
    // History loaded on top of a new message no longer hides it.
    const m = b.add('n1', later(200));
    for (let i = 0; i < 40; i++) b.add('n1', SINCE - 3600000 + i);
    assert.deepEqual((await drain(cursor)).got, [m]);
  }
});

agentTest('agent count in a new chat stops at 100 and says so', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  for (let i = 0; i < 300; i++) b.add('n1', later(i + 1));
  await poll((await poll(cursor, { limit: 1 })).cursor, { limit: 1 });
  const c = await S.callTool('get_chat', { chat_id: 'n1', agent_name: 'a' });
  assert.equal(c.agent_unread_capped, true);
  assert.ok(c.agent_unread_count < 130, `got ${c.agent_unread_count}`);
});

agentTest('agent poll: a cursor whose saved read state is gone is refused, not silently restarted', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  b.add('c1', later(1)); // arrives while the server is down
  fs.rmSync(S.bookmarksPath());
  S._resetStores();
  S._setNow(() => later(10));
  await assert.rejects(poll(cursor), /no saved read state/);
  await assert.rejects(poll(cursor), /no saved read state/, 'the refusal itself does not start a new state');
  assert.equal((await poll()).seeded, true);
});

agentTest('agent poll: chat_id restricts the poll to that chat', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const { cursor } = await poll();
  b.add('c1', later(1));
  const m = b.add('c2', later(2));
  assert.deepEqual(idsOf(await poll(cursor, { chat_id: 'c2' })), [m]);
});

agentTest('agent poll: one failing chat does not fail the poll and loses nothing', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const { cursor } = await poll();
  const m1 = b.add('c1', later(1));
  const m2 = b.add('c2', later(2));
  b.failing.add('c2');
  const r = await poll(cursor);
  assert.deepEqual(idsOf(r), [m1]);
  b.failing.delete('c2');
  assert.deepEqual(idsOf(await poll(r.cursor)), [m2]);
});

agentTest('agent poll: own messages and hidden reactions are delivered, as without agent_name; the count skips both', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  const want = [b.add('c1', later(1), { isSender: true }), b.add('c1', later(2), { isHidden: true, type: 'REACTION' })];
  assert.equal((await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 0);
  assert.deepEqual(idsOf(await poll(cursor)), want);
});

agentTest('since is set on the agent\'s first use of any kind and never moves', async () => {
  const b = logBeeper();
  history(b, 'c1');
  await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' });
  S._setNow(() => later(1000));
  const m = b.add('c1', later(10));
  const seed = await poll();
  assert.deepEqual(idsOf(seed), [m], 'arrived after the first use, so not history');
  assert.equal(JSON.parse(fs.readFileSync(S.bookmarksPath(), 'utf8')).a.since, new Date(SINCE).toISOString());
});

agentTest('without agent_name poll_messages leaves a named agent\'s pointers alone', async () => {
  const b = logBeeper();
  history(b, 'c1');
  await poll();
  const { cursor } = await bare();
  b.add('c1', later(1));
  const before = JSON.stringify(states().a);
  await drainBare(cursor);
  assert.equal(JSON.stringify(states().a), before);
  assert.equal((await S.callTool('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 1);
});

agentTest('poll without agent_name: a message without a timestamp is never delivered', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await bare();
  b.add('c1', later(1), { timestamp: undefined });
  const m = b.add('c1', later(2));
  assert.deepEqual((await drainBare(cursor)).got, [m]);
});

// ── merged chats (PRD §11.3): one pointer per member ─────────────
const countOf = async (id) => (await S.callTool('get_chat', { chat_id: id, agent_name: 'a' })).agent_unread_count;
const readAs = (id, o = {}) => S.callTool('read_chat', { chat_id: id, agent_name: 'a', ...o });
// Members A and B with history; `merged` shows them as chat M.
function mergedBeeper(merged = true) {
  const b = logBeeper();
  history(b, 'A', 30);
  history(b, 'B', 30);
  if (merged) b.merges.set('M', ['A', 'B']);
  return b;
}
const onMembersOnly = () => {
  assert.equal(S.getBookmark('a', 'M'), undefined);
  assert.ok(S.getBookmark('a', 'A') && S.getBookmark('a', 'B'));
};
// The agent is already in use, so the first poll of the merged chat can deliver.
const used = () => S.setBookmark('a', 'other', { cursor: '', ids: [] });

agentTest('merged chat: an unconfirmed first batch comes again', async () => {
  const b = mergedBeeper();
  used();
  const want = [b.add('A', later(1)), b.add('B', later(2))];
  const first = await poll();
  const again = await poll();
  assert.deepEqual([idsOf(first), idsOf(again)], [want, want]);
  assert.deepEqual(first.messages.map((m) => m.chat_id), ['A', 'B']);
  assert.deepEqual(idsOf(await poll(again.cursor)), []);
  onMembersOnly();
});

agentTest('merged chat: 5 new at first look with limit 2 all arrive once', async () => {
  const b = mergedBeeper();
  used();
  const want = [1, 2, 3, 4, 5].map((i) => b.add(i % 2 ? 'A' : 'B', later(i)));
  assert.deepEqual((await drain(undefined, { limit: 2 })).got, want);
  onMembersOnly();
});

agentTest('merged chat: merging two chats already read delivers and counts nothing old', async () => {
  const b = mergedBeeper(false);
  let { cursor } = await poll();
  b.add('A', later(1));
  b.add('B', later(2));
  ({ cursor } = await drain(cursor));
  b.merges.set('M', ['A', 'B']);
  assert.equal(await countOf('M'), 0);
  assert.deepEqual((await drain(cursor)).got, []);
});

agentTest('merged chat: unmerging after reading as merged delivers nothing old', async () => {
  const b = mergedBeeper(false);
  let { cursor } = await poll();
  b.merges.set('M', ['A', 'B']);
  const m = b.add('A', later(1));
  const read1 = await drain(cursor);
  assert.deepEqual(read1.got, [m]);
  b.merges.delete('M');
  assert.deepEqual((await drain(read1.cursor)).got, []);
});

agentTest('merged chat: read_chat moves every member; count 0, then a new message in either member counts 1', async () => {
  const b = mergedBeeper();
  used();
  b.add('A', later(1));
  b.add('B', later(2));
  b.calls.length = 0;
  await S.callTool('read_chat', { chat_id: 'M' });
  assert.equal(b.calls.filter((c) => c !== '/v1/accounts').length, 2, 'without agent_name: the chat and one page');
  await readAs('M');
  onMembersOnly();
  assert.equal(await countOf('M'), 0);
  b.add('A', later(3));
  assert.equal(await countOf('M'), 1);
  await readAs('M');
  b.add('B', later(4));
  assert.equal(await countOf('M'), 1);
});

agentTest('merged chat: reading one member lowers the merged count by that member only', async () => {
  const b = mergedBeeper();
  used();
  await readAs('M');
  b.add('A', later(1));
  b.add('A', later(2));
  const inB = b.add('B', later(3));
  assert.equal(await countOf('M'), 3);
  await readAs('A');
  assert.equal(await countOf('M'), 1);
  assert.deepEqual(idsOf(await poll(undefined, { chat_id: 'B' })), [inB]);
});

agentTest('merged chat: partial pointers add the other member\'s own unreadCount; none at all costs no request', async () => {
  const b = mergedBeeper();
  b.extra.set('A', { unreadCount: 7 });
  b.extra.set('B', { unreadCount: 4 });
  b.calls.length = 0;
  assert.equal(await countOf('M'), 11);
  assert.deepEqual(b.calls.filter((c) => c !== '/v1/accounts'), ['/v1/chats/M']);
  await readAs('A');
  b.add('A', later(1));
  assert.equal(await countOf('M'), 5);
  const [listed] = await S.callTool('list_unread', { agent_name: 'a' });
  assert.deepEqual([listed.id, listed.agent_unread_count], ['M', 5]);
});

agentTest('merged chat: the list preview shortcut is not used', async () => {
  const b = mergedBeeper();
  used();
  await readAs('M');
  b.add('B', later(1));
  // an id already read in A (v0.12.0 kept it under M)
  b.extra.set('M', { preview: { id: S.getBookmark('a', 'A')?.ids[0] || S.getBookmark('a', 'M')?.ids[0] } });
  const [listed] = await S.callTool('list_unread', { agent_name: 'a' });
  assert.equal(listed?.agent_unread_count, 1);
});

agentTest('merged chat: one failing member omits the count, does not drop the others from a poll, and loses nothing', async () => {
  const b = mergedBeeper();
  let { cursor } = await poll();
  const m1 = b.add('A', later(1));
  const m2 = b.add('B', later(2));
  b.failing.add('B');
  assert.ok(!('agent_unread_count' in await S.callTool('get_chat', { chat_id: 'M', agent_name: 'a' })));
  const r = await poll(cursor);
  assert.deepEqual(idsOf(r), [m1]);
  b.failing.delete('B');
  assert.deepEqual(idsOf(await poll(r.cursor)), [m2]);
  onMembersOnly();
});

agentTest('merged chat: a failing GET of a member without a pointer omits the count', async () => {
  const b = mergedBeeper();
  await readAs('A');
  b.failing.add('B');
  assert.ok(!('agent_unread_count' in await S.callTool('get_chat', { chat_id: 'M', agent_name: 'a' })));
});

agentTest('merged chat: a message arriving during read_chat stays unread', async () => {
  const b = mergedBeeper();
  used();
  const inner = global.fetch;
  let arrived;
  global.fetch = async (url) => {
    // just before the returned (merged) page is served
    if (!arrived && String(url).endsWith('/v1/chats/M/messages')) arrived = b.add('A', later(1));
    return inner(url);
  };
  assert.equal((await readAs('M')).at(-1).id, arrived);
  assert.equal(await countOf('M'), 1);
});

agentTest('not a merged chat: read_chat with agent_name costs the chat and one page, as without', async () => {
  const b = logBeeper();
  history(b, 'c1');
  b.extra.set('c1', { merge: { chatIDs: [] } });
  await readAs('c1');
  assert.deepEqual(b.calls.filter((c) => c !== '/v1/accounts'), ['/v1/chats/c1', '/v1/chats/c1/messages']);
  assert.ok(S.getBookmark('a', 'c1'));
});

agentTest('merged chat: a v0.12.0 pointer on the merged id is ignored and its cursor does not throw', async () => {
  const b = mergedBeeper();
  b.extra.set('A', { unreadCount: 2 });
  const blob = Buffer.from(JSON.stringify({ oldest: {}, newest: {} })).toString('base64');
  S.setBookmark('a', 'M', { cursor: blob, ids: ['gone'] });
  assert.equal(await countOf('M'), 2);
  const old = Buffer.from(JSON.stringify({ agent: 'a', moves: [['M', ['x']]] })).toString('base64');
  const m = b.add('B', later(1));
  assert.deepEqual(idsOf(await poll(old)), [m]);
});

// Beeper lists every membership in merge.chatIDs, also chats this device lacks.
function withAbsentMember() {
  const b = mergedBeeper();
  b.merges.set('M', ['A', 'X', 'B']);
  b.gone.add('X');
  return b;
}
async function stderrOf(fn) {
  const write = process.stderr.write;
  let out = '';
  process.stderr.write = (s) => { out += s; return true; };
  try { await fn(); } finally { process.stderr.write = write; }
  return out;
}

agentTest('merged chat: a member not on this device (404) adds 0 to the count', async () => {
  const b = withAbsentMember();
  b.extra.set('B', { unreadCount: 4 });
  await readAs('A');
  b.add('A', later(1));
  assert.equal(await countOf('M'), 5, 'no pointer on the absent member');
  S.setBookmark('a', 'X', { cursor: 'X@1', ids: [] });
  assert.equal(await countOf('M'), 5, 'a pointer from when it was on the device');
  const [listed] = await S.callTool('list_unread', { agent_name: 'a' });
  assert.equal(listed.agent_unread_count, 5);
});

agentTest('merged chat: read_chat skips a member not on this device and moves the others', async () => {
  const b = withAbsentMember();
  used();
  const m = b.add('A', later(1));
  assert.equal((await readAs('M')).at(-1).id, m);
  onMembersOnly();
  assert.equal(S.getBookmark('a', 'X'), undefined);
  assert.equal(await countOf('M'), 0);
});

agentTest('merged chat: a poll neither fails nor logs for a member not on this device', async () => {
  const b = withAbsentMember();
  used();
  const want = [b.add('A', later(1)), b.add('B', later(2))];
  const log = await stderrOf(async () => assert.deepEqual((await drain()).got, want));
  assert.equal(log, '');
});

agentTest('control: a 500 from a member, or a 404 from a chat that is not one, still errors, omits and logs', async () => {
  for (const [merged, id, set] of [[true, 'B', 'failing'], [false, 'B', 'gone']]) {
    S._resetStores();
    fs.rmSync(S.bookmarksPath(), { force: true });
    const b = mergedBeeper(merged);
    b.add('B', later(1));
    used();
    await readAs('A');
    b.add('A', later(2));
    const inner = global.fetch;
    // A chat that is not merged: its messages fail while it is still listed.
    global.fetch = async (url) => (!merged && String(url).includes('/chats/B/messages')
      ? { ok: false, status: 404, text: async () => 'nope' } : inner(url));
    if (merged) b[set].add(id);
    const target = merged ? 'M' : 'B';
    if (!merged) S.setBookmark('a', 'B', { cursor: 'B@1', ids: [] });
    const log = await stderrOf(async () => {
      await assert.rejects(readAs(target), /beeper api (500|404)/);
      assert.ok(!('agent_unread_count' in await S.callTool('get_chat', { chat_id: target, agent_name: 'a' })));
      assert.equal((await poll()).messages.length, 1, 'A only');
    });
    assert.match(log, /unread count for .* failed/);
    assert.match(log, /poll of B failed/);
  }
});

// ── merged chats in the Chat schema (PRD §11.3 module 2) ─────────
const PLAIN_KEYS = ['id', 'title', 'network', 'network_label', 'is_group', 'is_note_to_self', 'last_message_at', 'unread_count', 'marked_unread'];
for (const tool of ['list_inbox', 'list_unread', 'get_chat']) {
  test(`merged schema: ${tool} shows merged_chat_ids / merged_into_chat_id, and neither key on any other chat`, () => withLedger(async () => {
    S._resetAccountCache();
    const u = { unreadCount: 1 };
    const calls = stubAgent({ chats: [
      chatRaw({ ...u, id: 'M', merge: { chatIDs: ['A', 'X'], defaultChatID: 'A' } }),
      chatRaw({ ...u, id: 'A', mergedIntoChatID: 'M' }),
      chatRaw({ ...u, id: 'c1' }),
      chatRaw({ ...u, id: 'e', merge: { chatIDs: [] } }),
    ] });
    const out = tool === 'get_chat'
      ? await Promise.all(['M', 'A', 'c1', 'e'].map((id) => S.callTool(tool, { chat_id: id })))
      : await S.callTool(tool, {});
    assert.deepEqual(out.map((c) => c.id), ['M', 'A', 'c1', 'e']);
    const [merged, member, plain, empty] = out;
    assert.deepEqual(Object.keys(merged), [...PLAIN_KEYS, 'merged_chat_ids']);
    assert.deepEqual(merged.merged_chat_ids, ['A', 'X']);
    assert.deepEqual(Object.keys(member), [...PLAIN_KEYS, 'merged_into_chat_id']);
    assert.equal(member.merged_into_chat_id, 'M');
    assert.deepEqual(Object.keys(plain), PLAIN_KEYS);
    assert.deepEqual(Object.keys(empty), PLAIN_KEYS);
    assert.deepEqual(calls.filter((c) => c !== 'GET /v1/accounts').length, tool === 'get_chat' ? 4 : 1, 'no extra requests');
  }));
}

// ── a message's network is its own account's (merged chats mix them) ──
// M is a Beeper-account chat merging a WhatsApp member and a Telegram one.
function twoNetworks() {
  const b = mergedBeeper();
  b.extra.set('M', { accountID: 'matrix' });
  const inner = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(String(url));
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/accounts') {
      b.calls.push(u.pathname);
      return reply([acct('matrix', 'Beeper (Matrix)'), acct('wa', 'WhatsApp'), acct('tg', 'Telegram')]);
    }
    if (u.pathname === '/v1/messages/search') {
      // one hit filed under the merged chat, one under a chat the response does not describe
      const hits = [b.chats.get('A').at(-1), b.chats.get('B').at(-1)];
      return reply({ items: [{ ...hits[0], chatID: 'M' }, hits[1]], chats: { M: { id: 'M', accountID: 'matrix' } } });
    }
    return inner(url);
  };
  return b;
}
const nets = (msgs) => msgs.map((m) => [m.network, m.network_label]);
const MX = ['matrix', 'Beeper (Matrix)'];
const WA = ['whatsapp', 'WhatsApp'];
const TG = ['telegram', 'Telegram'];

for (const [what, get] of [
  ['read_chat', () => S.callTool('read_chat', { chat_id: 'M' })],
  ['poll_messages with agent_name', async () => (await poll()).messages],
  ['poll_messages', async () => (await S.pollMessages({ cursor: oldCursor(new Date(SINCE).toISOString()) })).messages],
  ['search_messages', () => S.callTool('search_messages', { query: 't' })],
]) {
  agentTest(`message network: ${what} on a merged chat names each member's own account`, async () => {
    const b = twoNetworks();
    used();
    b.add('A', later(1), { accountID: 'wa' });
    b.add('B', later(2), { accountID: 'tg' });
    const msgs = (await get()).filter((m) => Date.parse(m.timestamp) >= SINCE);
    assert.deepEqual(nets(msgs), [WA, TG]);
  });
}

agentTest('message network: a missing or unknown accountID falls back to the chat\'s', async () => {
  const b = twoNetworks();
  b.add('A', later(1));
  b.add('B', later(2), { accountID: 'gone-account' });
  const msgs = (await S.callTool('read_chat', { chat_id: 'M' })).slice(-2);
  assert.deepEqual(nets(msgs), [MX, MX]);
});

agentTest('message network: an ordinary chat reads the same, with the same requests', async () => {
  const b = logBeeper();
  b.add('c1', later(1), { accountID: 'matrix' });
  used();
  assert.deepEqual(nets(await S.callTool('read_chat', { chat_id: 'c1' })), [['beeper', 'Beeper']]);
  assert.deepEqual(sorted(b.calls), ['/v1/accounts', '/v1/chats/c1', '/v1/chats/c1/messages']);
  for (const o of [{ agent_name: 'a' }, { cursor: oldCursor(new Date(SINCE).toISOString()) }]) {
    S._resetAccountCache();
    b.calls.length = 0;
    assert.deepEqual(nets((await S.pollMessages(o)).messages), [['beeper', 'Beeper']]);
    assert.deepEqual(sorted(b.calls), ['/v1/accounts', '/v1/chats/c1/messages', '/v1/chats?limit=100']);
  }
});

// Known gap: at the first look a chat is read newest-first and the walk stops at
// a page that is all history, so messages under late-loaded history are missed.
test('agent poll: new messages under late-loaded history in a chat with no cursor yet', { todo: 'open: no sound stop rule' }, () => withLedger(async () => {
  S._resetAccountCache();
  S._setNow(() => SINCE);
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await poll();
  const m = b.add('n1', later(1));
  for (let i = 0; i < 40; i++) b.add('n1', SINCE - 3600000 + i);
  assert.deepEqual((await drain(cursor)).got, [m]);
}));

// Random interleavings. Arrivals (out-of-order stamps, late history, same-second
// pairs, new chats), polls, crashes (the cursor is not confirmed), restarts,
// read_chat and count calls.
for (const crashes of [false, true]) {
  agentTest(`agent poll randomized: every message since the start is delivered ${crashes ? 'at least once with crashes' : 'exactly once when every batch is confirmed'}`, async () => {
    for (let seed = 1; seed <= 60; seed++) {
      let x = seed * 2654435761 % 2147483647;
      const rnd = (k) => { x = x * 48271 % 2147483647; return x % k; };
      S._resetStores();
      fs.rmSync(S.bookmarksPath(), { force: true });
      const b = logBeeper({ pageSize: 2 + rnd(6) });
      const chatIds = ['c1', 'c2', 'c3'];
      for (const c of chatIds) history(b, c, 2 + rnd(8));
      const withHistory = new Set(chatIds);
      const looked = new Set(); // had older history when a poll ran: late history is safe from then on
      let cursor = (await poll()).cursor;
      for (const c of withHistory) looked.add(c);
      const want = new Set();
      const shown = new Set();
      const got = [];
      const limit = 1 + rnd(30);
      const step = async (confirm) => {
        const r = await poll(cursor, { limit });
        for (const c of withHistory) looked.add(c);
        got.push(...idsOf(r));
        if (confirm) cursor = r.cursor;
        return r;
      };
      for (let i = 0; i < 60; i++) {
        const op = rnd(10);
        if (op < 4) {
          if (rnd(12) === 0) { // a chat that appears mid-run, with or without older history
            chatIds.push(`n${i}`);
            if (rnd(2)) {
              history(b, `n${i}`, 2 + rnd(8));
              withHistory.add(`n${i}`);
            }
          }
          const c = chatIds[rnd(chatIds.length)];
          // Late history only after the first look, or once a brand-new chat has its cursor (see the todo test).
          const old = rnd(5) === 0 && (looked.has(c) || !!S.getBookmark('a', c)?.cursor);
          const count = 1 + rnd(old ? 30 : 12);
          for (let j = 0; j < count; j++) {
            const ts = old ? SINCE - 1000 - rnd(100000) : later(rnd(1000));
            const ids = [b.add(c, ts)];
            if (rnd(6) === 0) ids.push(b.add(c, ts, { tie: true }));
            if (!old) for (const id of ids) want.add(id);
          }
        } else if (op < 7) await step(!crashes || rnd(3) > 0);
        else if (op === 7) { // read_chat marks its chat read up to the newest message, whatever it showed
          const c = chatIds[rnd(chatIds.length)];
          if (b.chats.has(c)) {
            await S.callTool('read_chat', { chat_id: c, agent_name: 'a', limit: 100 });
            for (const m of b.chats.get(c)) shown.add(m.id);
          }
        } else if (op === 8) await S.callTool('list_unread', { agent_name: 'a', limit: 100 });
        else S._resetStores();
      }
      for (let i = 0; ; i++) {
        const r = await step(true);
        if (!r.messages.length && !r.has_more) break;
        assert.ok(i < 500, `seed ${seed}: drain did not finish`);
      }
      const delivered = new Set(got);
      const lost = [...want].filter((id) => !delivered.has(id) && !shown.has(id));
      assert.deepEqual(lost, [], `seed ${seed}: lost`);
      assert.deepEqual(got.filter((id) => !want.has(id)), [], `seed ${seed}: delivered history`);
      if (!crashes) assert.equal(got.length, delivered.size, `seed ${seed}: delivered twice`);
    }
  });
}

// ── poll_messages without agent_name (PRD §11.4): the same pointers ──
const bare = (cursor, o = {}) => S.pollMessages({ ...(cursor ? { cursor } : {}), ...o });
async function drainBare(cursor, o = {}) {
  const got = [];
  for (let i = 0; i < 200; i++) {
    const r = await bare(cursor, o);
    cursor = r.cursor;
    got.push(...idsOf(r));
    if (!r.messages.length && !r.has_more) return { got, cursor };
  }
  throw new Error('drain did not finish');
}
const states = () => JSON.parse(fs.readFileSync(S.bookmarksPath(), 'utf8'));
const loseState = () => { fs.rmSync(S.bookmarksPath(), { force: true }); S._resetStores(); };
const iso = (s) => new Date(later(s)).toISOString();
const DAY = 86400000;
// How often a file is written while `fn` runs.
async function writesDuring(fn) {
  const write = fs.writeFileSync;
  let n = 0;
  fs.writeFileSync = (...a) => { n++; return write(...a); };
  try { await fn(); } finally { fs.writeFileSync = write; }
  return n;
}

agentTest('poll without agent_name: a message stamped earlier than one already delivered arrives', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seed = await bare();
  const first = b.add('c1', later(50));
  const r = await bare(seed.cursor);
  assert.deepEqual(idsOf(r), [first]);
  const late = b.add('c1', later(20));
  assert.deepEqual(idsOf(await bare(r.cursor)), [late]);
});

agentTest('poll without agent_name: 30 new with an earlier-stamped one on the newest page all arrive', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seed = await bare();
  b.add('c1', later(50));
  const r = await bare(seed.cursor);
  const want = [];
  for (let i = 0; i < 29; i++) want.push(b.add('c1', later(100 + i)));
  want.push(b.add('c1', later(20)));
  assert.deepEqual(sorted((await drainBare(r.cursor)).got), sorted(want));
});

agentTest('poll without agent_name: the seed returns and replays nothing, a new message in the same second arrives, also after lost state', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  for (const c of ['c1', 'c1', 'c2']) b.add(c, SINCE); // already there, in the seed's own second
  const seed = await bare();
  assert.deepEqual([seed.messages, seed.seeded, seed.has_more], [[], true, false]);
  assert.deepEqual((await drainBare(seed.cursor)).got, []);
  loseState();
  assert.deepEqual((await drainBare(seed.cursor)).got, []);
  const m = b.add('c1', SINCE);
  assert.deepEqual((await drainBare(seed.cursor)).got, [m]);
});

agentTest('poll without agent_name: an idle poll returns the identical cursor and writes no file', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const seed = await bare();
  b.add('c1', later(1));
  const got = await bare(seed.cursor);
  const settled = await bare(got.cursor); // confirms
  assert.equal(settled.cursor, got.cursor);
  S._setNow(() => later(3600));
  assert.equal(await writesDuring(async () => {
    for (let i = 0; i < 3; i++) assert.equal((await bare(got.cursor)).cursor, got.cursor);
    assert.equal((await bare(seed.cursor, { chat_id: 'c2' })).cursor, seed.cursor);
  }), 0);
});

agentTest('poll without agent_name: an unconfirmed batch comes again, and small pages deliver each message once', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const seed = await bare();
  const want = [];
  for (let i = 0; i < 45; i++) want.push(b.add(i % 3 ? 'c1' : 'c2', later(1 + i)));
  const lost = await bare(seed.cursor, { limit: 7 });
  S._resetStores();
  const again = await bare(seed.cursor, { limit: 7 });
  assert.deepEqual([idsOf(lost), idsOf(again)], [want.slice(0, 7), want.slice(0, 7)]);
  assert.equal(again.has_more, true);
  assert.deepEqual([...idsOf(again), ...(await drainBare(again.cursor, { limit: 7 })).got], want);
});

agentTest('poll without agent_name: lost state is rebuilt from the cursor, nothing missing or repeated, no error', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const seed = await bare();
  b.add('c1', later(10));
  b.add('c2', later(20));
  let { cursor } = await drainBare(seed.cursor);
  // Two more batches that do not move the newest stamp: a tie with it, and an earlier one.
  b.add('c1', later(20));
  const tie = await bare(cursor);
  assert.equal(tie.messages.length, 1);
  b.add('c1', later(15));
  const late = await bare(tie.cursor);
  assert.equal(late.messages.length, 1);
  loseState();
  S._setNow(() => later(1000)); // the rebuilt state starts at the cursor's ts, not now
  const want = [b.add('c1', later(30)), b.add('c2', later(20))];
  assert.deepEqual(sorted((await drainBare(late.cursor)).got), sorted(want));
  assert.equal(Object.keys(states()).length, 1, 'rebuilt under the same name');
});

agentTest('poll without agent_name: a corrupt bookmarks file does not refuse the cursor', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await bare();
  const m = b.add('c1', later(1));
  fs.writeFileSync(S.bookmarksPath(), '{broken');
  S._resetStores();
  assert.deepEqual((await drainBare(cursor)).got, [m]);
});

// Two messages at the old cursor's ts are already delivered (its ids), one is not.
function oldWorld() {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  b.add('c1', SINCE - 2500);
  const seen = [b.add('c1', SINCE - 1500), b.add('c2', SINCE - 1500)];
  const want = [b.add('c2', SINCE - 1500), b.add('c1', later(5))];
  return { b, want, cur: oldCursor(new Date(SINCE - 1500).toISOString(), seen) };
}

agentTest('old timestamp cursor: ts and ids carry over; sent again it starts its own state and the batch comes again', async () => {
  const { want, cur } = oldWorld();
  const first = await bare(cur);
  S._resetStores(); // the caller crashed before saving the returned cursor
  const again = await bare(cur);
  assert.deepEqual([idsOf(first), idsOf(again)], [want, want]);
  assert.equal(Object.keys(states()).length, 2);
  assert.deepEqual((await drainBare(again.cursor)).got, []);
  S._setNow(() => SINCE + 20 * DAY);
  await bare(again.cursor);
  S._setNow(() => SINCE + 31 * DAY);
  await bare();
  assert.equal(Object.keys(states()).length, 2, 'the spare went; the used one and the new one stay');
});

agentTest('old timestamp cursor: two consumers holding the same one each get everything', async () => {
  const { want, cur } = oldWorld();
  const a = await bare(cur);
  assert.deepEqual(idsOf(a), want);
  assert.deepEqual((await drainBare(a.cursor)).got, []); // A confirms
  assert.deepEqual((await drainBare(cur)).got, want);
});

agentTest('old timestamp cursor: with nothing new a new cursor comes back once, then stays and writes nothing', async () => {
  const b = logBeeper();
  history(b, 'c1');
  b.add('c2', SINCE - 90000);
  const seen = [b.add('c1', SINCE - 1500), b.add('c2', SINCE - 1500)];
  const cur = oldCursor(new Date(SINCE - 1500).toISOString(), seen);
  const first = await bare(cur);
  assert.deepEqual(first.messages, []);
  assert.notEqual(first.cursor, cur);
  assert.equal((await bare(first.cursor)).cursor, first.cursor);
  assert.equal(await writesDuring(async () => assert.equal((await bare(first.cursor)).cursor, first.cursor)), 0);
  loseState();
  assert.deepEqual((await drainBare(first.cursor)).got, [], 'the old ids are still in the cursor');
});

agentTest('old timestamp cursor: after lost state its ids do not come again, also when only a tie was delivered since', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const seen = [b.add('c1', SINCE - 1500), b.add('c2', SINCE - 1500)];
  const tie = b.add('c2', SINCE - 1500);
  const first = await drainBare(oldCursor(new Date(SINCE - 1500).toISOString(), seen));
  assert.deepEqual(first.got, [tie]);
  loseState();
  assert.deepEqual((await drainBare(first.cursor)).got, []);
});

agentTest('old timestamp cursor with an empty ts is a first call', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const r = await bare(oldCursor(''));
  assert.deepEqual([r.messages, r.seeded], [[], true]);
  const m = b.add('c1', later(1));
  assert.deepEqual((await drainBare(r.cursor)).got, [m]);
});

agentTest('poll without agent_name: garbage and foreign cursors are refused', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const named = await poll();
  const nameless = await bare();
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  for (const bad of ['garbage', enc({ ts: 'x' }), enc({ ts: 'soon', ids: [] }), named.cursor,
    enc({ auto: 'a', moves: [], ts: iso(0) })]) {
    await assert.rejects(bare(bad), /malformed/, bad);
  }
  await assert.rejects(bare(oldCursor(iso(0), Array(5000).fill('i'))), /too large/);
  await assert.rejects(poll(nameless.cursor), /without agent_name/);
});

agentTest('poll without agent_name: a merged chat delivers each member message once', async () => {
  const b = mergedBeeper();
  const seed = await bare();
  const want = [1, 2, 3, 4, 5].map((i) => b.add(i % 2 ? 'A' : 'B', later(i)));
  const first = await bare(seed.cursor, { limit: 2 });
  assert.deepEqual(idsOf(await bare(seed.cursor, { limit: 2 })), idsOf(first));
  assert.deepEqual([...idsOf(first), ...(await drainBare(first.cursor, { limit: 2 })).got], want);
});

agentTest('poll without agent_name: a cursor over both caps is trimmed, so the next poll accepts it', async () => {
  const b = logBeeper();
  // 101 pointers with 41 ids each: 99 chats plus a merged one with two members.
  const ids = [...Array.from({ length: 99 }, (_, i) => `c${i}`), 'A', 'B'];
  for (const id of ids) for (let i = 0; i < 41; i++) b.add(id, SINCE);
  b.merges.set('M', ['A', 'B']);
  const seed = await bare();
  await assert.doesNotReject(bare(seed.cursor));
});

agentTest('cleanup: a generated name unused for 30 days goes; a used one and a named agent stay', async () => {
  const b = logBeeper();
  history(b, 'c1');
  await poll();
  const idle = await bare();
  const used = await bare();
  const names = () => Object.keys(states()).length;
  assert.equal(names(), 3);
  S._setNow(() => SINCE + 20 * DAY);
  await bare(used.cursor);
  S._setNow(() => SINCE + 31 * DAY);
  await bare(); // a new generated name prunes
  assert.equal(names(), 3, 'named, used and new');
  assert.ok(states().a);
  const m = b.add('c1', later(5));
  assert.deepEqual((await drainBare(idle.cursor)).got, [m], 'a cleaned-up cursor still works');
  S._setNow(() => SINCE + 400 * DAY);
  await bare();
  assert.ok(states().a, 'a named agent is never deleted');
});

for (const limit of [50, 10]) {
  agentTest(`poll without agent_name paging: 31 new messages are all delivered once, in order (limit ${limit})`, async () => {
    const b = logBeeper();
    history(b, 'c1');
    const { cursor } = await bare(undefined, { chat_id: 'c1' });
    const want = [];
    for (let i = 0; i < 31; i++) want.push(b.add('c1', later(1 + i)));
    assert.deepEqual((await drainBare(cursor, { chat_id: 'c1', limit })).got, want);
  });
}

agentTest('poll without agent_name paging: more than 100 new messages in one chat all arrive', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await bare();
  const want = [];
  for (let i = 0; i < 250; i++) want.push(b.add('c1', later(1 + i)));
  const first = await bare(cursor, { limit: 100 });
  assert.ok(first.messages.length && first.messages.length <= 100);
  assert.deepEqual([first.has_more, first.gaps], [true, undefined]);
  assert.deepEqual((await drainBare(cursor, { limit: 100 })).got, want);
});

agentTest('poll without agent_name paging: a burst within one page costs one /messages request', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const { cursor } = await bare();
  for (let i = 0; i < 5; i++) b.add('c1', later(1 + i));
  b.calls.length = 0;
  assert.equal((await bare(cursor)).messages.length, 5);
  assert.equal(b.calls.filter((c) => c.includes('/messages')).length, 1);
});

// ── webhook on the pointer ───────────────────────────────────────
function realWebhook(st, o) {
  const h = whHarness(o);
  h.deps.pollMessages = S.pollMessages;
  const file = path.join(whTmp(), 'webhook-state.json');
  fs.writeFileSync(file, JSON.stringify(st));
  h.st = S.loadWebhookState(file, h.deps.log);
  h.tick = () => S.webhookTick(h.st, h.deps);
  h.sent = () => h.posts.flatMap((p) => JSON.parse(p.body).data.chats.flatMap((c) => c.message_ids));
  return h;
}

agentTest('webhook: an old state file carries over, each new message sent once', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const seen = b.add('c1', SINCE - 1500);
  const late = b.add('c1', SINCE - 1500);
  const h = realWebhook({ cursor: oldCursor(new Date(SINCE - 1500).toISOString(), [seen]), pending: null });
  await h.tick();
  const m = b.add('c1', later(5));
  await h.tick();
  await h.tick();
  assert.deepEqual(h.sent(), [late, m]);
  assert.equal(h.logs.length, 0, h.logs.join('|'));
});

agentTest('webhook: an old state file with a pending batch sends it, then carries on from its old next_cursor', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const inBatch = b.add('c1', SINCE - 1500);
  const after = b.add('c1', later(5));
  const pending = { id: 'msg_old', body: JSON.stringify({ data: { chats: [{ message_ids: [inBatch] }] } }), next_cursor: oldCursor(new Date(SINCE - 1500).toISOString(), [inBatch]) };
  const h = realWebhook({ cursor: oldCursor(iso(-100)), pending });
  await h.tick();
  assert.equal(h.posts[0].id, 'msg_old');
  await h.tick();
  await h.tick();
  assert.deepEqual(h.sent(), [inBatch, after]);
  assert.equal(h.logs.length, 0, h.logs.join('|'));
});

agentTest('webhook: an old state file and a poller holding the same cursor each get everything', async () => {
  for (const webhookFirst of [true, false]) {
    S._resetStores();
    fs.rmSync(S.bookmarksPath(), { force: true });
    const { want, cur } = oldWorld();
    const h = realWebhook({ cursor: cur, pending: null });
    const hook = async () => { await h.tick(); await h.tick(); assert.deepEqual(h.sent(), want, `webhook first: ${webhookFirst}`); };
    const caller = async () => assert.deepEqual((await drainBare(cur)).got, want, `webhook first: ${webhookFirst}`);
    for (const step of webhookFirst ? [hook, caller] : [caller, hook]) await step();
  }
});

agentTest('webhook: an idle tick on an old cursor saves once, then never again', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const h = realWebhook({ cursor: oldCursor(iso(-10)), pending: null });
  await h.tick();
  assert.equal(h.saves.length, 1);
  await h.tick(); // confirms nothing
  assert.equal(await writesDuring(async () => { await h.tick(); await h.tick(); }), 0);
  assert.equal(h.saves.length, 1);
  assert.equal(h.posts.length, 0);
});

agentTest('webhook: idle ticks with the real poll write no state', async () => {
  const b = logBeeper();
  history(b, 'c1');
  const h = realWebhook({ cursor: null, pending: null });
  await h.tick();
  b.add('c1', later(5));
  await h.tick();
  await h.tick();
  const saves = h.saves.length;
  assert.equal(await writesDuring(async () => { await h.tick(); await h.tick(); }), 0);
  assert.equal(h.saves.length, saves);
  assert.equal(h.posts.length, 1);
});

// ── two processes on one config dir (PRD §11.4 module 2) ──────────
// Two real `server.js --stdio` processes, one XDG_CONFIG_HOME, a fake Beeper
// over real HTTP (logBeeper behind it, plus sending).
async function twoProcesses(t) {
  const b = logBeeper();
  const fake = global.fetch;
  global.fetch = REAL_FETCH;
  const sent = new Map(); // pending id → final id
  const srv = require('node:http').createServer(async (req, res) => {
    const m = req.url.match(/^\/v1\/chats\/([^/]+)\/messages(?:\/([^/?]+))?$/);
    let r;
    if (m && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const pending = `pending-${sent.size + 1}`;
      sent.set(pending, b.add(m[1], Date.now(), { text: JSON.parse(body).text, isSender: true }));
      r = { chatID: m[1], pendingMessageID: pending };
    } else if (m && m[2]) r = { id: sent.get(m[2]) };
    else {
      const f = await fake(`http://fake${req.url}`);
      res.writeHead(f.status);
      return res.end(await f.text());
    }
    res.end(JSON.stringify(r));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'two-'));
  const env = {
    ...process.env, XDG_CONFIG_HOME: config, BEEPER_API: `http://127.0.0.1:${srv.address().port}`,
    BEEPER_TOKEN: 'x', BEEPERBOX_PREFLIGHT: '0', BEEPERBOX_WEBHOOK_URL: '',
  };
  delete env.BEEPERBOX_SENT_LEDGER;
  const children = [];
  t.after(() => { for (const c of children) c.kill(); srv.close(); });
  const start = () => {
    const child = require('node:child_process').spawn(process.execPath, [path.join(__dirname, 'server.js'), '--stdio'],
      { env, stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(child);
    const waiting = new Map();
    let buf = '';
    let id = 0;
    child.stdout.setEncoding('utf8').on('data', (d) => {
      buf += d;
      for (let nl; (nl = buf.indexOf('\n')) >= 0; buf = buf.slice(nl + 1)) {
        const r = JSON.parse(buf.slice(0, nl));
        waiting.get(r.id)(r);
      }
    });
    return async (name, args = {}) => {
      const n = ++id;
      const answer = new Promise((r) => waiting.set(n, r));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const r = await answer;
      assert.ok(!r.error, r.error?.message);
      return JSON.parse(r.result.content[0].text);
    };
  };
  const file = (name) => JSON.parse(fs.readFileSync(path.join(config, 'beeperbox', name), 'utf8'));
  return { b, one: start(), other: start(), file };
}

test('two processes: a send in one is "api" in a poll by the other, which had its ledger loaded', { timeout: 20000 }, async (t) => {
  const { b, one, other } = await twoProcesses(t);
  b.add('c1', Date.now() - 86400000);
  const seed = await other('poll_messages');
  await other('read_chat', { chat_id: 'c1' }); // loads its ledger: empty, no file yet
  await one('send_message', { chat_id: 'c1', text: 'first', client_tag: 't1' });
  const first = await other('poll_messages', { cursor: seed.cursor });
  assert.deepEqual(first.messages.map((m) => [m.text, m.source, m.client_tag]), [['first', 'api', 't1']]);
  await one('send_message', { chat_id: 'c1', text: 'second' }); // the other now holds a non-empty one
  const second = await other('poll_messages', { cursor: first.cursor });
  assert.deepEqual(second.messages.map((m) => [m.text, m.source]), [['second', 'api']]);
});

test('two processes: interleaved saves keep both agents\' pointers and both sends', { timeout: 20000 }, async (t) => {
  const { b, one, other, file } = await twoProcesses(t);
  for (const c of ['c1', 'c2']) b.add(c, Date.now() - 86400000);
  await one('read_chat', { chat_id: 'c1', agent_name: 'a' });
  await other('read_chat', { chat_id: 'c1', agent_name: 'b' });
  await one('read_chat', { chat_id: 'c2', agent_name: 'a' });
  await other('read_chat', { chat_id: 'c2', agent_name: 'b' });
  const kept = file('agent-bookmarks.json');
  assert.deepEqual([Object.keys(kept.a?.chats || {}), Object.keys(kept.b?.chats || {})], [['c1', 'c2'], ['c1', 'c2']]);
  await one('send_message', { chat_id: 'c1', text: 'x' });
  await other('send_message', { chat_id: 'c1', text: 'y' });
  await one('send_message', { chat_id: 'c1', text: 'z' });
  assert.equal(file('sent-ledger.json').filter((e) => e.resolved).length, 3);
});

test('two processes: a pointer moved by one is seen by the other', { timeout: 20000 }, async (t) => {
  const { b, one, other } = await twoProcesses(t);
  b.add('c1', Date.now() - 86400000);
  await one('read_chat', { chat_id: 'c1', agent_name: 'a' });
  b.add('c1', Date.now());
  assert.equal((await other('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 1);
  await one('read_chat', { chat_id: 'c1', agent_name: 'a' });
  assert.equal((await other('get_chat', { chat_id: 'c1', agent_name: 'a' })).agent_unread_count, 0);
});

// Another process writing a store: tmp file renamed over it, as writeJsonAtomic does.
function otherWrites(file, change) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = undefined; }
  const tmp = `${file}.other.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(change(data)));
  fs.renameSync(tmp, file);
}
// Runs `during` once, while the first request matching `re` is in flight.
function whileFetching(re, during) {
  const f = global.fetch;
  let done = false;
  global.fetch = async (url, init) => {
    const r = await f(url, init);
    if (!done && re.test(String(url))) { done = true; during(); }
    return r;
  };
}
const ledgerFile = () => S.ledgerPath();

for (const [what, chat, want] of [
  ['another chat: the pointer still advances', 'c2', 'c1@41'],
  ['this chat: its pointer is not overwritten', 'c1', 'c1@5'],
]) {
  agentTest(`shared store: another process moves ${what}, during a fetch`, async () => {
    const b = logBeeper({ pageSize: 20 });
    for (let i = 0; i < 61; i++) b.add('c1', later(1));
    S.setBookmark('a', 'c1', { cursor: 'c1@1', ids: b.chats.get('c1').map((m) => m.id) });
    whileFetching(/\/messages\?/, () => otherWrites(bmFile(), (j) => {
      j.a.chats[chat] = { cursor: `${chat}@5`, ids: ['theirs'] };
      return j;
    }));
    await countOf('c1');
    assert.equal(S.getBookmark('a', 'c1').cursor, want);
    assert.deepEqual(states().a.chats[chat].ids.includes('theirs'), chat === 'c2' || want === 'c1@5');
  });
}

for (const [what, theirs] of [
  ['added an entry', (j) => [...j, { chat_id: 'c9', sent_ids: ['theirs'], resolved: true, text_hash: 'h', ts: 1 }]],
  ['dropped ours', () => [{ chat_id: 'c9', sent_ids: ['theirs'], resolved: true, text_hash: 'h', ts: 1 }]],
]) {
  test(`shared store: another process ${what} while a send resolves -> both are on disk, ours resolved`, () => withLedger(async () => {
    stubAgent({ chats: [chatRaw()] });
    whileFetching(/\/messages\/p1$/, () => otherWrites(ledgerFile(), theirs));
    await S.callTool('send_message', { chat_id: 'c1', text: 'hi' });
    const on = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
    assert.deepEqual(on.map((e) => [e.sent_ids.join(), e.resolved]).sort(), [['p1,final1', true], ['theirs', true]]);
  }));
}

// How often a store file is read while `fn` runs.
async function storeReads(fn) {
  const read = fs.readFileSync;
  let n = 0;
  fs.readFileSync = (f, ...a) => { if (String(f) === ledgerFile() || String(f) === bmFile()) n++; return read(f, ...a); };
  try { await fn(); } finally { fs.readFileSync = read; }
  return n;
}

agentTest('shared store: an unchanged file is not read again, a changed one once', async () => {
  const b = logBeeper();
  for (let i = 0; i < 100; i++) history(b, `c${i}`, 1);
  const seed = await poll();
  S.recordSent({ chat_id: 'c1', sent_id: 'p', text: 'x' });
  const idle = await poll(seed.cursor);
  assert.equal(await storeReads(async () => { await poll(idle.cursor); await poll(idle.cursor); }), 0);
  otherWrites(bmFile(), (j) => ({ ...j, z: { since: iso(0), chats: {} } }));
  otherWrites(ledgerFile(), (j) => [...j, { chat_id: 'c9', sent_ids: ['theirs'], ts: 1 }]);
  assert.equal(await storeReads(async () => { await poll(idle.cursor); await poll(idle.cursor); }), 2);
  assert.ok(states().z);
});

agentTest('shared store: a corrupt file moved aside, then not writable: kept in memory, one warning', async () => {
  writeBm('{not json');
  const write = fs.writeFileSync;
  const out = await stderrOf(async () => {
    fs.writeFileSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    try {
      S.setBookmark('a', 'c1', { cursor: 'k', ids: [] });
      S.setBookmark('a', 'c2', { cursor: 'l', ids: [] });
      assert.equal(S.getBookmark('a', 'c1').cursor, 'k');
    } finally { fs.writeFileSync = write; }
  });
  assert.equal(out.match(/persist failed/g).length, 1);
});

// ── failed_chats: a chat Beeper could not return (module 2) ───────
const failMessages = (b, ...chats) => {
  const f = global.fetch;
  const failing = new Set(chats);
  global.fetch = async (url, init) => {
    const m = String(url).match(/\/v1\/chats\/([^/]+)\/messages/);
    return m && failing.has(m[1]) ? { ok: false, status: 500, text: async () => `boom ${m[1]}` } : f(url, init);
  };
  return failing;
};

for (const [mode, call] of [['with agent_name', poll], ['without agent_name', bare]]) {
  agentTest(`failed_chats ${mode}: the seed reports them, others are delivered, an idle poll keeps its cursor, the messages come later`, async () => {
    const b = logBeeper();
    history(b, 'c1');
    history(b, 'c2');
    const failing = failMessages(b, 'c2');
    const seed = await call();
    assert.deepEqual(seed.failed_chats, ['c2']);
    const lost = b.add('c2', later(1));
    const got = b.add('c1', later(2));
    const r = await call(seed.cursor);
    assert.deepEqual([idsOf(r), r.failed_chats], [[got], ['c2']]);
    const confirmed = await call(r.cursor);
    assert.deepEqual([idsOf(confirmed), confirmed.failed_chats], [[], ['c2']]);
    const idle = await call(confirmed.cursor);
    assert.equal(idle.cursor, confirmed.cursor);
    assert.deepEqual(idle.failed_chats, ['c2']);
    failing.clear();
    const back = await call(idle.cursor);
    assert.deepEqual(idsOf(back), [lost]);
    assert.ok(!('failed_chats' in back));
  });

  agentTest(`failed_chats ${mode}: a failing merged member is the merged chat, once; the other member is delivered`, async () => {
    const b = mergedBeeper();
    history(b, 'c1');
    const seed = await call();
    const failing = failMessages(b, 'A');
    const got = b.add('B', later(1));
    const r = await call(seed.cursor);
    assert.deepEqual([idsOf(r), r.failed_chats], [[got], ['M']]);
    failing.add('B');
    assert.deepEqual((await call(r.cursor)).failed_chats, ['M']);
  });

  agentTest(`failed_chats ${mode}: only a merged chat, one member failing: the other is delivered, no error`, async () => {
    const b = mergedBeeper();
    const seed = await call();
    failMessages(b, 'A');
    const got = b.add('B', later(1));
    const r = await call(seed.cursor);
    assert.deepEqual([idsOf(r), r.failed_chats], [[got], ['M']]);
  });

  agentTest(`failed_chats ${mode}: a member not on this device (404) is not a failure`, async () => {
    const b = withAbsentMember();
    const seed = await call();
    const r = await call(seed.cursor);
    assert.ok(!('failed_chats' in seed) && !('failed_chats' in r));
  });

  agentTest(`failed_chats ${mode}: every chat failing throws the first error, at the seed too`, async () => {
    const b = logBeeper();
    history(b, 'c1');
    history(b, 'c2');
    const failing = failMessages(b, 'c1', 'c2');
    await assert.rejects(call(), /boom c1/);
    failing.clear();
    const seed = await call();
    failing.add('c1').add('c2');
    await assert.rejects(call(seed.cursor), /boom c1/);
    await assert.rejects(call(seed.cursor, { chat_id: 'c2' }), /boom c2/);
  });
}

agentTest('failed_chats: no chats listed is not a failure', async () => {
  logBeeper();
  const seed = await bare();
  assert.ok(!('failed_chats' in seed));
  assert.ok(!('failed_chats' in await bare(seed.cursor)));
});

agentTest('failed_chats: a failed first call or old-cursor call leaves no generated state behind', async () => {
  const b = logBeeper();
  history(b, 'c1');
  failMessages(b, 'c1');
  await assert.rejects(bare());
  await assert.rejects(bare(oldCursor(iso(-10), ['x'])));
  assert.deepEqual(states(), {});
});

agentTest('webhook: every chat failing is logged and keeps the cursor; a partial failure posts the usual payload', async () => {
  const b = logBeeper();
  history(b, 'c1');
  history(b, 'c2');
  const h = realWebhook({ cursor: null, pending: null });
  await h.tick();
  const cursor = h.st.cursor;
  const failing = failMessages(b, 'c1', 'c2');
  await h.tick();
  assert.deepEqual([h.st.cursor, h.posts.length], [cursor, 0]);
  assert.match(h.logs.join('|'), /poll failed: .*boom c/);
  failing.delete('c1');
  const got = b.add('c1', later(1));
  await h.tick();
  assert.deepEqual(h.sent(), [got]);
  assert.deepEqual(Object.keys(JSON.parse(h.posts[0].body).data), ['chats']);
});
