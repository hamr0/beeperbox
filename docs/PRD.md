# beeperbox — Product Requirements Document

> **This is the grounding document for beeperbox: what it is, what it is *not*, and why.**
> When a feature, a release, or a "wouldn't it be cool if…" idea is on the table, it gets measured against this doc. Anything that contradicts the "Non-goals" section is rejected by default unless this document is changed first.

- **Status:** shipped and in use. Releases are tracked in [`CHANGELOG.md`](../CHANGELOG.md).
- **Distribution:** pre-built multi-arch image on GHCR — `ghcr.io/hamr0/beeperbox` (`linux/amd64` + `linux/arm64`).
- **License:** [Apache-2.0](../LICENSE). Independent wrapper around Beeper Desktop; **no affiliation** with Beeper / Automattic.
- **Related deep-dive docs:** [`GUIDE.md`](GUIDE.md) (human operator walkthrough), [`../beeperbox.context.md`](../beeperbox.context.md) (AI-assistant integration guide).

---

## 1. Purpose

An AI agent that needs to *message people* across the networks people actually use faces a wall: WhatsApp, iMessage, Signal, Telegram, Discord, Slack, Messenger, Instagram, LinkedIn, Google Messages, Matrix — each is its own SDK, its own OAuth dance, its own rate-limit quirks, several with no usable API at all. Wiring an agent to even a handful is weeks of integration that rots constantly.

[Beeper](https://www.beeper.com/) already solves the hard half: it bridges 50+ networks into one account. But Beeper Desktop is a GUI app meant for a human at a laptop, and its local HTTP API only exists while that app is running.

**beeperbox runs Beeper Desktop headless in a container and exposes it as one endpoint an agent can talk to** — over a raw HTTP API or an opinionated Model Context Protocol (MCP) server. One container, one login, reach across every network Beeper bridges, with no human and no desktop in the loop.

**The one-line pitch:** *one agent → 50+ messengers, through a single MCP endpoint.*

---

## 2. What beeperbox is

A single Docker container that bundles, in one image:

1. **Headless Beeper Desktop** — the real Electron app, run under a virtual display (Xvfb + openbox), no GPU, no human.
2. **A first-run login surface** — a noVNC web UI (`:6080`) used exactly once, to sign into Beeper and mint an API token. Not part of the steady-state runtime path.
3. **The raw Beeper Desktop HTTP API** (`:23373`), made reachable from outside the container's loopback-only Electron binding via a `socat` forwarder.
4. **An opinionated MCP server** (`:23375`) — vanilla Node, zero npm dependencies, a single `mcp/server.js` — wrapping the raw API in **12 semantic tools** and **2 normalized schemas** so an LLM never touches raw Beeper endpoints.

State (login, bridge sync, token) lives in a named Docker volume, so the login survives restarts, rebuilds, and host reboots. The image is published pre-built and multi-arch; the common path is *pull and run*, not clone-and-build.

**Two modes, one verb layer.** The above is the **container** (the default, for always-on / headless / VPS). The same `mcp/server.js` also runs as **lite mode** — published to npm as `beeperbox` (`npx beeperbox`), it serves *only* the MCP verb layer against a Beeper Desktop the user already runs locally (no Docker, no Electron, no Xvfb). Identical tool surface and `serverInfo.version` by construction — lite mode is the *packaging*, not a fork. Use the container when there's no human/desktop in the loop; use lite mode when Beeper is already open on the machine. See §8.

---

## 3. What beeperbox is NOT (non-goals)

These are deliberate, load-bearing boundaries. Each was considered and rejected for a concrete reason; reversing one is a product decision, not a patch.

- **Not a single-network bot framework.** If you only need Telegram (or one network), beeperbox is overkill — use a network-native library (BotFather, [openclaw](https://github.com/openclaw/openclaw), etc.). beeperbox earns its weight only when you need *reach across many networks from one agent*.
- **The *container* is not for humans who already run Beeper Desktop — but *lite mode* is.** A person at a laptop with Beeper installed already has Beeper's native HTTP API and MCP server, so they don't need the headless **container**. They may still want beeperbox's *opinionated 12-tool surface* — the two normalized schemas, the `source` echo-guard, the `poll_messages` watch primitive — over Beeper's raw API. **Lite mode** (§8) serves exactly that: the same `mcp/server.js`, run standalone against the user's own Beeper Desktop, no container. The container remains the answer for **autonomous agents that need messaging reach without a human at a desktop** — typically on a server or VPS.
- **Not multi-tenant.** Beeper Desktop logs in as exactly one user at a time. Per-request token forwarding is architecturally impossible, not unbuilt. The supported pattern for N accounts is **N containers**, each with its own volume and ports (env-overridable for density on one host).
- **Not a typed client library.** A typed Node client (`@beeperbox/node`) and a Python client (`beeperbox` on PyPI) were both dropped. MCP is the language-agnostic consumption layer; a non-agent caller can hit the raw HTTP API in ~5 lines of vanilla `fetch`/`urllib`. Revisit only on a real issue.
- **An npm package, but *only* lite mode — and it bundles no Beeper.** An earlier `beeperbox-mcp` publish was built then reverted (commit `670f8c9`) as premature: at the time it duplicated the Docker channel with no audience. The audience has since materialized — [multis](https://github.com/hamr0/multis) and other pure MCP clients whose users already run Beeper Desktop on a laptop and want the verbs without the whole container. So `mcp/server.js` is now published to npm as **`beeperbox`** (`npx beeperbox`) for **lite mode only** (§8). The boundary holds: the npm package is *just the verb server* — it does **not** bundle or headless-run Beeper Desktop (that stays the container's job, and lite mode requires the user to supply their own running Beeper).
- **Not a real-time / streaming system.** The Beeper Desktop API is request/response. There are no push subscriptions from Beeper; agents poll. The one exception is the opt-in, experimental outbound webhook (`BEEPERBOX_WEBHOOK_URL`), which is itself a poll loop inside beeperbox that POSTs a ping (or full messages) to a receiver — at-least-once, off by default.
- **Not auto-updated in place.** There is no in-container update job. The image only changes when it is rebuilt (weekly cron, or a release). This is intentional — see §7.
- **Not affiliated with Beeper / Automattic.** Independent wrapper, Apache-2.0.

---

## 4. Target users

| User | Fit |
|---|---|
| An autonomous agent / agent runtime that must read & send across many networks, running on a server with no human present | **Primary.** This is who beeperbox is for. |
| A developer wiring an MCP client (Claude Code, Cursor, Cline, Continue, [bareagent](https://github.com/hamr0/bareagent)) to messaging | **Primary.** Point the client at the MCP server. |
| A SaaS / multi-customer operator running many Beeper accounts | **Supported** via one-container-per-account on one VPS (density pattern in [`GUIDE.md`](GUIDE.md)). |
| A developer whose MCP client / agent runs on a laptop where Beeper Desktop is already open, and who wants beeperbox's opinionated verb surface (not Beeper's raw API) | **Supported** via **lite mode** (`npx beeperbox`) — same verbs, no container (§8). |
| A human who wants a nicer Beeper on their laptop | **Not the audience.** Use Beeper Desktop directly. |
| Someone who needs exactly one network | **Not the audience.** Use a network-native library. |

---

## 5. Architecture

### 5.1 Container internals

Built on `debian:12-slim` (Alpine is not viable — musl breaks Chromium). The entrypoint orchestrates a boot chain:

```
Xvfb (virtual display)
  → openbox (window manager)
    → x11vnc → noVNC/websockify  (:6080, first-run login UI)
    → Beeper Desktop (Electron, --no-sandbox)
      → raw HTTP API on 127.0.0.1:23373  (Beeper's own loopback bind)
        → socat forwarder: 0.0.0.0:23380 ⇄ 127.0.0.1:23373
    → MCP server (node /opt/mcp/server.js)  (:23375 HTTP transport)
```

- **AppImage extraction at build time.** The Beeper Desktop AppImage's squashfs payload is extracted directly with `unsquashfs -o <offset>` (the launcher stub is bypassed because it fails under QEMU during arm64 cross-builds). The image carries the extracted app, not a runtime FUSE mount.
- **Why socat exists.** Beeper Desktop binds its API to loopback only; a Docker published port DNATs to the container interface and can't reach a loopback-bound process. `socat` bridges loopback ⇄ `0.0.0.0:23380`, and `:23380` is what the host port maps to.
- **Multi-arch.** The Dockerfile reads buildx's `TARGETARCH` and pulls the matching Beeper AppImage (`linux/x64/stable` vs `linux/arm64/stable`). GHCR holds one multi-arch manifest per tag. No `linux/arm/v7` — Beeper publishes no 32-bit ARM build.

### 5.2 Ports

| Host port (default) | Purpose | Bound to | Env override |
|---|---|---|---|
| `6080` | noVNC web UI — **first-run login only** | `127.0.0.1` | `BEEPERBOX_NOVNC_PORT` |
| `23373` | Raw Beeper Desktop HTTP API (via socat `:23380`) | `127.0.0.1` | `BEEPERBOX_HOST_PORT` |
| `23375` | Opinionated 12-tool MCP server (HTTP transport) | `127.0.0.1` | `BEEPERBOX_MCP_PORT` |

All three publish to `127.0.0.1` by design. Remote access is a deliberate opt-in (SSH tunnel, Tailscale/Wireguard, or a TLS-terminating reverse proxy with auth) — never by dropping the loopback prefix. The container name is also env-overridable (`BEEPERBOX_CONTAINER_NAME`) so multiple instances can coexist on one host.

### 5.3 Configuration surface (env vars)

| Var | Default | Effect |
|---|---|---|
| `BEEPER_TOKEN` | unset | Bearer token minted in Beeper Desktop; authenticates raw-API and MCP calls upstream. |
| `BEEPERBOX_IMAGE_TAG` | `latest` | Which GHCR tag to run (`0.7.0`, `0.7`, `0`, `latest`, `previous`, `edge`, or a `@sha256:` digest). |
| `BEEPERBOX_HOST_PORT` / `_NOVNC_PORT` / `_MCP_PORT` | `23373` / `6080` / `23375` | Host-side port remapping for multi-instance hosts. |
| `BEEPERBOX_CONTAINER_NAME` | `beeperbox` | Container name, for running multiple instances. |
| `MCP_AUTH_TOKEN` | unset | When set, every MCP HTTP request must carry `Authorization: Bearer <token>` or get `401`. |
| `MCP_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1,[::1]` | Host/Origin allowlist (DNS-rebinding defense); set when a reverse proxy fronts a custom hostname. |
| `MCP_BIND_ADDR` | `127.0.0.1` (container image sets `0.0.0.0`) | Interface the MCP HTTP listener binds. Loopback by default — the safe default for **lite mode**, which has no Docker loopback publish in front of it (the `Host`/`Origin` allowlist alone is bypassable by a non-browser client that spoofs `Host`). The container image bakes in `0.0.0.0` because a Docker published port can't reach a loopback-bound process; there the loopback *publish* is the boundary. To expose lite mode deliberately: `0.0.0.0` **plus** `MCP_AUTH_TOKEN` plus a tunnel. |
| `MCP_MAX_BODY` | 1 MiB | Request body cap on the MCP HTTP transport; over-cap ⇒ `413`. |
| `BEEPERBOX_SENT_LEDGER` | `$XDG_CONFIG_HOME/beeperbox/sent-ledger.json` → `~/.config/beeperbox/sent-ledger.json` | Path to the echo-guard sent-message ledger. The per-user XDG default is one code path for both modes — `os.homedir()` is `/root` in the container (so it lands on the persisted config volume) and the real user's home in lite mode (so a non-root host process can actually write it; the old hardcoded `/root` default silently failed to persist on a normal host). Parent dir auto-created. Best-effort; a failed write degrades the `source` guard to in-memory for that run, never fails a send. |
| `BEEPERBOX_PREFLIGHT` / `_PREFLIGHT_TIMEOUT_MS` | `1` (on) / `5000` | Startup preflight: one bounded `/v1/accounts` probe on boot logs a clear reachable-and-token-accepted / unreachable-or-rejected verdict to stderr (matters most in lite mode, which has no Docker `HEALTHCHECK`). Best-effort and non-fatal — an unset token or down API never blocks boot. Set `BEEPERBOX_PREFLIGHT=0` to disable. |
| `BEEPERBOX_RESOLVE_RETRIES` / `_DELAY_MS` / `_TIMEOUT_MS` | `4` / `250` / `3000` | Echo-guard id resolution after a send: attempts to resolve `pendingMessageID` → final bridge id, delay between attempts, and per-attempt fetch timeout. Worst-case added send latency is bounded at `retries × (timeout + delay)`. Set retries `0` to disable resolution (falls back to text matching). |
| `BEEPERBOX_SUPERVISE` / `_SUPERVISE_INTERVAL` / `_SUPERVISE_API_GRACE` | `1` / `10` / `6` | Backend supervision: enable (`0` = old forward-signal-and-wait), seconds between checks, and consecutive API-down checks (after the API has been up once) before recycling beepertexts. The interval and grace fall back to the default when non-numeric or `0`. Supervision is on only when `BEEPERBOX_SUPERVISE` is empty or `1`; any other value, `true` included, turns it off. |
| `BEEPERBOX_ACCOUNT_CACHE_TTL_MS` | `60000` | TTL on the in-memory accountID → network map that chat normalizers use. Bounds how long a runtime account change (e.g. WhatsApp added via noVNC) can lag before chat verbs show its network label — without this the map was cached for the whole process life and an account-add stayed `network:"unknown"` until a restart. An **empty** `/v1/accounts` (the backend mid-sync after a restart/add) is never cached regardless, so the map self-heals the moment Beeper finishes syncing. Set `0` to disable caching (always read `/v1/accounts` live). |
| `VNC_PASSWORD` | unset | When set, the noVNC/x11vnc session requires a password (RFB security type *VNC auth*). |
| `BEEPER_VERSION` / `BEEPER_SHA256` | unset (build args) | Pin & hash-verify an exact Beeper AppImage for a reproducible build; CI always passes the version (for releases, `:edge` and PRs the newest gated Beeper, never below the floor: `:previous`'s Beeper, or `beeper-version.txt` if that can't be read), and unset (a manual build without the arg) ⇒ rolling download. |

---

## 6. Capabilities

### 6.1 Raw Beeper Desktop HTTP API

The full upstream `/v1/*` API, reachable on `:23373` with `Authorization: Bearer $BEEPER_TOKEN`. For callers that want everything Beeper exposes and don't need the agent-shaped surface. Read-only vs read-write scope is enforced **inside Beeper Desktop** via its "Allow sensitive actions" toggle at token-creation time — no beeperbox-side flag.

### 6.2 MCP server — the opinionated agent surface

A single-file, zero-dependency Node server wrapping the raw API. Two interchangeable transports in one process, selected at startup:

- **HTTP** (default, always on): JSON-RPC 2.0 over POST on `:23375`. For remote agents, cross-container setups, cloud runtimes.
- **stdio** (on demand): newline-delimited JSON-RPC over stdin/stdout (stdout reserved for protocol, logs to stderr), via `docker exec -i beeperbox node /opt/mcp/server.js --stdio` (here `beeperbox` is the default container name — use your `BEEPERBOX_CONTAINER_NAME` if you overrode it for a multi-instance host). For local MCP clients (Claude Code, Cursor, Cline, Continue, bareagent).

Both transports also run **standalone in lite mode** — `npx beeperbox` (HTTP) or `npx beeperbox --stdio` — against a Beeper Desktop the user supplies, with no container. It is the same file, so the tool surface and version are identical; a startup preflight (§5.3) replaces the container's healthcheck as the boot sanity check.

**The 12 tools:**

| Tool | What it does | Access |
|---|---|---|
| `list_accounts` | Which networks are connected (`network` slug + `network_label`) | read |
| `list_inbox` | Top recently active chats; note-to-self filtered out | read |
| `list_unread` | Like `list_inbox`, only chats with `unread_count > 0` or `marked_unread`; with `agent_name`, also chats unread for that agent | read |
| `poll_messages` | Passive cursor-based "what's new since I last looked?" feed (the watch primitive); restart-resumable, echo-guarded; marks nothing read in Beeper; keeps its own read pointer per chat (§11.2, §11.4) | read |
| `get_chat` | One chat by ID (`Chat` schema) | read |
| `read_chat` | Last N messages from a chat, oldest-first in page, each grounded with `chat_id`/`network` | read |
| `search_messages` | Full-text across all chats, at most 20 hits; hits resolve network metadata in one round-trip | read |
| `send_message` | Send text to a chat, optional `reply_to_message_id` + `client_tag`; returns `pendingMessageID` | write |
| `note_to_self` | Send to the agent's own note-to-self chat (auto-resolved, Beeper-native matrix), the dedicated command/control channel — excluded from inbox views | write |
| `react_to_message` | Add an emoji reaction (unicode, shortcode, or custom key) | write |
| `archive_chat` | Archive/unarchive (stands in for mark-as-read, which Beeper exposes no endpoint for) | write |
| `download_asset` | Fetch a message attachment's bytes (base64) by `src_url` or `chat_id`+`message_id`; capped at `BEEPERBOX_MAX_ASSET_BYTES` | read |

**Two normalized schemas** the LLM learns once and reuses everywhere:

```
Chat:    { id, title, network, network_label, is_group, is_note_to_self, last_message_at, unread_count, marked_unread }
         (+ agent_unread_count, agent_unread_capped on get_chat / list_unread when agent_name is passed)
Message: { id, chat_id, network, network_label, sender{id,name,is_self}, text, type, attachments[], timestamp, reply_to, reactions[], source, client_tag }
```

Every chat and message carries both `network` (machine slug: `whatsapp`, `telegram`, …) and `network_label` (human: `"WhatsApp"`, …), normalized off `/v1/accounts` with chat-bridge-ID parsing as fallback. The **note-to-self vs inbox split** is a core design invariant: the agent's command channel must never pollute customer conversations, and customer inbox views must never surface the agent's own notes.

**`poll_messages` — the watch primitive.** A passive, cursor-based new-messages-since feed so integrators stop reinventing the seed/poll/dedup loop against the raw API. It never marks anything read in Beeper, archives or sends. The first call seeds "from now" (with an `agent_name` that another call, `read_chat` say, already used, it can return messages instead); later calls return what is new since the opaque cursor the caller persists (restart-resumable), and passing that cursor back confirms its batch. It follows and saves a read pointer per chat on Beeper's own cursors: the agent's with `agent_name` (§11.2), else one under a generated name carried in the cursor (§11.4). This is *ability, not policy* — beeperbox provides the mechanism; poll interval and "handled" state stay with the caller. It does **not** make beeperbox a streaming system (§3) — it's a better-shaped poll, not a push subscription.

**`source` echo-guard.** On one Beeper account, both the owner's own typed messages and the agent's API replies are `sender.is_self === true`, so `is_self` can't stop an agent from answering its own sends. Every `Message` therefore carries `source` (`"api"` if *this* beeperbox sent it via `send_message`/`note_to_self`, else `"external"`) plus an echoed `client_tag`. The send tools record what they send to a ledger persisted in the config volume (`BEEPERBOX_SENT_LEDGER`); read-back tags the match. Match is best-effort and **unverified against a live account** (the standing CI-gate limitation); documented conservatively so a human re-typing identical text is never mis-tagged.

**`send_message` `keep_unread` and agent unread positions.** A send marks the chat read in Beeper; `keep_unread:true` re-flags it unread afterwards (#48). Beeper can only re-flag the whole chat: the read marker moves forward only and the `messageID` on `/unread` is ignored, so the exact unread divider cannot be restored. Separately, and only if a call passes `agent_name`, the agent keeps its own read pointer per chat, independent of the human's (§11.1).

### 6.3 Operational properties

- **One-time login, persistent state.** Named volume holds login + bridge state; survives restart/rebuild/reboot. Bridges configured on an existing Beeper account (e.g. on a phone) inherit automatically — bridge state lives on Beeper's servers.
- **Healthcheck.** Docker `HEALTHCHECK` probes the API through the same socat path external clients use, so a crashed API *or* forwarder marks the container unhealthy. Paired with `restart: unless-stopped`.
- **Supervised backend.** The entrypoint supervises the MCP server and beepertexts. It relaunches either one if it exits (within about 10s). It recycles beepertexts if the API (`:23373`) stays down after having been up (about 1 min when it errors or refuses, about 2 min when it hangs). That closes the "half-dead" failure, where the launcher lingers after its API process crashes, the MCP layer keeps answering, and every tool call fails. It never recycles before the API has answered once since the container started, so a Beeper whose API is off is left alone. Tunable via `BEEPERBOX_SUPERVISE*` env. Not covered: an MCP server that hangs without exiting, and an API that hangs from the start and has never answered; both need a manual `docker restart`. The healthcheck surfaces a dead backend; it does not look at MCP.
- **Clean shutdown.** The entrypoint traps SIGTERM/SIGINT and forwards to Beeper Desktop, waiting for full reap so matrix sync / sqlite checkpoint flush before exit (no partial writes on `docker stop`).
- **Restart-survivable display.** `docker restart` preserves the container's writable layer, so the entrypoint clears the stale Xvfb lock (`/tmp/.X99-lock`, `/tmp/.X11-unix/X99`) before starting Xvfb — otherwise the surviving lock makes Xvfb half-initialize `:99` and segfault, wedging the stack until a full recreate. `docker restart` (the natural op after a config change) now recovers cleanly.
- **Multi-instance density.** Env-overridable ports + container name let many single-tenant instances share one VPS (density guidance in [`GUIDE.md`](GUIDE.md)).

---

## 7. Security model

beeperbox is a single-tenant container that holds a credential (`BEEPER_TOKEN`) granting read/send across every connected network. The threat model treats that token, and the noVNC session that can mint it, as the crown jewels.

**Baseline (since v0.1.0):** all published ports bind `127.0.0.1`. On a public-IP VPS this is the difference between "reachable only from the host" and "open to the internet."

**v0.5.0 hardening** — the full audit punchlist (3 HIGH + actionable MEDIUM/LOW). All additions are opt-in and back-compatible, with one called-out exception (always-on Host/Origin validation):

- **MCP bearer auth (opt-in)** — `MCP_AUTH_TOKEN`; unset keeps the transport open (back-compat) and relies on the loopback publish.
- **DNS-rebinding / cross-origin defense (always on)** — `Host` and `Origin` validated against a loopback allowlist (`MCP_ALLOWED_HOSTS`); non-match ⇒ `403`. Native clients (no `Origin`, loopback `Host`) are unaffected; reverse-proxy deployments set the allowlist.
- **Request body cap** — `MCP_MAX_BODY` (1 MiB) ⇒ `413`, closing an unbounded-buffer memory-exhaustion vector.
- **VNC password (opt-in)** — `VNC_PASSWORD` switches x11vnc from RFB *None* to *VNC auth*, gating GUI takeover on `:6080`.
- **Privilege-escalation hardening** — `security_opt: [no-new-privileges:true]`, shrinking the blast radius of Beeper running as root with `--no-sandbox`.
- **Reproducible/verified builds (opt-in)** — `BEEPER_VERSION` + `BEEPER_SHA256` pin and hash-check the AppImage; releases, `:edge` and PR builds build the newest Beeper that passed the gates (never below the floor, see below); `:next` tracks the newest stable; a manual build without `BEEPER_VERSION` uses the rolling download.

**v0.7.0 hardening** — alongside `download_asset` (see CHANGELOG):

- **`download_asset` src_url confinement (defense-in-depth)** — the tool proxies Beeper's `serve` endpoint, which accepts `file://` paths. Beeper independently restricts these (`403` outside its media dir, `400` for a non-`mxc`/`localmxc`/`file` scheme — confirmed live), but `download_asset` is the network-reachable MCP surface and does not rely on that undocumented upstream guard: it allows `mxc://` / `localmxc://`, allows `file://` only inside the media cache (`BEEPERBOX_ASSET_FILE_ROOT`), and refuses any other path, scheme, URL host, or encoded-`../` traversal **before** the fetch — for both a caller-supplied and a message-resolved `src_url`. Not a patched live exploit; a second in-repo boundary that survives an upstream regression.

**Load-bearing decisions (do not relitigate without changing this doc):**

- **In-*container* listeners bind `0.0.0.0` on purpose; *lite mode* binds loopback.** A loopback bind inside the container is unreachable through a Docker published port, so the container binds `0.0.0.0` and its defense is the loopback *publish* (+ auth + Host/Origin). **Lite mode has no Docker publish in front of it**, so binding `0.0.0.0` would put the full tool surface on the LAN, reachable unauthenticated by any non-browser client that spoofs the `Host` header past the allowlist (demonstrated, not theoretical). Lite mode therefore binds `127.0.0.1` by default (`MCP_BIND_ADDR`); the container image overrides it to `0.0.0.0` via ENV. The bind is the boundary where there's no publish; the publish is the boundary where there is one.
- **Releases, `:edge` and PR builds build the newest Beeper that passed the gates, never below the floor.** The floor is the Beeper in the GHCR `:previous` image; `beeper-version.txt` is used only when that can't be read or is unlabelled. `:next` tracks the newest stable Beeper; once it passes the gates `beeper-next.yml` dispatches `release.yml`, whose `prepare` picks the highest `next-beeper-*` tag when it is >= the floor. No commit or PR is needed to promote. Only a manual build without `--build-arg BEEPER_VERSION` still uses the rolling download.

**Accepted residuals (documented, auditable, not bugs):**

- The default AppImage download is TLS-authenticated only — Beeper publishes no independent signature/checksum. Use `BEEPER_VERSION` + `BEEPER_SHA256` when integrity guarantees are required.
- The MCP `-32001` error passes the upstream Beeper body verbatim *by design* — it helps the agent self-correct, the consumer is the agent (not a browser), and the token is never echoed.
- Beeper Desktop runs as root with `--no-sandbox`; a full non-root + Chromium-sandbox rebuild was rejected as too fragile for a single-tenant container that already trusts Beeper Desktop. `no-new-privileges` is the chosen mitigation.

---

## 8. Distribution & release model

**Pull, don't build.** The default path is `curl -LO …/docker-compose.yml && docker compose up -d`, which pulls the pre-built multi-arch image. `build:` is dev-only (`docker-compose.dev.yml` overlay) for hacking on the image or air-gapped installs.

**GHCR tags:**

| Tag | Meaning |
|---|---|
| `:X.Y.Z` | exact release (rebuilt by weekly cron only while it's the newest — *not* immutable; pin a `@sha256:` digest for bit-exact) |
| `:X.Y` / `:X` | rolling within a minor / major (`:0` today) |
| `:latest` | newest gated release; rebuilt weekly on the newest Beeper that passed the gates (the highest `next-beeper-*` tag), never below `:previous`'s Beeper (fallback: `beeper-version.txt` from the release ref) |
| `:previous` | the prior `:latest`, rolled only when the code or Beeper version changed — instant rollback of beeperbox via `BEEPERBOX_IMAGE_TAG=previous` (not of Beeper's data: a newer Beeper upgrades the volume's database; back it up first, see README) |
| `:edge` | every push to `master` (at the newest Beeper that passed the gates); **ungated, may break** |
| `:next` / `:next-beeper-<ver>` | master built with the newest stable Beeper, published only after the amd64 + arm64 gates pass (`beeper-next.yml`), which then dispatches a release that promotes that Beeper to `:latest` |

**CI-gated releases with rollback (safe rolling releases).** The release pipeline is `prepare → verify → publish`:

- `verify` builds the image and runs the shared guard scripts (`scripts/mcp-guard-check.sh` — MCP tool contract + `200`/`403`/`413`/`401` matrix; `scripts/first-paint-check.sh` + `vnc-paint-probe.py` (both probes share the handshake in `rfb.py`) — fresh-profile first-window render check over VNC; `scripts/vnc-auth-check.sh` + `vnc-auth-probe.py` — RFB security-type probe; `scripts/supervision-check.sh` — a killed MCP server and a hung Beeper are recovered, and `docker stop` exits 0) against it. A second job, `verify-arm64`, builds the arm64 image natively and runs the first-paint check only.
- `publish` runs **only if `verify` and `verify-arm64` are green**. It first rolls the current `:latest` → `:previous` (server-side manifest copy, no rebuild) **only if the Beeper version or revision labels differ** from what is being published (a missing label counts as changed), then builds & pushes the multi-arch tags. A failed gate **skips publish** (last-known-good `:latest` stays live) and flags the run: a step summary, plus a `release-gate-failed` GitHub issue assigned to the owner (repeat failures comment on the open one).
- The guard scripts are the **single source of truth** shared by the PR workflows (`mcp-test`, `vnc-test`) and the release gate, so "what the PR tests" and "what blocks a release" cannot drift. The gate sources scripts from the **latest workflow ref** (not the release ref), so the weekly rebuild of an older tag that predates the scripts still runs current checks.

**Why not Watchtower / in-place auto-update?** Rejected as a default: a stateful, login-bearing app + the `docker.sock` attack surface, with no auto-rollback, outweighs the convenience. CI-gated publish + `:previous` is the chosen substitute.

**Lite mode — the npm channel.** Alongside the Docker image, `mcp/server.js` publishes to npm as **`beeperbox`** (a zero-dependency package whose only `bin` is `beeperbox`), so the supported lite-mode install is `BEEPER_TOKEN=… npx beeperbox` (HTTP) or `npx beeperbox --stdio`. The npm `version` is the single source of truth — `serverInfo.version` reads it, and the container `COPY`s the same `package.json` into the image, so the two channels cannot report different versions (asserted by a unit test). Publishing runs from a dedicated **`.github/workflows/publish.yml`** (the hamr0 canonical publish workflow) using **npm trusted publishing over OIDC — no `NPM_TOKEN` secret**: manual `workflow_dispatch`, idempotent (skips a version already on the registry), and it asserts the published end-state rather than trusting npm's exit code. It is separate from the GHCR `release.yml` (npm versions are immutable, so it must not re-fire on the weekly image rebuild). The one-time **name reservation** is a manual first `npm publish` from `mcp/` with a token (trusted publishing can only be configured on a package that already exists); every publish thereafter goes through the OIDC workflow. This is *packaging a second consumption path for an existing audience*, not a new product surface — it reverses the earlier "not an npm package" stance (§3) precisely because that audience now exists.

---

## 9. Versioning policy

[Semantic Versioning 2.0.0](https://semver.org/), scoped to what's *inside* the container (not how you get it). `MAJOR` is held at `0` until the MCP tool set, HTTP API surface, and default ports are declared stable.

- **MAJOR** (`X.0.0`) — breaking change to the runtime contract (removed tool, renamed `Chat`/`Message` field, reassigned default port). `1.0.0` is an explicit "we commit to this API" event.
- **MINOR** (`0.X.0`) — new runtime behavior: new tool, endpoint, transport, schema field, or architecture (e.g. arm64). May carry breaking changes while `MAJOR == 0` (semver §4) — called out loudly when it happens.
- **PATCH** (`0.0.X`) — bug fixes, docs, packaging, release-workflow/build tweaks. The image digest may differ, but an agent on the HTTP/MCP surface can't tell two PATCH releases apart except for fixed bugs.

---

## 10. Release history (grounding)

| Version | Date | Headline |
|---|---|---|
| 0.1.0 | 2026-04-13 | POC: headless Beeper Desktop in Debian 12, noVNC login, persistent local HTTP API, loopback-bound ports. |
| 0.2.0 | 2026-04-13 | MCP server: 10 tools, 2 normalized schemas, HTTP + stdio transports. Default API port `23374`→`23373`. |
| 0.2.1 | 2026-04-13 | Docs: read-only vs read-write tokens, multi-instance-per-VPS pattern. |
| 0.3.0 | 2026-04-13 | Multi-arch image (`linux/amd64` + `linux/arm64`). *(Superseded by 0.3.1.)* |
| 0.3.1 | 2026-04-13 | Fix arm64 cross-build: extract squashfs directly, bypass AppImage launcher. |
| 0.3.2 | 2026-04-14 | Pull-by-default from GHCR; `:edge` from master; weekly rebuild cron. |
| 0.3.3 | 2026-05-13 | Fix black-VNC-on-boot (GPU) and IPv6-socat first-install bugs. |
| 0.4.0 | 2026-05-18 | Deterministic `note_to_self` routing (off third-party saved-messages); clean SIGTERM shutdown; MCP smoke probe. |
| 0.5.0 | 2026-05-24 | Security hardening: MCP auth + Host/Origin + body cap, VNC password, `no-new-privileges`, opt-in pinned builds. |
| 0.5.1 | 2026-05-25 | CI-gated releases + `:previous` rollback; shared guard scripts as single source of truth. |
| 0.6.0 | 2026-06-15 | `poll_messages` watch primitive + exact-id echo-guard (`source`/`client_tag`); supervised backend + restart-survivable display. |
| 0.7.0 | 2026-06-16 | Attachment reach: `attachments[]` on every `Message` + `download_asset` tool (bytes as base64 via `/v1/assets/serve`, byte-capped, src_url-confined). |
| 0.8.0 | 2026-06-16 | Lite mode: `npx beeperbox` (npm package) against a local Beeper Desktop + startup preflight; sent-ledger per-user XDG path fix; lite mode binds loopback by default (`MCP_BIND_ADDR`, security). |
| 0.8.1 | 2026-06-17 | Docs only: READMEs current with v0.6 → v0.8 (12-verb map, two run modes, npm-page README reshaped). |
| 0.9.0 | 2026-06-20 | Account-sync resilience: TTL-bound account map (empty never cached), `list_accounts` surfaces backend `status`, zero-account stderr warning. |
| 0.9.1 | 2026-09-30 | Fix blank first paint on Beeper 4.3.123 (`--use-angle=swiftshader`) + first-paint release/PR gate (amd64 + arm64); `npm@11` publish pin. |
| 0.9.2 | 2026-09-30 | Release pipeline: pinned Beeper version, gated `:next` channel, stronger release gates, failure issues. |
| 0.9.3 | 2026-11-23 | Docs only (npm README). |
| 0.9.4 | 2026-11-24 | `poll_messages` seed no longer redelivers existing messages. |
| 0.10.0 | 2026-11-24 | Opt-in outbound webhook (#41); `gaps` signal in `poll_messages`. |
| 0.10.1 | 2026-11-25 | Docs only (README compacted). |
| 0.10.2 | 2026-11-25 | `:latest` follows the newest gated Beeper, `:previous` rolls only on change; webhook diagnostics. |
| 0.11.0 | 2026-12-02 | `keep_unread` on `send_message`; the agent's own unread count (#48). |
| 0.12.0 | 2026-12-25 | Agent read state is opt-in (`agent_name`) and uses Beeper's cursors; `keep_unread` fix for merged chats. |
| 0.13.0 | 2026-12-26 | One read pointer per member of a merged chat (#48); all polls and the webhook use Beeper's cursors; `gaps` removed; webhook default 20 s. |
| 0.14.0 | 2026-12-29 | `reactions` on every message and `reply_to` fixed (#58, #59); a dead MCP server and a hung Beeper are recovered; `null` request crash and shutdown fixes. |

---

## 11. Roadmap / open items

Nothing is committed; beeperbox is feature-driven by real usage. Delivered from this list once a real user asked:

- **Lite mode — `npx beeperbox` against a local Beeper Desktop** *(shipped 0.8.0)* — multis's laptop users already run Beeper Desktop and wanted beeperbox's verb surface without the whole container. Lite mode makes the standalone `mcp/server.js` a first-class, supported path: an npm package + `bin`, a startup preflight (replacing the container's healthcheck), and a one-fix bug — the echo-guard sent-ledger defaulted to a container-only `/root` path that silently failed to persist on a normal host, now a per-user XDG path. Same verb server, no new verbs; it reverses two §3 non-goals (the npm one, and "not for local-Beeper humans"), updated above because the audience materialized. Validated live against a real Beeper account on the host: the full send → restart → poll echo-guard round-trip (over HTTP) reads back `source:"api"` from the reloaded per-user ledger; the installed `npx` bin and the stdio transport were each separately exercised against the live account (real `list_accounts` + preflight). A `/security` pass on the change found and fixed the lite-mode `0.0.0.0`-bind exposure (loopback by default; see §5.3 / §7).
- **Attachment reach — `attachments[]` + `download_asset`** *(shipped 0.7.0)* — multis needed to index files customers and the admin send (e.g. a PDF → FAQ). A normalized `Message` now surfaces each attachment's `src_url`, and `download_asset` returns the bytes (base64) through beeperbox's own `:23375` — so an MCP-only / remote deployment that doesn't publish the raw Beeper API on `:23373` can still read files. Boundary-correct: it proxies `GET /v1/assets/serve`, byte-capped to keep the JSON-RPC result bounded; it does not turn beeperbox into a file store.
- **`poll_messages` watch primitive + `source` echo-guard** *(shipped 0.6.0)* — the first consumer-driven feature. [multis](https://github.com/hamr0/multis) was hand-rolling seed/poll/dedup against the raw API; beeperbox now exposes the cursor-based new-messages primitive and a send-origin marker natively. Boundary-correct: it adds the *ability* to watch, not a *policy* about when to poll, and it does not make beeperbox a streaming system (§3) — it's a better-shaped poll.

### 11.1 Built: unread via Beeper's per-chat cursor and per-agent bookmarks (v0.12.0)

**Problem.** v0.11.0 stores the agent's unread position as a `sortKey` and compares sortKeys itself. Ranges differ per network (live: LinkedIn ~1e4–6e4, Matrix up to ~9e8, WhatsApp ~4.6e11), so a merged chat cannot hold one position, and every fix built on that (a position per member chat, fetching each member's newest message, timeouts on those fetches) was reverted on `fix/merged-unread`. Michael's #48 re-test bugs are open again. The count also asks `/messages` for 50, which Beeper ignores (~20 per page), so counts above one page come out too low.

**Design: use what Beeper already produces.** Every `/v1/chats/{id}/messages` page carries an opaque `newestCursor` / `oldestCursor`, and `?cursor=<c>&direction=after` returns that chat's messages after it. beeperbox compares nothing itself.
```
bookmark(agent_name, chat) = { cursor: Beeper-issued cursor, ids: message ids already read at/after it }
unread     = GET /messages?cursor=<bookmark.cursor>&direction=after (paged)
             → messages whose id is not in bookmark.ids, not sent by us, not hidden (reactions)
read_chat  = bookmark ← { cursor: oldestCursor of the newest page, ids: every id on that page }
             (marks the chat read up to its newest message, as v0.11.0 did, whatever the limit)
send       = bookmark unchanged (our own messages never count)
no bookmark yet = Beeper's unreadCount (no request, never capped, nothing stored)
```
- **Opt-in, per agent.** Optional `agent_name` argument on `list_unread`, `get_chat` and `read_chat`, no default: without it (or empty) there are no agent fields, no bookmark reads or writes and no extra requests, and `list_unread` filters on Beeper's `unreadCount` / `isMarkedUnread` only. Each agent's bookmarks are its own; nothing moves another agent's.
- **Ties.** WhatsApp keys are the server timestamp in seconds, so messages in the same second share a key and `after` is strictly greater-than. Bookmarking one cursor behind, plus the ids already read, keeps a same-second message from being skipped.
- **Cursor safety.** Beeper answers a garbage cursor or another chat's cursor with HTTP 200 and empty or unrelated history. Bookmarks are stored under their chat, and only cursors Beeper issued for that chat are used. An empty `after` page has `newestCursor: null`; the bookmark is kept.
- **Bounded count.** The `after` paging stops at 100 items; more sets `agent_unread_capped: true` (same meaning as v0.11.0: the count is a lower bound).
- **Before the agent has a pointer for the chat** (set by `read_chat` or a first `poll_messages`, §11.2). The count is Beeper's `unreadCount`, so it follows the human reading. There is no seeding from `lastReadMessageSortKey`; messages from before the agent's first use never count (§11.2).
- **Cheap path.** In `list_unread`, a chat whose latest-message preview id is already in the bookmark's ids counts 0 with no request. Every other bookmarked chat costs a request per count. Limit: Beeper's preview can lag behind the actual messages (seen in 2 of 100 live chats), so `list_unread` can count 0 while something newer exists; `get_chat` does not take this shortcut.
- **Merged chats** use the merged chat's own cursor. Wrong: it loses messages. Replaced by one pointer per member chat (§11.3).
- **Storage.** The bookmarks file replaces `agent-positions.json`; the v0.11.0 file is moved aside, not converted.

**Proven live (2026-12-24/25, POCs in the session scratchpad, every check with a control that can fail).** Exact set after a cursor: 10/10 (BotFather). Multi-page after an old cursor: 16/16 across Telegram, LinkedIn, WhatsApp, Matrix, plus 48 WhatsApp tie checks. Arrival order: a Telegram reply stamped earlier than our `/help` is still ordered after it (4/4). Cursor reuse after 12 min: 5/5. Cursor survives a container restart: 2 chats, exact. Late WhatsApp: a message typed with the phone offline was stamped on reconnect and returned after the bookmark.

**Not proven.** Merged chats (none on this account: Michael tests after release). A late message from another person's offline phone (same server-stamp mechanism, not observed). Cursor age beyond ~13 min across days. Discord beyond one page.

**Out of scope.** Reset or roll back a bookmark; any new tool; hiding member chats from `list_inbox`; Telegram's 8 vs 20.

**Modules.** 1 bookmark store + `agent_name` · 2 `get_chat` / `list_unread` count via the cursor (old sortKey position code deleted) · 3 `read_chat` sets the bookmark, `send_message` stops moving it · 4 docs, CHANGELOG, release v0.12.0 (MINOR: new optional argument and changed runtime behaviour: a send no longer moves the agent's pointer, and agent read state is opt-in).

### 11.2 Built with `agent_name`: `poll_messages` and the webhook on the same agent pointer (v0.12.0)

**Problem.** `poll_messages` keeps its own marker, one timestamp for every chat (`{ts, ids}`), and decides what is new by comparing times. Beeper's order inside a chat is not timestamp order (live: 25 inversions across 10 of 100 chats), so two bugs follow, both proven with a stub: a message stamped earlier than the marker is never delivered, and paging stops at the first out-of-order older message, which strands newer ones without a `gaps` entry. The webhook runs the same code. §11.1 already solved "what is new for this agent in this chat" with Beeper's own cursor; `poll_messages` asks the same question.

**Design: one pointer per agent per chat, used by everything.** No second store, no timestamp comparison.

| Call | Use of the agent's pointer |
|---|---|
| `list_unread` / `get_chat` | count what is after it |
| `read_chat` | return one chat's recent history, move it |
| `poll_messages` | return what is after it, across chats, then move it |
| webhook | `poll_messages` pushed to a URL, as an agent of its own |

- **`read_chat` and `poll_messages` stay two tools.** `read_chat` returns a conversation including messages already read (context for a reply); `poll_messages` returns only what is new, anywhere. They share the fetch and the pointer code.
- **Delivery is confirmed, not assumed.** Handing messages over does not move the pointer: an agent that crashes before handling them must get them again. It moves when the agent comes back for the next batch, and for the webhook on a 2xx. Both work this way today.
- **Never marks anything read in Beeper**, and never moves another agent's pointer.

- **An agent behaves like a device (decided 2026-12-25).** Beeper loads old history late (POC: 465 messages from 2017-2024 appeared behind the pointer about a second after a first read) and its cursor reports it as new. That is normal: a new device shows history without announcing it. So each agent has one start moment, `since`, set on its first use. A message stamped before `since` is history: `read_chat` returns it, but it is never counted or delivered as new. An existing agent carries on from its pointers, however long it was away. One rule, in the one function that answers "what is new for this agent in this chat", used by the count and by `poll_messages`.
- **Every poll asks every listed chat.** One chat-list request, then `after` the pointer for each of the first 100 chats. No "which chat changed" signal: the chat list's preview and `lastActivity` can be behind.
- **The returned `cursor` is the confirmation.** It carries the agent's name and, only for chats in this batch, the delivered ids. Passing it back marks those ids read. Ids are only added, so an old cursor rewinds nothing. The server keeps no pending batch. If the agent's saved state is gone, its cursor is refused: starting over would silently skip what arrived meanwhile.

**POC results (2026-12-25, read-only, live).**
- Asking 100 chats: 433 ms one at a time, 304 ms at 4 in parallel, warm. Cold start after a restart: not measured.
- Starting pointer from the newest page: `after` returned exactly the messages that appeared in 560 of 560 chats; control, one message older, returned one more in 448 of 448. The only arrivals were old history.
- `preview.sortKey` is not a safe starting pointer: behind in 12 of 1367 chats.
- **Not proven:** real new messages (none arrived in 25 minutes), chats entering the first 100, merged chats. Existing cursors were tested on a stub only.

**Module 1 live (2026-12-25, two `/help` to BotFather).** Every message and reply once, including across a restart; an unconfirmed batch came again; a reply stamped earlier than our own message was delivered; two agents independent. Cost: 101 to 102 requests, 0.56 to 0.84 s per poll, idle or not. The timestamp path makes only a few requests when idle.

**First look.** A chat without a cursor is read newest-first until a whole page is older than `since`, and the far end of that walk is saved as the pointer at once, also when there is something new. Later polls only go forward from it. A brand-new chat has nothing older to point at: its pointer is its oldest message, saved once that one is confirmed.

**Known gap.** If Beeper loads one page (20 to 25 messages) or more of old history on top of a new message before that first look (or before a brand-new chat has its pointer), that message is missed. Found by the randomized test, which now leaves this case out; a `todo` test reproduces it. Not seen on real Beeper.

**Accepted.** A late message stamped before the agent's `since` is treated as history. A chat outside the first 100 is seen once a new message brings it into the list. With `agent_name` it then delivers everything since the agent's pointer there, or since its first use, like a device that was away. Without a name it delivered only what is newer than the last poll (v0.12.0; since v0.13.0 it works as with `agent_name`, §11.4). If the saved state is lost and another call with that name runs before the next poll, what arrived in between is skipped without an error.

**Out of scope.** Beeper's WebSocket (`/v1/ws`) as the source of messages: its docs say delivery is at-most-once with no replay after a disconnect. The POC may use it to check answers. Also out: a new tool, marking anything read in Beeper, resetting a pointer to a date.

**Modules.** 1 `since` + `poll_messages` with `agent_name` on the pointer (built, opt-in, v0.12.0). The rest is in §11.4, after §11.3. One poll takes 1.44 s on a Raspberry Pi (Michael, 2026-12-25).

### 11.3 Built: one agent pointer per member of a merged chat (v0.13.0)

**Problem.** v0.12.0 saves one pointer on the merged chat and uses Beeper's cursor for it as if it were a normal chat's. For a merged chat Beeper returns the same value as `oldestCursor` and `newestCursor`: one position per member for each direction, and `after` reads the newest half. Saving `oldestCursor` at first look therefore skips what is new. Reproduced on 2026-12-26 with Beeper 4.3.448's own merged paging code behind a fake API, against the released server; a normal chat passed the first two as control:

| Case | Merged chat |
|---|---|
| First batch not confirmed (agent crashed) | lost |
| 5 new at first look, `limit: 2` | 2 delivered, 3 lost |
| Two chats the agent has read get merged | old messages delivered again |
| Unmerged after being read as merged | those messages delivered again |

**How Beeper does it** (API spec and app code, 4.3.448). A merged chat has no read pointer. Each member keeps its own, the unread count is the sum of the members, and the app marks read per member. `GET /v1/chats` lists the merged chat and leaves its members out. Since 4.3.104 the merged chat carries `merge.chatIDs` and each member `mergedIntoChatID`.

**Design.** The agent's pointer is stored under member ids, never under a merged chat's id.

| Call on a merged chat | Effect |
|---|---|
| count (`list_unread`, `get_chat`) | sum over the members |
| `read_chat` | moves every member's pointer |
| `poll_messages` | asks each member after its own pointer; the confirmation names members |

- A send returns the member it went through. Reading that member moves its pointer, so the merged chat's count follows. No change to `send_message`.
- A member that is not on this device (Beeper answers 404) is skipped, as Beeper does.
- A chat without `merge` (including Beeper before 4.3.104) works as in v0.12.0. Only merged chats cost extra requests, one per member.
- A pointer saved on a merged chat by v0.12.0 is not converted. Cost: messages since the agent's first use can arrive once more.

**Not proven.** A real merged chat (none on this account: Michael tests after release). `keep_unread` on a merged chat with real unread messages and no flag (asked in #48).

**Out of scope.** `list_inbox` beyond 100 chats; choosing which member a send goes through.

**Modules.** 1 pointers per member (built) · 2 merged chats visible in the `Chat` schema as `merged_chat_ids` and `merged_into_chat_id` and messages carrying their member's own network (built) · then §11.4, which would otherwise bring this bug to callers without `agent_name` and to the webhook.

### 11.4 Built: callers without `agent_name` and the webhook on the pointer (v0.13.0)

Replaces §11.2 modules 2 to 4. multis polls without `agent_name`, and so does the webhook, so both move together.

**Cost decides the interval, not the design.** Measured on 2026-12-26 on the desktop container, polling every 3 s, as a share of one core: no polling 16%, today's method 22% (2 requests per poll), the pointer 41% (101 requests per poll). At 20 s the pointer should add about 4%, less than today's method at 3 s. A wait of up to 20 s is fine for a chat reply (decided 2026-12-26). So every listed chat is still asked on every poll; skipping quiet chats was considered and dropped.

- **Default 20 s.** `BEEPERBOX_WEBHOOK_INTERVAL_MS` defaults to 20000 (was 10000), floor still 1000. For `poll_messages` the docs suggest 20 s. beeperbox enforces nothing: a shorter interval is the consumer's choice and cost. The CHANGELOG says so, because existing consumers that poll every few seconds will pay more.
- **A call without `agent_name` gets a generated name,** carried inside the cursor. The caller sees no change: first call seeds from now and returns no messages, later calls return what is new.
- **Such a cursor is never refused.** multis logs a poll error once and then retries the same cursor forever, so a refusal would stop it until someone deletes its cursor file. The cursor therefore also carries `ts`, the stamp of the newest message delivered so far (at the seed: now). If the saved state is gone, it is rebuilt from the cursor: everything stamped at or after `ts` is new, except the ids the cursor confirms. This can miss a message stamped before `ts` that was not delivered yet (it arrives late, its chat was in `failed_chats`, or it was beyond the first fetch of a chat with more than 100 waiting), but only after a loss of state.
- **Old `{ts, ids}` cursors take the same route:** `ts` and `ids` start the state. Nothing to do for the caller. Each one gets its own state, because two consumers that are caught up hold the same old cursor; so the first poll with it always returns a new cursor.
- **Nothing delivered, same cursor.** An idle poll returns the cursor it was given, so consumers and the webhook write nothing.
- **Cleanup.** State of a generated name unused for 30 days is deleted (about 20 KB each). Its cursor still works, by the rule above. Named agents are never deleted, and with `agent_name` a cursor whose state is lost is still refused (decided for v0.12.0).
- **Failed chats are reported.** `failed_chats` lists chats Beeper could not return; if none could be read, the poll errors.
- **State files are shared between processes.** The HTTP server and a `--stdio` process read a file again when the other changed it, so the webhook recognises sends made over stdio and neither erases the other's pointers. No lock (decided 2026-12-26): under constant writes from both sides, about every 20 ms, 3% of sends and 6% of pointers were lost; an idle poll writes nothing.
- **No way back without a loss.** v0.12.0 cannot read the new cursors: a consumer has to drop its cursor and start from now, and the webhook moves its state aside.
- **The timestamp code is deleted,** with `gaps` and `possible_gap`, which cannot occur any more.

**Go/no-go, passed 2026-12-26.** Cursors and `webhook-state.json` written by the real v0.12.0 code, one with a pending batch, carried over: 6 runs of 36 messages, none lost or repeated. 31, 150 and 320 new messages in one chat all arrived once, in order. At 20 s the container used 20.4% of a core, between 18.3% and 21.7% idle. Live with BotFather, from a v0.12.0 cursor: message and reply once each, also after the state file was deleted, and the reply was stamped earlier than the message.

**Not proven.** A real merged chat; a run over days; the two processes against real Beeper. The known gap of §11.2 (old history loading on top of a new message before the first look) now also applies without `agent_name`.

**Modules.** 1 callers without `agent_name` and the webhook (built) · 2 shared state files, `failed_chats` (built) · 3 nits, CHANGELOG, release.

Candidates discussed, not built:

- **Renovate/Dependabot** to bump the pinned Beeper digest via tested PRs.
- **Louder failure alerts** (e.g. Slack) beyond the default GitHub Actions email on a failed release gate.
- **A live-Beeper normalizer test** — would catch Beeper API-shape drift breaking the normalizers, which the standalone CI gate cannot. Needs a real account; impractical in CI today. `:previous` is the current safety net for this class of failure.
- Otherwise: *whatever the first real user issue asks for.*

---

## 12. Known limitations

- Image ~1.9 GB per arch, idle RAM ~500–600 MB (Electron + Chromium); Alpine/musl is not a drop-in base.
- No 32-bit ARM (`linux/arm/v7`) — Beeper publishes no such build.
- Single Beeper account per container (see §3, multi-tenant).
- No streaming/push — request/response only; agents poll.
- Beeper Desktop syncs ~20 most-recently-active chats by default; older chats need pinning or search.
- The CI release gate runs the MCP server **standalone (no live Beeper account)** — it catches build/startup/guard regressions but **not** Beeper API-shape drift breaking the normalizers. `:edge` is ungated by design.

---

## 13. References

- [Beeper Desktop](https://www.beeper.com/) — the upstream app this containerizes
- [Beeper Desktop API](https://developers.beeper.com/) — official API reference
- [`GUIDE.md`](GUIDE.md) — operator walkthrough (login, tokens, multi-instance, troubleshooting)
- [`../beeperbox.context.md`](../beeperbox.context.md) — AI-assistant integration guide (tools, schemas, client wiring, error codes)
- [`../CHANGELOG.md`](../CHANGELOG.md) — full version history + versioning policy
- [bareagent](https://github.com/hamr0/bareagent) — agent orchestration that consumes beeperbox via MCP
- [multis](https://github.com/hamr0/multis) — the personal-assistant project that drove beeperbox's extraction
