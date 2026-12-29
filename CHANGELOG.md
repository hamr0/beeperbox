# Changelog

All notable changes to beeperbox are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Versioning

beeperbox follows [Semantic Versioning 2.0.0](https://semver.org/) with one concrete rule per bump type — scoped to what's *inside* the container, not how you get it:

- **MAJOR** (`X.0.0`) — held at `0` until the MCP tool set, HTTP API surface, and default ports are declared stable. Reserved for breaking changes to the runtime contract (removed MCP tool, renamed field in `Chat` / `Message` schema, default port reassigned). Bumping to `1.0.0` is an explicit "we're committing to this API" event.
- **MINOR** (`0.X.0`) — new runtime behavior: new MCP tool, new endpoint, new architecture support (e.g. `linux/arm64`), new schema field, new transport mode. May include breaking changes while `MAJOR == 0` per semver §4 — called out loudly in the release notes when it happens.
- **PATCH** (`0.0.X`) — bug fixes, docs, packaging, release-workflow changes, build-system tweaks that don't change what the running container does. The image hash may differ (rebuild from the same source still produces a fresh digest), but an agent calling the HTTP or MCP surface cannot tell the difference between two PATCH releases except for fixed bugs.

Published tags on GHCR: `:X.Y.Z` (exact, immutable), `:X.Y` (rolling within a minor), `:X` (rolling within a major — always `:0` today), `:latest` (newest release tag, rebuilt weekly on the newest Beeper that passed the gates, never below the `beeper-version.txt` floor), `:previous` (the prior `:latest`, moved only when the code or Beeper changes), `:next` (master with the newest stable Beeper Desktop that passed the gates, updated weekly; a passing `:next` promotes its Beeper to `:latest` automatically), `:next-beeper-X.Y.Z` (a specific Beeper build of `:next`), `:edge` (every push to `master`, may break).

## [0.14.0] — 2026-12-29 `[MINOR]`

Messages now show reactions and what they reply to (#58, #59). The container also recovers from a dead MCP server and a hung Beeper, and several crash and shutdown bugs are fixed. Still 12 tools.

### Added

- **`reactions` on every message.** It is Beeper's own array, unchanged: `{id, reactionKey, participantID, emoji, imgURL?}`, and `[]` when there are none. It sits on the message that was reacted to.
- **`BEEPERBOX_SUPERVISE`, `BEEPERBOX_SUPERVISE_INTERVAL` and `BEEPERBOX_SUPERVISE_API_GRACE` are passed through `docker-compose.yml`.** The guide documented them, but compose never gave them to the container. If you already set one in `.env`, it takes effect now. Any `BEEPERBOX_SUPERVISE` value other than `1` turns supervision off, `true` included. Empty means on.
- **New gate, `scripts/supervision-check.sh`,** run on amd64 for PRs, releases and `:next`: it kills the MCP server, freezes Beeper, then stops the container.

### Changed

- **The `poll_messages` description explains `REACTION` messages.** `reply_to` is the message reacted to and the emoji is in that message's `reactions`. A reaction you add with `react_to_message` comes back as `source: "external"`, so check `type` before answering or reacting. The webhook can fire on it too.
- **Supervision starts as soon as Beeper is launched,** not after the startup wait for its API. The startup log no longer warns that the API is not responding. It prints a first-time login hint instead.

### Fixed

- **`reply_to` was always `null` (#59).** It is now Beeper's `linkedMessageID`: the message replied to, or on a `type: "REACTION"` message the message reacted to.
- **A request body of JSON `null` crashed the MCP server,** over HTTP and stdio. A `null`, string, number or boolean request is now answered with `-32600`.
- **A multi-byte character split across two chunks of an HTTP request was corrupted,** so non-English text could be sent garbled.
- **An MCP server that exits is now relaunched** (about 10 s). Before, the container kept running without it.
- **A Beeper whose API hangs is now recycled** (about 2 min). Before, the check waited on it with no time limit.
- **`docker stop` could end in a forced kill in the middle of a save.** The stop signal reached Beeper late, or not at all during startup, and a stop during a recycle started a new Beeper.
- **Hung health checks no longer pile up `curl` processes.**

### Known issues

- Not every reaction brings a message when polling. Observed on WhatsApp: other people's reactions to other people's messages in groups bring none, and only a person's first reaction on a message does. A changed, removed or re-added reaction shows only in `reactions`. After a removal the `REACTION` message has `reply_to: null`.
- Not recovered automatically: an MCP server that hangs without exiting, and a Beeper API that has not answered once since the container started. Run `docker restart beeperbox`.
- Stopping while Beeper itself is frozen still ends in a forced kill after Docker's time limit.
- The stop timing was tested on a fresh profile and with stand-in programs, not on a logged-in account.

## [0.13.0] — 2026-12-26 `[MINOR]`

Follow-up to #48: unread messages in merged chats are tracked per member chat, and merged chats are visible in the `Chat` schema. `poll_messages` and the webhook no longer compare timestamps to find new messages; every caller now uses Beeper's cursors. **Contains breaking changes: polling costs more, the webhook default interval is 20 s, `gaps` and `possible_gap` are gone, and going back to 0.12.0 is not clean, see below.** Still 12 tools.

### Breaking

- **Each poll now makes about 100 requests to Beeper.** Every `poll_messages` call, also without `agent_name`, and the webhook now ask Beeper about each of the 100 most recent chats. Polling every few seconds costs more than before. Measured in the container on a desktop: polling every 3 s took 41% of one core, against 22% with the old method (16% with no polling at all); every 20 s is about the same as idle. Raise your interval to about 20 s, or accept the cost.
- **The webhook polls every 20 s by default (`BEEPERBOX_WEBHOOK_INTERVAL_MS=20000`, was 10000).** The floor is still 1000.
- **`gaps` is gone from the `poll_messages` result, and `possible_gap` from the webhook payload.** A busy chat is no longer flagged and cut off: what does not fit in one poll comes on later polls.
- **Back up the config volume before upgrading. There is no way back to 0.12.0 without a loss.** 0.12.0 cannot read the new cursors of a poll without `agent_name`: such a consumer has to drop its saved cursor and start from now. The webhook on 0.12.0 moves its state file aside and loses a pending batch. Upgrading needs nothing: old cursors and `webhook-state.json` carry over.
- **Read pointers that 0.12.0 saved on a merged chat are not converted.** Messages since the agent's first use can arrive once more.

### Changed

- **A stdio process can now share the config directory with the HTTP server.** The documented stdio command no longer sets a separate `XDG_CONFIG_HOME`. If you followed the 0.12.0 advice and now drop it, the named-agent read pointers in that directory are left behind, and a saved `agent_name` cursor is refused if the shared directory has no state for that name: omit it once. Keeping the separate directory still works.
- **`poll_messages` without `agent_name` keeps its read state on the server,** in `agent-bookmarks.json`, under a generated name carried in the cursor. A batch counts as read when you pass its cursor back, so it comes again after a crash. The cursor is not refused if that state is lost: it is rebuilt from the cursor. An idle poll returns the cursor you passed in (except the first poll with a cursor from 0.12.0 or earlier).

### Added

- **`Chat.merged_chat_ids` and `Chat.merged_into_chat_id`.** The first is on a merged chat, the second on a member of one; other chats have neither. An agent holding the member id that a send returned can find the whole conversation. Needs Beeper 4.3.104 or newer.
- **`failed_chats` on the `poll_messages` result.** Ids of chats Beeper could not return; their messages come on a later poll. It is present only when there are some. If no chat could be read, the call returns an error instead.

### Fixed

- **With `agent_name`, messages in merged chats could be lost or delivered again (#48).** New messages could be lost at the first look at a merged chat, and merging or unmerging chats delivered old ones again. Read pointers are now kept per member chat, and the merged chat's `agent_unread_count` is the sum of its members. Tested against a fake Beeper only, not yet on a real merged chat.
- **A message stamped earlier than one already delivered is no longer skipped** by `poll_messages` without `agent_name` or by the webhook.
- **Polls without `agent_name` and the webhook no longer stop paging a chat at an older message,** so newer messages behind it are not skipped.
- **A chat Beeper fails to return during a `poll_messages` call is reported in `failed_chats`,** instead of looking like it has nothing new.
- **The webhook recognises sends made over stdio** when both use the same config directory, so it no longer reports the agent's own reply as `source: "external"`. The two processes also no longer erase each other's saved sends and read pointers.
- **A message's `network` comes from its own account.** Messages read through a merged chat showed the merged chat's network instead of the member's.

### Known issues

- `poll_messages` and the webhook can miss a new message in a chat they have not looked at yet, or in a brand-new chat until its first messages are confirmed, if Beeper loads one page (20 to 25 messages) or more of old history on top of it first. Since this version it also applies without `agent_name`. Found with a stub, not seen on real Beeper.
- If the saved read state of a caller without `agent_name` (or of the webhook) is lost or has been removed after 30 days unused, an older message that was not delivered yet can be skipped. See "Restart-resumable" in `beeperbox.context.md`.
- Every `poll_messages` call without a cursor stores a new read state (about 20 KB, kept for 30 days). Save the cursor and pass it back instead of calling without one each time.
- There is no lock between processes: under constant writes by two of them, a few sends or read pointers can be lost.
- The webhook payload does not carry `failed_chats`; a chat that fails there is only logged to stderr.
- With `agent_name`, `list_unread` can report `agent_unread_count` 0 when Beeper's chat preview lags behind the newest message. The lag can last (seen live on 3 of 100 chats, behind by days). `get_chat` is not affected.
- The merged-chat changes in this release are tested only against a fake Beeper, not yet on a real merged chat.

## [0.12.0] — 2026-12-25 `[MINOR]`

Follow-up to #48: a `keep_unread` fix for merged chats (not yet confirmed on a real one), and the agent's own unread count is opt-in. Also fixes `poll_messages` and `read_chat` reading only one page (about 20 messages) of a chat. **Contains breaking changes for v0.11.0 users of `agent_unread_count`, and for anyone running the webhook from a `--stdio` process only, see below.** Still 12 tools.

### Breaking

- **`agent_unread_count` / `agent_unread_capped` are returned only when the call passes `agent_name`.** v0.11.0 returned them on every `get_chat` and `list_unread`. Add `agent_name` (any name you choose) to `list_unread` or `get_chat` to get them; `read_chat` with the same name moves the read pointer. Without it you get Beeper's own `unread_count` and `marked_unread`, nothing is stored and no extra requests are made; `list_unread` then lists only chats with `unread_count > 0` or `marked_unread`.
- **`send_message` no longer moves the agent's read pointer.** Only `read_chat` and confirmed `poll_messages` batches with the same `agent_name` do. While an agent has no pointer for a chat its count is Beeper's own, which a send clears.
- **`agent-positions.json` is no longer used.** It is moved aside, not converted, the first time a call passes `agent_name`. Read pointers now live in `agent-bookmarks.json` beside `sent-ledger.json`.
- **The webhook runs only with the HTTP server.** On v0.11.0 a `--stdio` process with `BEEPERBOX_WEBHOOK_URL` set delivered too, so one started beside the HTTP server delivered every batch twice. It now only logs that the webhook was not started. If you ran only `--stdio`, run the HTTP server to keep getting deliveries.

### Added

- **`agent_name` on `list_unread`, `get_chat`, `read_chat` and `poll_messages`.** Each name has its own read pointer per chat, independent of other agents and of the human. While an agent has no pointer for a chat, its count is Beeper's `unread_count` (which the human reading, or a send, clears). The first `poll_messages` with a name also sets a pointer for each chat it checks that has messages. Messages from before the agent's first use are history: `read_chat` returns them, but once the agent has a pointer for the chat they never count as new. `marked_unread` is Beeper's flag for the human and stays set until the human opens the chat, even if the agent has read or answered it; `agent_unread_count` is the agent's own count.

- **`poll_messages` with `agent_name` follows that agent's read pointer instead of timestamps.** Out-of-order messages are not skipped, there are no `gaps`, and a batch counts as read only when its cursor is passed back, so it comes again after a crash. If the agent's saved read state is lost, its old cursor is refused with an error instead of silently starting over (not if another call with that name runs first). It asks each of the 100 most recent chats on every poll: about 100 requests, 0.6 to 0.8 s on a desktop, not measured on a Raspberry Pi. Without `agent_name` the cursor works as before, apart from the paging fix under Fixed. The webhook does not use the agent pointer yet.

### Fixed

- **`keep_unread` on a merged chat flagged the wrong chat (#48).** Beeper delivers through one of the merged chats and returns that one's id; beeperbox flagged it, so the chat the human sees stayed read. It now flags the chat you addressed. Tested against a stub only, not yet on a real merged chat.
- **The echo-guard recognises the agent's own message on a merged chat under either id,** so it is tagged `source: "api"` whichever id Beeper reports. Stub-tested only, like the fix above.
- **Already-read merged chats no longer show agent unread messages (#48).** The count started from Beeper's read marker, which lags on merged chats. That starting guess is gone. Not yet confirmed on a real merged chat.
- **`agent_unread_capped` no longer appears after about 20 messages (#48).** Counting follows Beeper's pages up to 100 messages; reactions are not counted.
- **`poll_messages` and the webhook lose fewer messages in a busy chat.** Only one page (about 20 messages) was read, so more new ones than that in one chat between polls silently lost the oldest. Up to 100 per chat are now fetched; beyond that the chat is reported in `gaps`.
- **`read_chat` honours `limit` up to 100.** It returned at most one Beeper page (about 20 to 25).
- **`search_messages` with `limit` over 20 no longer fails.** Beeper rejects it with HTTP 400, so larger limits are now clamped to 20.
- **Two beeperbox processes on one config directory no longer collide on the temporary file.** Run one process per config directory: they still overwrite each other's saved state. The documented container stdio command now uses its own directory.

### Known issues

- `poll_messages` without `agent_name` and the webhook can skip a message that Beeper timestamps earlier than one already delivered. Not new in this version. `poll_messages` with `agent_name` does not have this; the plan is to move both over in the next release.
- `poll_messages` without `agent_name` and the webhook stop paging a chat at the first page holding a message older than the cursor. If Beeper lists an out-of-order older message among new ones, older new messages in that chat can be skipped, without a `gaps` entry. Same planned fix as above.
- With `agent_name`, `poll_messages` can miss a new message in a chat the agent has not looked at yet, or in a brand-new chat until its first messages are confirmed, if Beeper loads one page (20 to 25 messages) or more of old history on top of it first. Found with a stub, not seen on real Beeper.
- With `agent_name`, if Beeper fails to return a chat's messages during a poll, the error is only logged to stderr, so that chat looks like it has nothing new.
- With `agent_name`, `list_unread` can report `agent_unread_count` 0 when Beeper's chat preview lags behind the newest message. The lag can last (seen live on 3 of 100 chats, behind by days). `get_chat` is not affected.

## [0.11.0] — 2026-12-02 `[MINOR]`

Unread handling for agents (#48): `send_message` can leave a chat unread, and chats carry the agent's own unread count, independent of the human's Beeper read state. MINOR per the versioning policy: new optional argument and new optional schema fields. Still 12 tools; there is no `mark_read` or `mark_unread`.

### Added

- **`send_message` `keep_unread` (#48).** Sending moves Beeper's read marker, so an unread chat became read. With `keep_unread: true`, beeperbox checks the chat first and, if it was unread (`unread_count > 0` or `marked_unread`), re-flags it unread after the send. The result adds `kept_unread` (`true` only when re-flagged) and `keep_unread_warning` (set when the re-flag could not be applied). Default false; behaviour without the argument is unchanged.
- **`Chat.marked_unread`.** True when the chat is manually flagged unread in Beeper, even if `unread_count` is 0. `list_unread` now includes flagged chats.
- **Per-agent unread positions.** `get_chat` and `list_unread` return `agent_unread_count`: messages from others after the agent's own position in the chat, independent of the human's read state. `agent_unread_capped: true` appears when that count is a lower bound (newest page all unread, more messages exist). Positions live in `agent-positions.json` beside `sent-ledger.json`, start at Beeper's read marker, and move forward on `read_chat` (to the newest message returned, even if `limit` is smaller than the unread count) and `send_message`. `poll_messages` and the webhook do not move them. A chat can be listed by `list_unread` with `agent_unread_count` 0 (the human has not read it, you have); filter on `agent_unread_count > 0` for "needs my attention".

### Fixed

- **The sent-ledger is written atomically.** `sent-ledger.json` was written in place, so a crash mid-write could truncate it and wipe recent sends, letting the echo-guard answer the agent's own messages. It now goes through the same atomic write as the new positions file and the webhook state.

### Changed

- CI: the `:latest` → `:previous` roll decision is extracted into `scripts/roll-decision.sh`, with a table-driven check (`scripts/roll-decision-check.sh`) run in the PR gate and the release verify job. The roll log now says "rolling" before the create. No runtime change.

## [0.10.2] — 2026-11-25 `[PATCH]`

Release-workflow and webhook-diagnostics fixes: `:latest` follows the newest gated Beeper, `:previous` rolls only on change, and the webhook recovers from a garbage cursor and logs auth and unreachable-Beeper problems once. No new MCP tool or schema field.

### Changed

- **`:latest` now follows the newest Beeper Desktop that passed the gates, automatically.** `beeper-next.yml` dispatches `release.yml` after it publishes a gated `:next-beeper-<ver>`; the release's `prepare` picks the highest such tag (new `scripts/promoted-beeper-version.sh`) when it is >= `beeper-version.txt`, which is now the floor/fallback. A failed lookup fails the release rather than falling back silently. If a new Beeper fails the gates, `:latest` and `:previous` do not move. `beeper-next` also compares against the effective version (pin or promoted, whichever is newer), so an already-promoted Beeper is not re-gated every week.
- **`:previous` rolls only on change.** Images now carry `io.beeperbox.beeper-version` and an explicit `org.opencontainers.image.revision` (the release ref's commit); `:latest` is rolled to `:previous` only if either differs from what is being published. Previously the weekly cron overwrote `:previous` with an image identical to `:latest`.
- Caveat, documented in the README: `:previous` rolls back beeperbox, not Beeper's data. A newer Beeper upgrades the volume's database and an older one can't open it again, so back up the volume before pulling a new `:latest`.
- **`beeper-next` acts only on a strictly newer Beeper.** It compared with `!=`, so if Beeper pulled a release (newest stable below the promoted one) it re-gated, republished `:next` with the older Beeper and dispatched a release every week. Now a lower or equal newest stable is a no-op.

### Fixed

- **Webhook: a garbage `pending.next_cursor` is caught at load too.** It was accepted, and after the next successful POST it became the live cursor and looped "malformed cursor" until a restart. It is now treated as a malformed state file (moved aside, reseeded), like a garbage `cursor`.
- **Webhook: a garbage `cursor` in `webhook-state.json` no longer loops forever.** A hand-edited or damaged state file with a non-decodable cursor loaded as valid, then every tick logged `poll failed: malformed cursor` and never reseeded. It is now treated like any other corrupt state file: moved aside to `webhook-state.json.corrupt-<ms>`, warned, and reseeded.
- **Webhook: repeated 401/403 now point at the secret.** After 3 consecutive auth rejections, one line is logged: `webhook: <host> rejected 3 deliveries in a row (HTTP <status>) — check BEEPERBOX_WEBHOOK_SECRET and BEEPERBOX_WEBHOOK_URL; still retrying`. It repeats only after a 2xx resets it; retries and backoff are unchanged.
- **Webhook: waiting for Beeper is one line, not one per interval.** While Beeper's API is unreachable (e.g. container boot), the loop logs `webhook: waiting for Beeper API (<cause, e.g. ECONNREFUSED>)` once, then `webhook: Beeper API reachable` on recovery. Other seed/poll errors (HTTP errors from Beeper, bad cursor) still log every time.

## [0.10.1] — 2026-11-25 `[PATCH]`

Docs only. No runtime change.

### Changed

- **README compacted (205 → 144 lines).** The two run modes now share one comparison table, with short "Container" and "Lite" quick starts and a common "Connect a client" step. The 12 MCP tools and the opt-in webhook are one table (read / write / watch / push); the webhook's full contract (payload, headers, state file) now lives only in `docs/GUIDE.md`. "Docs" and "Related" merged into one list.

## [0.10.0] — 2026-11-24 `[MINOR]`

An opt-in outbound webhook (#41) and a `poll_messages` gap signal, plus a fix for an empty-inbox seed replay present since 0.6.0. MINOR per the versioning policy: new runtime behavior and a new optional schema field (`gaps`).

### Added

- **Opt-in outbound webhook (#41).** Set `BEEPERBOX_WEBHOOK_URL` and an in-process loop over `pollMessages` (own persisted cursor) POSTs one signed request per batch of new messages. Off unless the URL is set. Messages with `source: "api"` (your own sends) never trigger it.
  - Env vars: `BEEPERBOX_WEBHOOK_URL` (enable), `BEEPERBOX_WEBHOOK_SECRET` (signing secret), `BEEPERBOX_WEBHOOK_MODE` (`ping` default, or `full`), `BEEPERBOX_WEBHOOK_INTERVAL_MS` (poll interval; default 10 s, floored at 1000), `BEEPERBOX_WEBHOOK_STATE` (path of the state file).
  - **Modes.** `ping` (default) carries ids and counts only; the receiver calls `read_chat` for content. `full` adds the normalized messages. If a `full` batch would exceed 64 KiB it falls back to the ping shape with `messages_omitted: true`, so a receiver that 413s oversized bodies cannot wedge the loop on a retried batch.
  - **Signing.** Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`), compatible with OpenBot. The secret must be strict `whsec_<base64>` decoding to at least 16 bytes; anything else is rejected at startup rather than producing a silent permanent 401. A secret is required for any non-loopback URL.
  - **Delivery.** At-least-once: the cursor advances only on a 2xx, a retry reuses the same `webhook-id`, and failures back off up to 5 minutes. A restart resumes from the persisted cursor.
  - **URL rules.** `https://` or loopback `http://` only; redirects are not followed; a URL containing `user:pass@` credentials is rejected at startup (the error does not echo the URL), so a password or query token never reaches stderr.
  - **`possible_gap`.** When a chat's newest-100 window never reached the cursor (a receiver outage spanning more than 100 messages in one chat), the webhook marks those chats `possible_gap: true` and logs a warning. Previously the oldest were lost silently.
  - **State file.** A corrupt (truncated or malformed) or unreadable `webhook-state.json` is moved aside (`.corrupt-<ms>` / `.unreadable-<ms>`) with a warning, never silently overwritten by a reseed.
- `poll_messages` returns a new optional `gaps: [chat_id]` field when a chat's newest-100 window never reaches the cursor, so older new messages may have been skipped. Absent when there are none.

### Fixed

- **`poll_messages` seed no longer replays history on an empty or still-syncing inbox (present since 0.6.0).** A seed taken while no chat had `last_message_at` (empty inbox, or the post-restart sync window) produced an empty-`ts` cursor, and the next poll delivered every chat's recent history as new (repro: 50 old messages; in a consumer, 100 old self-commands executed) and flagged false gaps. An empty-`ts` cursor now means "not seeded yet": each poll carrying it re-runs the seed, returns no messages until there is activity, then hands back a real cursor. Later polls finish the seed and may return `seeded: true` again. No error is thrown and no caller change is needed.
- Fetch failures on a webhook POST now log the underlying cause (`ECONNREFUSED`, `ENOTFOUND`, TLS error) instead of a bare "fetch failed".
- `scripts/rfb.py` caps the RFB refusal reason at 4 KiB. A peer advertising a 4 GiB `reason_len` made `connect()` buffer everything it streamed (400 MB to 1.2 GB RSS in a repro). `scripts/vnc-auth-check.sh` gains a pre-Xvfb check that fails on the old code and passes now. CI/internal only.

### Docs

- Webhook documented, including the exact loopback hosts `http://` is allowed for, and the limit on "nothing is lost" (restarts, not an outage over 100 messages in one chat).

### Consumer note

`poll_messages` responses may now include `gaps`; consumers should catch up those chats with `read_chat`.

## [0.9.4] — 2026-11-24 `[PATCH]`

### Fixed

- `poll_messages` seed no longer redelivers existing messages. The seed cursor was `{ts: <high-water>, ids: []}`, so the first poll treated every existing message sharing the high-water timestamp as new (live: 5 old WhatsApp messages), which could replay an old owner command in a consumer. The seed now records the ids of the existing messages at that timestamp, so they are marked seen; a genuinely new message in the same second is still delivered. Both the inbox and `chat_id` seed paths. (The handler body moved into `pollMessages(args)`, behavior otherwise unchanged.)

### Security

- Hardening, no behavior change: the optional `MCP_AUTH_TOKEN` bearer check now compares the `Authorization` header in constant time (both sides hashed with sha256, then `crypto.timingSafeEqual`), so response timing cannot leak the token. A child-server test pins the 9-case accept/reject matrix (200/401) and goes red on deliberately broken compares. `release.yml` also passes `github.ref_name` to the shell through `env` instead of interpolating it into the `run` body.

### Changed

- The `poll_messages` seed fetch uses the shared `fetchLimit` constant instead of a hardcoded `100`. No behavior change.

### Docs

- `docs/GUIDE.md` and `beeperbox.context.md` note the seed's same-second behavior and that a failed seed can be retried by calling `poll_messages` again.

## [0.9.3] — 2026-11-23 `[PATCH]`

### Docs

- README: the suite section is now a short map of the bare suite (Hands / Rails / Apps) plus what this pairs well with, linking the full list on github.com/hamr0. The npm package README (`mcp/README.md`) gets the same section. Docs only: npm package only, no container release.

## [0.9.2] — 2026-09-30 `[PATCH]`

Release-pipeline hardening: a pinned Beeper version, a gated `:next` channel, stronger release gates and failure issues, plus docs. PATCH per the versioning policy: release/packaging tooling only — no tool was added or removed, and the MCP tool set, `Chat`/`Message` schemas, HTTP API, and default ports are untouched; the running container is unchanged (the `:next` image channel is a new published tag, not new runtime behavior).

### Added

- **`:next` image channel + Beeper pin file.** The Beeper version that ships is now pinned in a new repo-root file, `beeper-version.txt` (`4.3.123`), read by releases (from the release ref, so each tag carries its own Beeper and the weekly rebuild of a tag is reproducible), `:edge` and the PR gate via `scripts/pinned-beeper-version.sh`. A release ref without the pin file fails `prepare` (it never falls back to latest stable). A new `beeper-next.yml` workflow (weekly Mon 07 UTC + manual) builds master with the newest stable Beeper when it differs from the pin, runs the amd64 and arm64 gates, and publishes `:next` and `:next-beeper-<version>` from the single master commit the `check` job resolved, which both gates also build (never `:latest`, `:previous` or version tags). A `beeper-update` issue reports the outcome once per Beeper version. To promote a Beeper: change `beeper-version.txt` in a PR, merge, and tag a release. The artifact check is shared by both scripts via `scripts/beeper-artifacts-lib.sh`.

### Fixed

- **Weekly rebuild could ship a stale Beeper: the build cache reused an old download.** The Dockerfile's default downloads Beeper from a fixed "latest stable" URL, so the `RUN` step's text never changed and `cache-from: type=gha` kept reusing the old layer (the v0.9.1 publish step logged `DONE 0.0s` and shipped Beeper 4.3.123 while stable was already newer). `verify` and `publish` could also build *different* Beeper versions, since `verify-arm64` had its own cache scope (`scope=arm64`), which was empty on its first run, so it downloaded fresh while `publish` reused the shared cache. Fix: the Beeper version is now resolved once per run and passed to every build as `BEEPER_VERSION` (from the pin file `beeper-version.txt` for releases, `edge` and the PR gate, checked by `scripts/pinned-beeper-version.sh`, which confirms the x86_64 and arm64 artifacts for that exact version both exist; the newest stable is resolved by `scripts/resolve-beeper-version.sh` for `:next` only). A changed pin changes the cache key, and every job in a run builds the same version. The rolling default remains for local/manual builds. A failed or empty version read now fails the step instead of silently falling back to the unpinned download, and the PR gate (`mcp-test.yml`) builds the same pinned Beeper.
- **Release gate now also checks the API is reachable from outside and the container goes healthy.** `scripts/first-paint-check.sh` publishes container port 23380 (the socat forwarder) on a loopback port and, after the paint check, requires `/v1/info` to return an `app.version` and the container HEALTHCHECK to report `healthy` — in the same single boot. Before, a broken forwarder or API would have passed `verify`. Assumes a fresh, never-logged-in Beeper 4.3.x starts its API without login (true on 4.3.123); if a future Beeper stops doing that the gate fails closed and publish is skipped.
- **`scripts/rfb.py` reads the RFB handshake to full length.** The version string, security-type count and refusal reason are read until complete or the peer closes, so a read split across TCP segments is no longer misjudged as "not an RFB server". Error messages unchanged.
- **`verify` and `verify-arm64` run with least privilege (`contents: read`).** They only build locally and never push, so they no longer inherit `packages: write`.
- **A failed release run now opens (or comments on) a GitHub issue.** `notify-failure` in `release.yml` keeps its step summary and adds an issue labelled `release-gate-failed`, assigned to the repo owner, with the ref, Beeper version, trigger, per-job results and run link. If one is already open, repeated weekly failures comment on it instead of opening duplicates; closing it after the fix lets the next failure open a fresh one. If `publish` itself failed, the body says the push may be partial. The job gets `issues: write` + `contents: read` only.

### Documentation

- **`docs/PRD.md` version-history table brought up to 0.9.1** (it stopped at 0.8.0).

## [0.9.1] — 2026-09-30 `[PATCH]`

First-paint fix for Beeper 4.3.123 (issue #27) plus the gate that would have caught it, alongside repository hygiene and documentation. PATCH per the versioning policy: a launch-flag bug fix and CI/release-workflow changes — no tool was added or removed, and the MCP tool set, `Chat`/`Message` schemas, HTTP API, and default ports are untouched; the repository-hygiene and documentation entries below do not change the running container.

### Fixed

- **Container launched Beeper 4.3.123 to a blank screen — window created but never mapped, login screen never rendered, one-time noVNC login impossible on a fresh install (issue #27, reported by @danielcarzani).** Cause: from 4.3.123 the renderer stalls on Chromium's default software-GL fallback under Xvfb; `--disable-gpu` and `--disable-gpu-compositing` don't help. Fix: `entrypoint.sh` launches with `--use-angle=swiftshader` (SwiftShader ships inside the AppImage; no new packages). Verified on 4.3.123 and 4.2.923.
- **New release/PR gate `scripts/first-paint-check.sh` (+ `scripts/vnc-paint-probe.py`): boots the image on a fresh profile and reads the framebuffer over VNC from the host; a blank screen fails.** Why: the API comes up even when nothing paints, so HEALTHCHECK + the MCP guard matrix passed and the weekly cron published an image nobody could log in to. It passes only when two consecutive samples show at least 1000 distinct colours (observed: blank screen 2, mid-paint frame ~330, settled login screen ~11,300; `FIRST_PAINT_MIN_COLOURS` overrides). A probe that cannot read the screen (e.g. an image run with `VNC_PASSWORD`) now fails with its own error instead of being reported as a blank screen, and each run uses a unique container name and a docker-assigned loopback port, so concurrent runs no longer collide. Wired into `mcp-test.yml` and `release.yml`: `verify` runs it on amd64, and a new `verify-arm64` job runs it on a native `ubuntu-24.04-arm` runner; `publish` waits on both. **The arm64 leg has not run yet — its first execution will be the next release, cron rebuild, or dispatch.** The RFB handshake shared by the two VNC probes now lives in `scripts/rfb.py` (`vnc-auth-probe.py` behaves identically).
- **Publish workflow pinned to `npm@11` — npm 12.0.0's `npm publish --provenance` is broken.** The job ran `npm install -g npm@latest`, which started resolving to npm 12.0.0 (released 2026-07-09) on the Node 22 runner. npm 12's `libnpmpublish` provenance code does `require('sigstore')`, but the tarball bundles only the `@sigstore/*` scoped packages — so `--provenance` dies with `MODULE_NOT_FOUND` and the publish fails outright. npm@11 bundles `sigstore` and publishes fine. Pinned to the major rather than floating on `@latest`. Revisit once npm ships a provenance fix. CI only — no runtime or published-artifact change.

### Changed

- **Agent/IDE scratch is gitignored and de-tracked (`.claude/`, `.litectx/`, `.idea/`).** Per-machine agent and IDE state is no part of the package — it regenerates locally and only added noise and churn. Now ignored, and any already-committed copies removed from tracking (local files kept on disk). Functional dot-paths (`.github/`, `.gitignore`, `.npmignore`, `.mcp.json`) stay tracked. Repo hygiene only.

- **`.gitignore` now default-denies every dot-directory** (`.*/`) and re-admits only `.github/`, replacing the per-directory list (`.claude/`, `.litectx/`, `.idea/`, `.barebrowse/`). Each new agent/IDE/tooling scratch dir previously had to be chased with its own line — and one (`.barebrowse/`, from browser-automation page snapshots) was only caught after the fact. Default-deny closes that gap.

### Documentation

- **`CLAUDE.md` now carries a repo guide** instead of only importing the two memory files. Documents the commands (unit tests via `node --test`, the `asset-serve-check` / `mcp-guard-check` / `vnc-auth-check` harnesses, both run modes), and the architecture that only reveals itself across several files: the one-file/two-modes version-parity invariant and the tests that pin it; the container port topology (host `23373` → container `23380` via the `socat` forwarder, because Beeper's API binds container-loopback); the two deliberate-but-bug-shaped settings (`MCP_BIND_ADDR=0.0.0.0` and `BEEPERBOX_PREFLIGHT=0`, both baked into the image on purpose); and the three subtle runtime mechanisms (the `source`-not-`is_self` echo-guard, the `selectDelivery` headroom that prevents silent message loss, and why `assertServableSrcUrl` must permit `file://` inside Beeper's media cache).

## [0.9.0] — 2026-06-20 `[MINOR]`

Account-sync resilience + observability — filed by [multis](https://github.com/hamr0/multis) after a WhatsApp account added via noVNC didn't surface, and a plain `docker restart` didn't recover it (it self-corrected only later). MINOR per the versioning policy: `list_accounts` gains a new `status` schema field (new runtime behavior). No tool was added or removed — the verb set is still the 12 documented tools; this changes one tool's output shape and the runtime's caching behavior.

### Fixed

- **The account map no longer wedges after a runtime account change.** `getAccountMap()` (the `accountID → network` map every chat verb uses for network labels) cached its result for the **whole process lifetime** with no TTL and no invalidation — so an account added at runtime (WhatsApp via noVNC) rendered `network:"unknown"` in `list_inbox` / `list_unread` / `read_chat` / `get_chat` / `search_messages` / `poll_messages` until the MCP **process** restarted. Worse, if the map was first populated during the backend's post-restart **sync window** (when `/v1/accounts` briefly returns empty), it froze that empty map for the whole run — so a plain `docker restart` re-poisoned it from a still-syncing backend and the wedge survived (recovering only on a luckier restart or a full `down`/`up`, exactly the reported symptom). The cache is now bounded by a TTL (`BEEPERBOX_ACCOUNT_CACHE_TTL_MS`, default 60 s) **and an empty result is never cached** — it is served for the one call that saw it but re-read on the next, so the map self-heals the instant Beeper finishes syncing. A runtime account-add is now reflected within the TTL with no restart.

### Added

- **`list_accounts` surfaces the backend connection `status`** per account (`"connected"`, `"connecting"`, …; new schema field). A still-syncing bridge is now distinguishable from a real account, instead of a transient reading as "gone".
- **Zero-account observability.** When `/v1/accounts` returns an empty list, both `list_accounts` and the internal account-map refresh log a clear stderr line ("Beeper may still be syncing — retry shortly") instead of silently relaying an ambiguous `0`. A recurrence is now self-diagnosing.
- **`BEEPERBOX_ACCOUNT_CACHE_TTL_MS`** (default `60000`) — TTL on the account-map cache; `0` disables caching (always read `/v1/accounts` live).

### Documentation

- `beeperbox.context.md` and `docs/PRD.md` document the new `status` field, the sync-window/retry guidance, and the `BEEPERBOX_ACCOUNT_CACHE_TTL_MS` tunable.

## [0.8.1] — 2026-06-17 `[PATCH]`

Documentation only. PATCH per the versioning policy — the MCP tool surface, raw/HTTP API, `Chat`/`Message` schemas, and default ports are bit-identical to v0.8.0, and no client-code edits are required. The headline is that the READMEs are now current with v0.6 → v0.8: the root README gained a **The MCP** map of all 12 verbs (including the previously undocumented `poll_messages` watch primitive and `download_asset` attachment reach), and the npm-page README was reshaped onto the shared `bare`-ecosystem skeleton. This is the first release whose npm tarball carries the reshaped lite-mode README — npm versions are immutable, so the doc refresh ships under a new version by necessity.

### Documentation

- **README rewrite to reflect v0.6 → v0.8.** The root README was restructured onto the shared `bare`-ecosystem skeleton and brought current with the last three releases. The lead now names both run modes (Docker *and* `npx`), a **Two ways to run** table up top contrasts Container vs Lite (where Beeper lives, deps, start command, first-run login) and states the same-single-file version-parity guarantee, and `Quick start` / `Lite mode` are retitled **Quick start (container)** / **Lite mode (`npx`)** with the now-redundant inline comparison table dropped. New **The MCP** section — the "what's inside" map — documents all 12 verbs grouped Read/triage · Write/act · Watch/reach, surfacing the previously undocumented `poll_messages` watch primitive + restart-safe cursor + `source` echo-guard (0.6.0) and `attachments[]` + `download_asset` byte reach (0.7.0). Stale `BEEPERBOX_IMAGE_TAG=0.7.0` pin example bumped to `0.8.0`. The npm-page `mcp/README.md` was reshaped onto the same `bare`-ecosystem skeleton (banner, badges, quick start, a compact 12-verb map, the bare-ecosystem footer) but kept lighter than the full README — still a focused lite-mode landing page, not a copy; cross-links repointed to the renamed/added anchors (`#quick-start-container`, `#the-mcp`), and `mcp/package.json`'s `homepage` anchor updated to `#lite-mode-npx`.

## [0.8.0] — 2026-06-16 `[MINOR]`

**Lite mode** — a first-class, supported way to run beeperbox's MCP verb server standalone against a Beeper Desktop the user already runs locally (no Docker, no Electron, no Xvfb). Driven by [multis](https://github.com/hamr0/multis), beeperbox's first consumer: laptop users with Beeper already open get the verbs without the whole container, while the container stays the answer for always-on/VPS. Same single `mcp/server.js` either way, so the tool surface and `serverInfo.version` are identical by construction — lite mode is the *packaging*, not a fork. MINOR per the versioning policy (new runtime behavior — a boot preflight + new distribution mode), and it carries one bug fix that also mattered to the container. Validated live: the full send → restart → poll round-trip echo-guard persistence was proven against a real Beeper account running on the host.

### Added

- **npm package `beeperbox`** (`mcp/package.json`, zero runtime deps). Exposes a `beeperbox` bin, so the supported lite-mode install is `BEEPER_TOKEN=… npx beeperbox` (HTTP transport) or `npx beeperbox --stdio` (stdio). The published tarball is just `server.js` + a focused npm README — the same file the container runs.
- **Single-sourced version.** `serverInfo.version` now reads from the sibling `package.json` instead of a hardcoded string, so the npm package, the container (which `COPY`s `mcp/` into the image), and the MCP `initialize` response can never report three different versions. A unit test pins `serverInfo.version === package.json.version` and asserts the exact 12-verb tool set, so lite and container can't silently drift.
- **Startup preflight** (new runtime behavior). On boot the server fires one bounded probe of `/v1/accounts` (token-gated, so it proves reachability *and* that the token is accepted in a single hit) and logs a clear verdict — `preflight OK: <api> reachable, token accepted, N account(s)` or `preflight FAIL: … unreachable or token rejected — <reason>`. The container has a Docker `HEALTHCHECK` + supervises beepertexts; lite mode had neither, so a misconfig used to surface only at the first tool call. Best-effort and non-fatal (an unset token or down API never blocks boot — the container's first run legitimately has neither), logged to stderr so it's safe under both transports. Opt out with `BEEPERBOX_PREFLIGHT=0`; bound with `BEEPERBOX_PREFLIGHT_TIMEOUT_MS` (default 5000). **The container image sets `BEEPERBOX_PREFLIGHT=0`** — preflight is the lite-mode boot check, and the container already has a Docker `HEALTHCHECK` + supervisor + an API-wait loop; since the entrypoint starts the MCP server before the API is ready, a one-shot preflight would otherwise log a misleading `FAIL` on every container boot.

### Fixed

- **Sent-ledger now persists on a normal host (echo-guard no longer silently degrades in lite mode).** `BEEPERBOX_SENT_LEDGER`'s default was the container-only `/root/.config/beeperbox-sent-ledger.json`; on a non-root host that write fails, so the `source:"api"` echo-guard's ledger couldn't persist and the guard degraded to in-memory across restarts. The default is now a per-user XDG path — `$XDG_CONFIG_HOME/beeperbox/sent-ledger.json`, falling back to `~/.config/beeperbox/sent-ledger.json` — and the parent dir is created on first write. **One code path for both deployments, no container-detection:** `os.homedir()` is `/root` in the container, so the file still lands on the persisted `/root/.config` volume (the path moves from `…/beeperbox-sent-ledger.json` to `…/beeperbox/sent-ledger.json`; the ledger is best-effort and self-rebuilds from sends, so the move is transparent on upgrade). `BEEPERBOX_SENT_LEDGER` still overrides. Verified live: send → kill process → restart → read-back, where the prior send still reads `source:"api"` with its `client_tag`, from the reloaded ledger.

### Security

- **Lite mode binds loopback by default (new `MCP_BIND_ADDR`, default `127.0.0.1`).** The MCP server bound `0.0.0.0` unconditionally. That is safe in the container — Docker publishes the port on `127.0.0.1`, and that loopback *publish* is the boundary — but **lite mode has no such layer**: `npx beeperbox` listened on every interface, so a same-network attacker could reach the full tool surface (read every message, send across every network) **unauthenticated**, bypassing the `Host`/`Origin` allowlist by spoofing the `Host` header (a non-browser client trivially can; demonstrated live against the LAN IP during the `/security` pass). The bind address is now `MCP_BIND_ADDR`, defaulting to loopback; the container image bakes in `MCP_BIND_ADDR=0.0.0.0` (so its published port keeps working — and the CI guard-check, which runs `node` directly, still binds all interfaces). To expose lite mode deliberately, set `MCP_BIND_ADDR=0.0.0.0` **and** `MCP_AUTH_TOKEN` and front it with a tunnel. Found and fixed by `/security` on this change.

### Changed

- **De-containerized the `BEEPER_TOKEN`-missing error.** The message said "pass it to the container"; it now says "set the `BEEPER_TOKEN` environment variable" — transport-agnostic, since lite mode has no container.

### Documentation

- **README — new "Lite mode" section**: container-vs-lite comparison, prereqs (local Beeper Desktop + Developer API + dev token), the one command, the full env contract, the loopback-by-default security posture (set `MCP_AUTH_TOKEN` + `MCP_ALLOWED_HOSTS` + a tunnel to expose), and the systemd/pm2 supervision note. A focused `mcp/README.md` renders on the npm package page.

## [0.7.0] — 2026-06-16 `[MINOR]`

Cuts 0.7.0 (MINOR) so `:latest` carries attachment reach for multis's media flow (indexing files customers/the admin send — e.g. a PDF → FAQ). New `download_asset` MCP tool + `attachments[]` on every `Message`; validated end-to-end against a live Beeper account. Tag `v0.7.0` after merge triggers the gated publish (`:0.7.0`/`:0.7`/`:0`/`:latest`, old `:latest` → `:previous`).

### Added

- **Attachment reach for media messages.** Every normalized `Message` now carries an `attachments[]` array (`[]` when none); each entry is `{type, file_name, mime_type, src_url, size, is_voice_note}`, a pure passthrough of the raw Beeper message's `attachments[]`. Previously a media message arrived as `type: "MEDIA"`, `text: "[MEDIA]"` with no way to reach the file — an agent could see that a file existed but never read it. `src_url` (an `mxc://` / `localmxc://` / `file://` URL) is the download reference.
- **New MCP tool `download_asset`** (12 tools now). Fetches an attachment's actual bytes and returns them base64-encoded — the MCP-only path to a file's content, so a remote deployment publishing only `:23375` (not the raw Beeper API on `:23373`) can still read attachments. Reference the attachment by `src_url`, or by `chat_id` + `message_id` (+ optional `index`) in which case beeperbox resolves the `src_url` and also returns the file's `file_name` / `mime_type` / `size`. Internally proxies `GET /v1/assets/serve?url=…`. The payload rides base64 inside the JSON-RPC result, so it is capped at `BEEPERBOX_MAX_ASSET_BYTES` (default 8 MiB, tunable) — an oversized asset returns a clear error (Content-Length pre-check + buffered post-check) rather than a truncated body; raise the cap or hit `serve` directly for larger files.

### Security

- **`download_asset` confines `src_url` to attachments, not the filesystem (defense-in-depth).** Real attachment `src_url`s (verified against a live account) are `mxc://` / `localmxc://` for remote media and `file:///root/.config/BeeperTexts/media/…` once Beeper caches the file locally. Beeper's own `serve` endpoint already restricts this — it returns `403` for a `file://` outside its media dir and `400` for a non-`mxc`/`localmxc`/`file` scheme (confirmed live) — but `download_asset` is the network-reachable MCP surface and does not lean on that undocumented upstream behavior. It independently allows `mxc://` / `localmxc://`, allows `file://` **only when it resolves inside the media cache** (`BEEPERBOX_ASSET_FILE_ROOT`, default `/root/.config/BeeperTexts/media/`; the path is percent-decoded + normalized, and any URL authority/host or residual double-encoded `%2e`/`%2f` is refused, so `../`/UNC tricks can't escape the prefix check), and refuses everything else **before** the fetch — covering both the caller-supplied `src_url` and a `src_url` resolved off a (potentially hostile-sender-crafted) message attachment. The payoff is not "this was a confirmed exploit" — Beeper's guard blocks the raw case — but a second, in-repo, clear-error boundary that survives an upstream guard regressing. A per-call timeout (`BEEPERBOX_ASSET_TIMEOUT_MS`, default 30 s) bounds a hung or slow-drip source.

### Notes

- **Validated against a live Beeper account**, not just the stub: a real cached PDF downloads via both reference paths with exact byte length, the raw attachment shape matches the `normalizeAttachments` mapping, and the `file://` cache confinement blocks `/etc/passwd`, the sent-ledger, and `../` traversal while still serving real cached attachments. CI itself has no account, so `scripts/asset-serve-check.js` reproduces these against a stub `serve`; the pure `normalizeAttachments` / `assertServableSrcUrl` logic is unit-tested.

## [0.6.0] — 2026-06-15 `[MINOR]`

First release driven end-to-end by a real consumer ([multis](https://github.com/hamr0/multis), beeperbox's first customer): a watch primitive and a reliable echo-guard so an agent can react to incoming messages without reinventing the seed/poll/dedup loop or echo-looping on its own sends, plus two container-lifecycle robustness fixes. MINOR per the versioning policy — new MCP tool + additive schema fields + new runtime behavior, all backward compatible. **Live-validation note:** the `source` echo-guard and the `pendingMessageID` → final-bridge-id resolution were validated against a real Beeper account by multis (CI has none); the standard release gate (guard + VNC probes) still runs the server standalone.

### Added — `poll_messages` watch primitive + echo-guard `[MINOR]`

First feature driven by a real consumer ([multis](https://github.com/hamr0/multis), beeperbox's first customer). multis was hand-rolling a seed→poll→dedup loop against the raw `/v1/` API and hitting the usual off-by-ones (lost messages at the seed boundary, duplicate delivery of same-millisecond messages, echo-looping on its own sends). This adds the missing *ability* — leaving the *policy* (poll interval, what counts as "handled") with the integrator.

- **New MCP tool `poll_messages`** (11 tools now). A passive, cursor-based "what's new since I last looked?" feed across all recent chats (or one chat via `chat_id`). **Read-only** — never marks read, never archives, never mutates. First call (no cursor) **seeds** from now and returns an empty backlog plus a starting cursor; each subsequent call returns only messages newer than the cursor passed back, oldest-first, plus a fresh cursor. `has_more: true` means more is immediately fetchable — the cursor advances over only what was delivered, so an over-`limit` burst is paged out across successive polls rather than skipped (it fetches the newest 100 per chat for headroom; the only residual is a single chat receiving >100 messages between two polls, which Beeper's no-backward-paging API can't recover — documented).
  - **The cursor is opaque and fully stateless server-side** — persist it to disk and resume across a process/container restart with no missed or duplicated messages. Same-millisecond messages are deduplicated by id (the `{ts, ids@ts}` cursor encoding), which is the specific bug-class hand-rolled pollers get wrong.
- **Echo-guard via a new `source` field on every `Message`** (`"api"` | `"external"`), plus an echoed **`client_tag`**. On a single Beeper account both the human owner's own typed messages and the agent's API replies are `is_self: true`, so `is_self` cannot guard against an agent answering its own sends. `send_message` / `note_to_self` now accept an optional `client_tag` and record what they send to a ledger persisted in the config volume; on read-back (`poll_messages`, `read_chat`, `search_messages`) those messages are marked `source: "api"` with the tag echoed. Branch on `source`, not `is_self`: skip `"api"`, process `"external"` (the owner's own Note-to-self commands included). Retires the brittle text-prefix echo-hack.
  - **Schema additions are additive** (`source`, `client_tag` on `Message`; `client_tag` on the two send tools) — no existing field renamed or removed. New tool + new schema fields = MINOR per the versioning policy.
  - **Reliable echo via final-id resolution** (second multis ask). The first cut matched read-backs by the `pendingMessageID` returned at send time, but Beeper swaps that for the real bridge id on ack — so the id never matched and every match degraded to the fragile 15-minute text fallback. `send_message` / `note_to_self` now **resolve the pending id to the final bridge id** (GET `.../messages/{pendingMessageID}` until the id swaps, bounded + best-effort) and record **both** ids in the ledger, so a read-back matches by **exact id** whether or not the swap happened. The content fallback survives only as a last-ditch net **and only for sends whose final id could not be resolved** — once a send is resolved, its text fallback is retired, so a human re-typing identical text is no longer mis-tagged as the agent's own and dropped. Lets a consumer drop its own send-echo bookkeeping. Tunable via `BEEPERBOX_RESOLVE_RETRIES` (default 4) / `BEEPERBOX_RESOLVE_DELAY_MS` (default 250) / `BEEPERBOX_RESOLVE_TIMEOUT_MS` (default 3000, per-attempt fetch timeout so a hung API can't stall a send); set retries to 0 to disable resolution. Worst-case added send latency is bounded at `retries × (timeout + delay)`.
    - **Additive return fields** on `send_message` / `note_to_self`: `pending_message_id` (the raw pending id) and `resolved` (bool); `message_id` is now the final bridge id when `resolved: true`, else the pending id. No field removed.
  - **Honest limitation (documented loudly):** the `source` match is **unverified against a live Beeper account** (CI has none — the standing gate limitation). The exact-id resolution depends on Beeper's live id/ack behavior (the `pendingMessageID` → final-id swap was proven against a real account by multis but is not exercised in CI); validate against your own account before relying on it for a high-stakes auto-responder.
- **New env var `BEEPERBOX_SENT_LEDGER`** (default `/root/.config/beeperbox-sent-ledger.json`, inside the persisted config volume) — the echo-guard ledger path. Best-effort: a failed write degrades the guard to in-memory for that run and warns once to stderr; it never fails a send.
- **Input bounds on the new caller-supplied fields** (from a `/security` pass on the diff): the opaque `cursor`'s `ids` array is capped at 4096 on decode — rejected as malformed beyond that (a real cursor only holds the ids sharing one millisecond, so this never rejects a server-issued cursor) — closing an O(n)-per-message CPU-amplification path; and `client_tag` is truncated to 256 chars before it enters the ledger, closing a ledger-bloat path. Both are exercised by unit tests that fail without the cap.

### Tests
- **`mcp/server.test.js`** — `node --test` unit suite over the pure cursor/dedup/echo-guard logic (encode/decode round-trip, strict-after filtering, same-millisecond id dedup, cursor advance, a full seed→poll→restart-resume walk, the `source` matcher's id/content/window/cross-chat cases, and a real-temp-file ledger persistence round-trip). No live Beeper needed — this is the half of the feature that *is* deterministically testable, and it covers exactly the bug-class. Wired into `mcp-test.yml` as a fast `unit` job; `poll_messages` added to the guard-check + smoke-test tool-contract assertions.
  - **Final-id resolution cases** (26 tests now): a read-back tagged by its resolved bridge id; the key acceptance test that **a human re-typing identical text after a resolved send stays `external`** (the bug the resolution fixes); two identical-text sends each matched by their own resolved id; an unresolved entry still caught by the text fallback (safety net preserved); and an `addResolvedId` persist/reload round-trip. The decision logic was POC-validated against the prior matcher to confirm the old behavior mis-tags the human (the test can fail), and the entrypoint supervisor's `API_WAS_UP` gate was POC-simulated across the never-logged-in / half-dead / process-death scenarios.

### Documentation
- **Made the raw `/v1/` contract explicit** (`beeperbox.context.md`, `docs/GUIDE.md`) so direct-API consumers match the MCP layer instead of re-discovering its quirks: the `?limit=N` ~25-item *floor* (it's a lower bound — over-fetch then slice), the client-side cursor-enumeration recipe `poll_messages` implements (no server-side `since=`), and the canonical field heuristics (note-to-self = `participants.total === 1 && items[0].isSelf`; network via `accountID` → `/v1/accounts`; group = `type === 'group'`; `pendingMessageID` is not a stable delivered id).
- `poll_messages`, the `source`/`client_tag` schema fields, and a worked poll-loop pattern documented across `beeperbox.context.md`, `docs/GUIDE.md`, and `docs/PRD.md`.

### Documentation
- **README — added a shared "The bare ecosystem" section** (Core / Optional-reach list covering all six modules: `bareagent` · `bareguard` · `litectx`, plus `barebrowse` · `baremobile` · `beeperbox`). beeperbox sits under optional reach as the messaging member. The same section now ships across all six repos. Docs only — no container/runtime change.

### Fixed — `docker restart` no longer segfaults the display `[PATCH]`
- **`docker restart` reliably wedged the container with a stale Xvfb lock.** `docker restart` re-runs the entrypoint but preserves the container's writable layer, so Xvfb's `/tmp/.X99-lock` from the previous boot survived into the new process. Xvfb then saw display `:99` as "already active", half-initialized it, and **segfaulted** (`(EE) Server is already active for display 99`) — the backend never bound `127.0.0.1:23373`, socat looped on connection-refused, and the container sat stuck in `health: starting`. Only a full `docker compose down && up` (which discards `/tmp`) recovered. The entrypoint now removes the stale `/tmp/.X99-lock` and `/tmp/.X11-unix/X99` before starting Xvfb, so `docker restart` — the natural operation after any config change — is survivable. No runtime-contract change (MCP tools, HTTP API, schemas, ports bit-identical); PATCH per the versioning policy.

### Added — beepertexts is now supervised (no more silent half-dead container) `[MINOR]`
- **The entrypoint supervises Beeper Desktop instead of launching it unattended.** Previously beepertexts was started once with `&`: if its API/renderer process crashed while the Electron launcher lingered, the container looked "up" and the MCP layer (`:23375`) kept answering, but every tool call failed with `-32603 fetch failed` because the API (`:23373`) was gone — a half-dead container that never self-healed. The entrypoint now runs a supervision loop that **relaunches beepertexts if the process dies, and recycles it if the API stays down after having been up** (watching both the PID and `:23373/v1/spec`, since the launcher can outlive its crashed children).
  - **First-run login is protected by an `API_WAS_UP` gate.** Until the user enables "Start API on launch", the API is down *by design*, so the loop only ever recycles-for-API-down once the API has come up at least once this run — a never-logged-in container just runs Beeper steadily and waits for the human (the prior behavior). Clean `docker stop` shutdown (SIGTERM → flush → exit) is preserved.
  - **Tunable / reversible:** `BEEPERBOX_SUPERVISE` (default `1`; set `0` for the old forward-signal-and-wait behavior), `BEEPERBOX_SUPERVISE_INTERVAL` (default `10`s), `BEEPERBOX_SUPERVISE_API_GRACE` (default `6` checks ≈ 60s of API-down before recycle). The Docker `HEALTHCHECK` already probes the API through the socat path, so a genuinely dead backend still marks the container unhealthy; supervision adds the *recovery* the healthcheck alone can't provide.

## [0.5.1] — 2026-05-25 `[PATCH]`

Release-pipeline hardening and documentation. PATCH per the versioning policy — these change how releases are *built and described*, not what the running container does: the MCP tool surface, raw/HTTP API, `Chat`/`Message` schemas, and default ports are bit-identical to v0.5.0, and no client-code edits are required. The headline is that the release path is now **gated on the guard tests** with a `:previous` rollback tag, so a broken upstream Beeper can no longer silently become `:latest`.

### CI / release
- **Releases are now gated on the guard tests.** The publish path (tag push, weekly cron, manual dispatch) builds the image, runs the MCP guard matrix (`scripts/mcp-guard-check.sh`) and the VNC auth probe (`scripts/vnc-auth-check.sh`) against it, and **only pushes `:latest`/semver tags if they pass**. Closes the gap where the weekly rebuild could publish an untested `:latest` — e.g. if an auto-pulled newer Beeper broke startup. On failure the publish is skipped (previous `:latest` stays live as last-known-good) and the run is flagged in its summary.
- **Rolling known-good fallback.** Each successful publish first rolls the current `:latest` to `:previous` (a server-side manifest copy, no rebuild). If a future `:latest` ever misbehaves, `BEEPERBOX_IMAGE_TAG=previous docker compose up -d` drops back to the prior image without needing to know the version number. For a bit-exact pin, use the image **digest** (`@sha256:…`) — semver tags are rebuilt by the weekly cron and are not immutable while they're the newest release.
- **Shared test scripts** (`scripts/mcp-guard-check.sh`, `scripts/vnc-auth-check.sh`) are now the single source of truth for both the PR workflows (`mcp-test`, `vnc-test`) and the release gate, so "what the PR tests" and "what blocks a release" can't drift. The release gate sources these scripts from the latest workflow ref (not the release tag being rebuilt), so the weekly rebuild of an older tag that predates them still runs the current black-box checks against the freshly built image.
- **Known limitation (unchanged):** the gate runs the MCP server standalone (no live Beeper account), so it catches build/startup/guard regressions but **not** Beeper API-shape drift breaking the normalizers. `:previous` is the safety net for that case. `:edge` (master pushes) stays ungated by design.

### Docs
- **Added `docs/PRD.md` — the comprehensive product grounding doc.** Promoted from the prior hardening-only PRD into a full product spec covering purpose, what beeperbox is and explicitly is *not* (non-goals: single-network bots, laptop humans, multi-tenancy, typed SDKs, npm, streaming, in-place auto-update), target users, architecture, the raw-API + 10-tool MCP surface, the security model, the distribution/release model, versioning, release history, roadmap, and known limitations — all grounded in the CHANGELOG and commit history. This is now the reference for what changes are in-scope.
- **Removed `docs/PRD-mcp-http-hardening.md`** — folded into `docs/PRD.md` (§7 security model, §8 release model). The hardening detail is preserved; it's no longer a separate feature spec.
- Clarified in `docs/PRD.md` §6.2 that the `docker exec -i beeperbox …` stdio example uses the *default* container name (`BEEPERBOX_CONTAINER_NAME`-overridable for multi-instance hosts).

## [0.5.0] — 2026-05-24 `[MINOR]`

Security-hardening release — the full audit punchlist (3 HIGH plus the actionable MEDIUM/LOW) closed out. All new behavior is opt-in and backward compatible, with **one exception called out per the versioning policy**: the MCP HTTP transport now validates the `Host`/`Origin` header on every request against a loopback allowlist (the DNS-rebinding defense). Clients reaching `:23375` via `127.0.0.1`/`localhost` — i.e. the published-port default — are unaffected; anyone fronting it with a custom hostname (a reverse proxy) must now set `MCP_ALLOWED_HOSTS`. The MCP tool surface, `Chat`/`Message` schemas, and default ports are unchanged — no client-code edits required otherwise.

### Security
- **MCP HTTP transport gains optional bearer auth + always-on DNS-rebinding protection.** The HTTP transport on `:23375` previously executed any well-formed JSON-RPC request from anyone who could reach the port, with the user's `BEEPER_TOKEN` — the only thing standing between a caller and read/send across every connected network was the `127.0.0.1:` publish in `docker-compose.yml`. Two guards now run on every HTTP request (stdio transport is local-only and unaffected):
  - **`Origin` / `Host` validation** (always on). A `Host` header outside the allowlist (`localhost`, `127.0.0.1`, `::1`, `[::1]` by default) is rejected `403` — this is the DNS-rebinding defense, since a rebound browser request carries the attacker's domain as `Host`. A cross-origin browser request (any `Origin` outside the allowlist) is likewise rejected `403`. Native clients (curl, MCP runtimes) send no `Origin` and a loopback `Host`, so they are unaffected. Set `MCP_ALLOWED_HOSTS` (comma-separated) when terminating a reverse proxy in front.
  - **Bearer token** (opt-in). Set `MCP_AUTH_TOKEN` and every HTTP request must carry `Authorization: Bearer <token>` or get `401`. Left unset, the transport stays open for back-compat and relies on the loopback publish.
  - **Why the listener still binds `0.0.0.0`:** Docker published ports DNAT to the container's interface — a process bound to `127.0.0.1` *inside* the container is unreachable through `127.0.0.1:23375:23375`. Binding loopback would silently break MCP access, so the bind is deliberately unchanged; auth + Host/Origin checks are the defense, not the bind address. (An earlier proposed "default to loopback bind" fix was rejected after empirically confirming it breaks the published port.)
- **Request body cap on the MCP HTTP transport.** A POST body now aborts with `413` once it exceeds `MCP_MAX_BODY` bytes (default 1 MiB) instead of buffering unbounded into memory — closes a trivial memory-exhaustion vector (a 12 MB body previously returned `200` after fully buffering).
- **noVNC/x11vnc gains an optional password.** Set `VNC_PASSWORD` and x11vnc serves RFB security type *VNC authentication* (2) instead of *None* (1), so the noVNC session on `:6080` requires the password before granting control of the Beeper Desktop GUI (and the API token reachable from it). Left unset, the prior password-less behavior is kept — safe only while `:6080` stays loopback-only, the documented compose default. Mirrors the opt-in `MCP_AUTH_TOKEN` pattern.
- **Container privilege-escalation hardening.** `docker-compose.yml` now sets `security_opt: [no-new-privileges:true]`. Beeper Desktop runs as root with `--no-sandbox`, so blocking setuid escalation shrinks the blast radius of a renderer compromise. Verified the full stack (Xvfb, openbox, x11vnc, noVNC, socat, MCP) still boots under the flag. A full non-root + Chromium-sandbox rebuild was considered and rejected as too fragile for a single-tenant container that already trusts Beeper Desktop.
- **Reproducible / verifiable image builds (opt-in).** New `BEEPER_VERSION` and `BEEPER_SHA256` build args pin an exact Beeper AppImage and fail the build on hash mismatch. The default (both unset) keeps the rolling "stable" URL so the image **auto-updates** to the latest Beeper — the weekly cron rebuild depends on this and remains the default. Beeper publishes no independent signature/checksum, so the rolling path is TLS-authenticated only; pinning is the path for builds that need integrity guarantees.

### Added
- Three MCP HTTP transport env vars, all optional and back-compat (unset = prior behavior): `MCP_AUTH_TOKEN` (require a bearer token), `MCP_ALLOWED_HOSTS` (Host/Origin allowlist for reverse-proxy deployments), `MCP_MAX_BODY` (request body cap in bytes). Plumbed through `docker-compose.yml`. Startup banner now prints the auth posture (`OPEN` vs `required`) and the active allowed-hosts list.
- `VNC_PASSWORD` env var (optional, back-compat) to require a password on the noVNC/VNC connection; plumbed through `docker-compose.yml`. The entrypoint prints whether VNC auth is `required` or `OPEN` at startup.
- `BEEPER_VERSION` / `BEEPER_SHA256` Docker build args for pinned, hash-verified, reproducible image builds (default unset = rolling auto-update).

### Verified
- Validated against the running server (`node mcp/server.js`) with a live curl matrix, before/after: unauthenticated `tools/list` → served the full registry **before**, now still `200` when no token is set (back-compat / smoke-test path preserved); `Origin: https://evil.example` → `403`; `Host: evil.example` → `403`; `Origin: http://localhost:3000` → `200`; 12 MB body → `413` (was `200`); with `MCP_AUTH_TOKEN` set, missing/wrong token → `401`, correct token → `200`. Empty `MCP_ALLOWED_HOSTS` (as Compose passes when unset) correctly falls back to the loopback default.
- **CI coverage added.** `.github/workflows/mcp-test.yml` builds the real image, runs the MCP server standalone (no Beeper login needed), and replays the guard matrix (tool contract + `200`/`403`/`413`/`401`); runs on `workflow_dispatch` and PRs touching `mcp/**`, `Dockerfile`, `entrypoint.sh`, or `docker-compose.yml` — passing on GitHub Actions. `.github/workflows/vnc-test.yml` boots Xvfb + x11vnc and probes the RFB handshake to assert `VNC_PASSWORD` unset → security type None (1) and set → VNC auth (2), not None; runs on `workflow_dispatch` and PRs touching `entrypoint.sh`. Both also validated locally in a `debian:12-slim` container (the image base) before landing.
- **Supply-chain hardening verified:** the pinned-URL pattern resolves for both arches (`Beeper-<ver>-x86_64/arm64.AppImage`, HTTP 200), `sha256sum -c` aborts the build on a wrong hash, and the rolling default URL is unchanged. `no-new-privileges` confirmed applied and non-breaking by booting the published image with the flag.

### Security review: closed
All HIGH findings (H1 auth, H2 DNS-rebind/Origin, H3 VNC password) and the actionable MEDIUM/LOW items are resolved. Accepted-by-design residuals, documented here so they're auditable rather than forgotten:
- The default (auto-updating) AppImage download is TLS-authenticated only — Beeper publishes no independent signature; use `BEEPER_VERSION` + `BEEPER_SHA256` for a verified pinned build.
- In-container listeners bind `0.0.0.0` because Docker published ports require it; auth + Host/Origin validation + the loopback publish are the defense, not the bind address.
- The `-32001` error passes the upstream Beeper body verbatim by design, to help the agent self-correct (the consumer is the agent, not a browser; the token is never echoed).

## [0.4.0] — 2026-05-18 `[MINOR]`

Bug-fix-heavy release. Tagged MINOR rather than PATCH because two of the fixes change observable runtime behavior an agent may key off of: `note_to_self` now picks a deterministically different chat for some accounts (no longer the first single-self chat), and the entrypoint now propagates SIGTERM so containers exit cleanly under `docker stop`. The MCP tool surface, HTTP endpoints, default ports, and `Chat`/`Message` schemas are unchanged — no client-code edits required.

### Fixed
- **`note_to_self` no longer leaks onto third-party networks.** The resolver previously matched the first chat with `participants.total === 1 && isSelf === true`, which also catches each platform's saved-messages chat (Telegram "Saved Messages", WhatsApp "Send to yourself", etc.) — if any of those were more recently active than Beeper-native Note to self, agent self-notes would post there instead. Resolver now requires the chat to live on the Beeper-native matrix account and only falls back to a non-matrix single-self chat when no matrix one exists. Inbox-side `is_note_to_self` filtering is unchanged.
- **Clean shutdown on `docker stop`.** Entrypoint now traps SIGTERM/SIGINT and forwards to Beeper Desktop, then re-waits in a loop until the child is fully reaped. Previously bash's `wait` returned early on signal delivery and the container exited before Beeper finished its matrix sync flush / sqlite checkpoint, risking partial writes to `beeperbox_config`. Verified empirically — without the trap, child processes survive parent SIGTERM as orphans.

### Changed
- **Smoke test now probes the MCP server.** `scripts/smoke-test.sh` adds a 5th step that POSTs `tools/list` to `:23375` and walks `result.tools[*].name` via a Python JSON parse, asserting the full set of 10 expected tool names is present. Earlier substring `grep` would have false-positived if a tool was renamed but its old name still appeared in another tool's description — verified by a negative test.
- **JSON-RPC notification compliance.** A notification (no `id`) with a malformed `jsonrpc` field used to receive an error response; now correctly returns no response per the spec. Pure compliance cleanup — no client behavior change expected.
- **`note_to_self` fallback is now loud.** If no Beeper-native matrix single-self chat exists and the resolver has to fall back to a non-matrix single-self chat (third-party saved-messages chat), it writes a warning to stderr instead of silently routing self-notes off-platform. Validated against a mock where only a Telegram saved-messages chat exists — fallback now logs `note_to_self: no Beeper-native matrix chat found; falling back to non-matrix single-self chat …`.

### Docs
- **`docs/GUIDE.md` caveats updated.** Removed stale claims that beeperbox is "POC v0.1.0" and "not multi-arch yet" (current line is v0.4.x; `linux/amd64` and `linux/arm64` have been published since v0.3.0). The Limits section now references the [CHANGELOG](../CHANGELOG.md) versioning policy directly.
- `README.md` version-pin example bumped to `BEEPERBOX_IMAGE_TAG=0.4.0`.
- `beeperbox.context.md` version header, "v0.x.x is a POC" line, and version-compatibility table updated to v0.4.0.

### Dropped paths
- ~~Typed Node client (`@beeperbox/node`)~~ — MCP is the language-agnostic consumption layer; a Node SDK would duplicate that for a small non-agent audience that can already `fetch()` the raw API in ~5 lines. Revisit if someone files an issue.
- ~~Python client (`beeperbox` on PyPI)~~ — same reason.
- ~~Multi-tenant per-request token forwarding~~ — architecturally impossible: Beeper Desktop logs in as one user at a time. Run one container per account (documented in GUIDE as of v0.2.1).
- ~~Standalone npm package (`beeperbox-mcp`)~~ — beeperbox ships as a Docker image; `mcp/server.js` is the container's MCP interface at `/opt/mcp/server.js`. Republishing as an npm wrapper duplicates the distribution channel without serving a real audience (the README's target user runs the container, not a host-side npm wrapper). Reverted from master at `670f8c9`.

## [0.3.3] — 2026-05-13 `[PATCH]`

Two bugfixes for first-time installs, both reported in [#1](https://github.com/hamr0/beeperbox/issues/1) by [@ccailly](https://github.com/ccailly). No runtime-contract change — MCP tool surface, HTTP endpoints, ports, and schemas are bit-identical to v0.3.2; this is PATCH by the policy above.

### Fixed
- **Black VNC screen on first boot.** Recent Beeper Desktop builds bail in their crash-reporter init when the GPU process is disabled, leaving Xvfb stuck on the openbox background. Dropped `--disable-gpu` from the Beeper launch flags and added `libgl1-mesa-dri` to the image so Electron has a software GL driver to fall back to. The container still has no real GPU — Mesa's `swrast` software rasterizer handles GL; the only thing that changed is that Beeper's GPU process no longer aborts the renderer.
- **API unreachable from outside the container.** The socat forwarder dialed `[::1]:23373` over IPv6, which silently dropped traffic on hosts (or container runtimes) where the v6 loopback isn't routable — the `0.0.0.0:23380` listener accepted connections but the forwarder could never complete the upstream leg, so `curl http://localhost:23373/v1/info` from the host hung or reset. Switched both the socat forwarder and the MCP server's default `BEEPER_API` to IPv4 `127.0.0.1:23373`. Beeper Desktop's API listens on both loopback families, so IPv4 is the more portable target.

### Changed
- `docs/GUIDE.md` troubleshooting probe (`docker exec beeperbox curl -sf http://[::1]:23373/v1/info ...`) updated to use `127.0.0.1` to match the new forwarder target and to work on hosts with IPv6 disabled.
- `docs/GUIDE.md` "Desktop API binds to `[::1]:23373`" caveat in *Limits* rephrased — the binding is loopback-only, and our forwarder targets it via IPv4 for portability.
- `beeperbox.context.md` version header bumped to v0.3.3 and the version-compatibility table extended.

### Verified
- Local amd64 build from a clean cache produces a healthy container in ~15s; `curl http://localhost:23380/v1/info` from inside the container and `curl http://localhost:23373/v1/info` from the host both return 200.
- noVNC at `http://localhost:6080/vnc.html` now renders the Beeper Desktop login on first boot instead of a black canvas.

## [0.3.2] — 2026-04-14 `[PATCH]`

Packaging and release-workflow changes only. The running container is bit-identical to v0.3.1; this bump is PATCH by the policy above (no runtime contract changes).

### Changed
- Default consumption is now **pull a pre-built image from GHCR**, not clone-and-build. `docker-compose.yml` references `ghcr.io/hamr0/beeperbox:${BEEPERBOX_IMAGE_TAG:-latest}` so `curl -LO .../docker-compose.yml && docker compose up -d` is all a user needs — no clone, no multi-minute Beeper AppImage download on every host. Pin to `:0.3.2`, `:0.3`, or `:0` for reproducibility; `:latest` tracks the newest release; `:edge` tracks master and may break. A new `docker-compose.dev.yml` overlay restores `build: .` for developers and air-gapped setups (`docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build`).
- `.github/workflows/release.yml` extended from "tag push only" to three triggers: (1) tag push publishes the semver tags + `:latest` as before; (2) push to master publishes `:edge`; (3) weekly cron (Mon 06 UTC) resolves the newest `v*.*.*` tag via `git ls-remote`, checks out that ref, and re-pushes all the released tags — so the bundled Beeper AppImage stays current on `:latest` without requiring a code release. Release metadata now also emits the major-only tag (`:0`) alongside `:X.Y.Z` and `:X.Y`.
- `beeperbox.context.md` bareagent integration section updated to match the v0.6.1 `createMCPBridge` API (replaces the older `discoverMcpServers` shape): discovery reads `.mcp.json` from the project root, tool names are namespaced `beeperbox_*`, and `.mcp-bridge.json` is auto-generated on first run with every tool set to `allow` — users edit it to `deny` what they don't want.
- README rewritten: removed internal architecture diagram, socat/noVNC implementation notes, persistent-data section, and verbose caveats — all of that moved to (or already lived in) `docs/GUIDE.md`. README now leads with a sharper "When to use and when not to" positioning: **if you only need Telegram, don't use this** (use a Telegram-first framework like openclaw); **if you need reach across 50+ messengers through one container, this is for you**. Status line bumped to v0.3.1, stale `:23374` example refs removed where they were presented as the default (the real default is `:23373`; `:23374` is only documented as the override for dev hosts that already run native Beeper Desktop). Roadmap trimmed: typed Node and Python clients dropped as next-in-line items with an honest explanation — MCP already covers language-agnostic consumption, and non-agent HTTP clients can hit the raw API in ~5 lines of vanilla `fetch` / `urllib` without an SDK. Revisit only if someone files an issue.
- `docs/GUIDE.md` MCP tools reference stub that still said "currently list_inbox, more coming in v0.2.0+" updated to list all 10 live tools.
- `beeperbox.context.md` version header bumped from v0.2.0 to v0.3.1 with the architectures column explicit.
- `.gitignore` extended to cover editor swap files (`.*.kate-swp`, `.*.swp`, `.*.swo`, `*~`) and scoped `.env.*` files so multi-instance deployment env files don't accidentally land in git.

## [0.3.1] — 2026-04-13 `[PATCH]`

Fixes the v0.3.0 arm64 cross-build failure. No user-visible behavior change beyond "the arm64 variant now actually builds and publishes".

### Fixed
- Dockerfile no longer runs the Beeper AppImage's launcher (`./file --appimage-extract`) to self-extract. Instead, it finds the embedded squashfs offset and extracts it directly with `unsquashfs -o <offset>`. Type 2 AppImages run their launcher stub as a real ELF binary, and that exec doesn't work cleanly under QEMU user-mode emulation during `docker buildx` cross-arch builds — v0.3.0's arm64 stage failed with `Exec format error` even on GitHub Actions runners, not just on the Fedora dev host.
- The squashfs magic `hsqs` occurs naturally inside the AppImage's ELF code/data too, so the first grep match is often a false positive. The Dockerfile now iterates every candidate offset and picks the first one where `unsquashfs -s` can read a valid superblock.
- Added `squashfs-tools` to the apt install list.

### Verified
- Native amd64 build succeeds via `docker compose build` with the new extraction path; container boots healthy in ~15s; both the raw Beeper API (`/v1/info`) and the MCP server (`tools/list`) return 200.
- Local amd64 test was the minimum sanity check; the arm64 cross-build happens on GHCR via the release workflow as part of this tag push. Previous v0.3.0 release failed at the `--appimage-extract` step during the arm64 stage; this fix removes the AppImage launcher from the build entirely.

## [0.3.0] — 2026-04-13 `[MINOR]`

**Superseded by v0.3.1 due to a cross-build arm64 failure — do not pull `ghcr.io/hamr0/beeperbox:0.3.0`; use `0.3.1` or `latest`.**

New architecture support (`linux/arm64`) is a runtime capability add — MINOR per the versioning policy. Multi-arch image. `ghcr.io/hamr0/beeperbox:0.3.0` and `:latest` are now published as a multi-platform manifest containing both `linux/amd64` and `linux/arm64`, so Raspberry Pi 4/5, Oracle Cloud's free ARM tier, Hetzner CAX-series ARM VPSes, AWS Graviton, and Apple Silicon Macs can pull the native-arch variant automatically with no code changes.

### Added
- `Dockerfile` reads the `TARGETARCH` buildx arg and selects the matching Beeper Desktop AppImage from Beeper's CDN: `TARGETARCH=amd64` → `linux/x64/stable`, `TARGETARCH=arm64` → `linux/arm64/stable`. Both URLs verified live against `api.beeper.com` (HTTP 302 → Beeper-4.2.715-x86_64.AppImage / Beeper-4.2.715-arm64.AppImage). Unknown `TARGETARCH` values fail the build with a clear error message.
- `.github/workflows/release.yml` gains `docker/setup-qemu-action@v3` (with `platforms: linux/amd64,linux/arm64`) and passes `platforms: linux/amd64,linux/arm64` to the `docker/build-push-action` step. Build cache is reused across both platforms via the existing GHA cache backend. GHCR receives a single multi-arch manifest per tag.
- Documentation: new "Architectures" row in the version-compatibility section (GUIDE + context file) noting that `docker pull ghcr.io/hamr0/beeperbox:latest` now works on both amd64 and arm64 hosts automatically.

### Changed
- Image tags `0.3.0`, `0.3`, `0`, and `latest` on GHCR are now multi-arch. Hosts pull the variant matching their CPU architecture with no flags needed. Users who need to force a specific variant can pass `--platform linux/arm64` to `docker pull`.

### Verified
- Local amd64 build via `docker buildx build --platform linux/amd64 --load` completes successfully with the new TARGETARCH switch — proves the Dockerfile change doesn't break the native path for existing users.
- arm64 local build was attempted but blocked by this host's missing `qemu-user-static` package (Fedora default). The real arm64 validation happens in the GHCR release workflow on GitHub Actions runners, which include QEMU by default via `setup-qemu-action@v3`.
- Beeper Desktop's download CDN confirmed to serve a native `ELF 64-bit LSB executable, ARM aarch64` at the arm64 URL (218MB), so the Dockerfile just needs to hit the right URL per architecture.

### Known limitations
- No `linux/arm/v7` (32-bit ARM) — Beeper does not publish a 32-bit ARM AppImage, so Raspberry Pi 2/3 and 32-bit Pi 4 OS installs are not supported. Install Raspberry Pi OS 64-bit on those devices.
- Image size on disk is still ~1.9GB per architecture; the multi-arch manifest doesn't reduce per-platform footprint, it just picks the right one for your host.

## [0.2.1] — 2026-04-13 `[PATCH]`

Docs-only release. No code changes, no image rebuild strictly required (the v0.2.0 image still works), but the GHCR workflow republishes on tag push.

### Added
- `docs/GUIDE.md` gains a "Read-only vs read-write tokens" subsection under "Create an access token" explaining how Beeper Desktop's "Allow sensitive actions" toggle gates write operations at token creation time. Read-only tokens can call the 6 read tools (`list_inbox`, `list_unread`, `read_chat`, `get_chat`, `search_messages`, `list_accounts`); write tools (`send_message`, `note_to_self`, `react_to_message`, `archive_chat`) return `401 Unauthorized`. No beeperbox code needed — scope is enforced inside Beeper Desktop itself.
- `docs/GUIDE.md` gains a new top-level "Running multiple instances on one VPS" section with the `docker compose -p <project> --env-file .env.<n>` pattern, per-instance env-override examples for three customers, a density table (Oracle Cloud free tier fits 20+, Hetzner CAX21 fits 6-8, etc.), orchestration notes (manual for 2-3, shell script for 5+, Swarm/k8s for 20+), and an explicit "why multi-tenant-in-one-container is not a feature" explanation.
- `beeperbox.context.md` gains matching shorter sections: read-only vs read-write token table, multi-tenancy explanation, density rule of thumb.

### Changed
- v0.2.0 CHANGELOG security note corrected — removed the misleading claim that "multi-tenant per-request token forwarding is a v0.3 item". That feature is dropped entirely; the honest architectural answer is "run one container per Beeper account".

## [0.2.0] — 2026-04-13 `[MINOR]`

First release with an opinionated Model Context Protocol server inside the container — 10 new runtime tools and a new transport. MINOR per the versioning policy. (Also changed the default host port from `23374` to `23373`, which is technically a breaking change; acceptable under semver §4 while `MAJOR == 0` but called out here for the record.) beeperbox is now consumable by any AI agent runtime that speaks MCP (Claude Code, Cursor, Cline, Continue, bareagent, etc.) over either HTTP or stdio transport — the LLM sees 10 semantic tools for multi-messenger operations and never has to touch raw Beeper Desktop API endpoints.

### Added

**MCP server**
- Opinionated MCP server inside the container, vanilla Node, zero npm deps, single-file `mcp/server.js` (~400 lines). Wraps Beeper Desktop's raw `/v1/*` HTTP API with 10 semantic tools, 2 normalized schemas (`Chat` and `Message`), and a note-to-self vs inbox split so agents never accidentally pollute customer conversations with command-channel messages.
- **Two transports, interchangeable**, both in the same process, picked at startup via `--stdio` argv flag:
  - **HTTP** (default, always-on): JSON-RPC 2.0 over POST on `127.0.0.1:23375` (env-overridable via `BEEPERBOX_MCP_PORT`). Started by the entrypoint. Use case: remote agents, multi-tenant SaaS, cross-container setups, cloud-hosted agent runtimes.
  - **stdio** (on demand): newline-delimited JSON-RPC over stdin/stdout. Stdout reserved for the protocol; all logging goes to stderr. Invoked via `docker exec -i beeperbox node /opt/mcp/server.js --stdio`. Use case: Claude Code, Cursor, Cline, bareagent, or any MCP client that spawns the server as a local subprocess.

**10 tools** (all verified end-to-end against a live Beeper account during development, one commit per tool for clean rollback):
- `list_accounts` — discover which messaging platforms are connected (returns `network` slug + `network_label` human name per account)
- `list_inbox` — top recently active chats, note-to-self filtered out
- `list_unread` — same as list_inbox but only chats where `unread_count > 0`
- `get_chat` — fetch one chat by ID, same `Chat` schema as list_inbox
- `read_chat` — last N messages from a chat, oldest-first within the page, each message carries `chat_id` + `network` + `network_label` for grounding
- `search_messages` — full-text across all chats; Beeper's response includes a `chats` map so hits resolve their network metadata in one round-trip, no N+1 fetches
- `send_message` — send text to a chat by ID, optional `reply_to_message_id`, returns Beeper's `pendingMessageID`
- `note_to_self` — send to the bot's own note-to-self chat with **auto-resolved chat ID**; the dedicated command/control channel for the agent, cached after first lookup, excluded from inbox views
- `react_to_message` — add an emoji reaction (unicode, shortcode, or custom key)
- `archive_chat` — archive or unarchive a chat; substituted for `mark_as_read` because Beeper Desktop does not expose a mark-as-read endpoint (the description explicitly tells the LLM this and names archive as the closest primitive for the "I am done with this conversation" pattern)

**Normalized schemas** — two shapes the LLM learns once and reuses everywhere:

```
Chat:     { id, title, network, network_label, is_group, is_note_to_self, last_message_at, unread_count }
Message:  { id, chat_id, network, network_label, sender{id, name, is_self}, text, type, timestamp, reply_to }
```

- Every chat and every message carries both `network` (machine slug: `whatsapp`, `telegram`, `discord`, etc.) and `network_label` (human: `"WhatsApp"`, `"Telegram"`, `"Discord"`, etc.)
- Network normalization driven by `/v1/accounts` (which already returns clean human-readable names); chat bridge IDs are parsed as a fallback
- `NETWORK_SLUGS` lookup table maps Beeper's display names to clean lowercase slugs: `whatsapp`, `imessage`, `telegram`, `signal`, `discord`, `slack`, `instagram`, `facebook`, `linkedin`, `gmessages`, `twitter`, `matrix`, `beeper`. Unknown networks fall back to alphanumeric-stripped lowercase of the Beeper label.

**Infrastructure**
- `nodejs` added to the Dockerfile (~80MB image growth, 4% on top of the existing 1.91GB). Zero npm deps; the server uses Node's built-in `http`, `fetch`, `crypto`, and stdlib only. No `package.json`, no `node_modules`, no supply-chain surface.
- `BEEPER_TOKEN` env var plumbed through `docker-compose.yml`. Customers save the token to a `.env` file next to `docker-compose.yml` (gitignored), and `docker compose up -d` picks it up. Setup is one-time — token survives container rebuilds, restarts, and host reboots.
- New port published: `127.0.0.1:23375 → 23375` for the MCP HTTP transport, env-overridable via `BEEPERBOX_MCP_PORT`.

**Documentation**
- `docs/GUIDE.md` gains a new top-level "Quick setup (10 minutes, one-time)" section walking users linearly from `git clone` → noVNC login → enable API → create token → `.env` file → `docker compose up -d` → verify → test MCP.
- Full token-creation walkthrough covering the real Beeper Desktop UI path (Settings → Developers → Approved Connections → +), the "allow sensitive actions" + "expiry never" choices, the noVNC-clipboard-workaround (paste token into Note to self, copy on your phone), the `.env` file pattern, the `up -d` vs `restart` gotcha (compose only re-reads env on `up -d`), and a token-survival matrix.
- New "MCP tools reference" section with all 10 tools, their required parameters, and worked curl + Claude Code + bareagent configuration examples.
- Added facts for common footguns: (a) Beeper Desktop syncs the top ~20 most recently active chats by default — older chats need pinning or search; (b) you can pair beeperbox with a Beeper account already configured on your phone — bridge state lives on Beeper's servers, so existing WhatsApp/Signal/etc. bridges inherit automatically.
- New `## Ports` section explaining the env-override pattern, container-vs-host port namespace separation (why container internal ports never collide with host ports), and `docker port beeperbox` for confirming the running mapping.

### Changed
- `docker-compose.yml` host ports are env-overridable with sensible defaults: `BEEPERBOX_HOST_PORT` (default `23373`, the canonical Beeper port), `BEEPERBOX_NOVNC_PORT` (default `6080`), `BEEPERBOX_MCP_PORT` (default `23375`). Previously the API was hardcoded to `23374` because the original test environment had a native Beeper Desktop on `23373`. The new default works for the common case out of the box; dev machines that already run native Beeper just pass `BEEPERBOX_HOST_PORT=23374 docker compose up -d`. One file, one toggle, no spaghetti.
- README and `docs/GUIDE.md` audience statement tightened: beeperbox is for **autonomous agents that need messaging reach without a human at a Beeper Desktop**. Laptop users with Beeper Desktop installed locally already have Beeper's native HTTP API and MCP server — they are explicitly not the target audience and the docs say so. This sharpening is doc-only — no behavior change.

### Fixed
- Five real-Beeper-API field-shape bugs found by testing the normalizer against live data before committing the initial `list_inbox` implementation:
  - `?limit=N` is ignored by Beeper (returns ~25 minimum) → slice client-side after normalization
  - Network is NOT in the room ID → it lives in `chat.accountID` and maps to `/v1/accounts[].network`; cached on first use
  - `lastActivity` is camelCase, not `last_activity`
  - Group flag is `type === 'group'`, not `isGroup`
  - Note-to-self detection: `participants.total === 1 AND items[0].isSelf === true` (catches both Beeper-native Note to self and each platform's saved-messages chat like Telegram Saved Messages and WhatsApp Send to yourself)
- `send_message` v1 returned empty `message_id` — fixed to read Beeper's `pendingMessageID` field (verified against the OpenAPI `SendMessageOutput` schema) in v2 before commit.
- `beeperFetch` refactored to support `method + body` for POST/DELETE endpoints and to handle empty-body responses (archive returns 200 with no JSON body → return `null` instead of throwing on `r.json()`).
- Stdio transport's `process.exit(0)` on stdin close was eagerly killing pending async tool handlers — removed. The Node event loop now exits naturally once all in-flight `fetch()` calls settle.

### Security
- No changes since v0.1.0. Published ports remain bound to `127.0.0.1` only. The MCP server inherits the same Bearer-token auth model as the raw Beeper API via the `BEEPER_TOKEN` env var. Read-only vs read-write token scoping is available today via Beeper Desktop's own "Allow sensitive actions" toggle — no beeperbox-side flag needed; documented in GUIDE + context file in v0.2.1.

### Verified
- Every MCP tool tested end-to-end against live Beeper data across 4 real accounts (Matrix, Discord, LinkedIn, Telegram)
- Stdio transport: 3 concurrent in-flight requests (initialize + tools/list + tools/call list_accounts) all return correctly via `docker exec -i` pipeline
- HTTP transport: same 3 requests return correctly via `curl -X POST http://localhost:23375`
- Image rebuilds cleanly, container boots, all smoke-test steps pass

## [0.1.0] — 2026-04-13 `[MINOR]`

First working proof-of-concept. Initial release. Headless Beeper Desktop in a Debian 12 container, one-time browser login, persistent local HTTP API.

### Added
- `Dockerfile` on `debian:12-slim` with Xvfb, openbox, x11vnc, noVNC, websockify, socat, and all Beeper Desktop Electron runtime deps
- `entrypoint.sh` orchestrating virtual display → window manager → VNC → noVNC → Beeper Desktop → socat forwarder → API readiness check
- Beeper Desktop AppImage extraction at build time (avoids FUSE requirement at runtime)
- `socat` forwarder bridging Beeper's IPv6-loopback-only API (`[::1]:23373`) to `0.0.0.0:23380` so Docker port mapping can reach it
- `docker-compose.yml` with `restart: unless-stopped`, persistent volume for Beeper config, localhost-bound port mappings `127.0.0.1:6080` (noVNC) and `127.0.0.1:23374 → :23380` (API)
- Docker `HEALTHCHECK` directive probing `http://127.0.0.1:23380/v1/info` every 30s with a 90s start-period. Probe goes through the socat forwarder — same path external clients use — so both a crashed Beeper API and a crashed forwarder mark the container unhealthy. Orchestrators (compose, k8s, systemd) can now observe degraded containers; plain Docker needs an autoheal sidecar to auto-restart on unhealthy, Swarm/Kubernetes do it natively. Process-death recovery is already covered by `restart: unless-stopped` + the entrypoint's `wait $BEEPER_PID`.
- `README.md` with architecture diagram, quick-start, port table, and roadmap
- `docs/GUIDE.md`: long-form user guide covering install, first-run login, access token creation (manual + OAuth2 PKCE), API examples in curl / vanilla Node / vanilla Python, VPS deployment patterns (SSH tunnel, Tailscale, Caddy reverse proxy with TLS + basic auth), operating commands, upgrading, a troubleshooting tree for the common symptoms, the two-layer security model, and known limits
- `scripts/smoke-test.sh`: repeatable end-to-end check that builds the image, starts the container, waits for `(healthy)`, and asserts `/v1/info` reports `"status":"running"` — exits non-zero with a clear reason on any failure
- `.github/workflows/release.yml`: GitHub Actions workflow that builds the image on semver tag push (`v*.*.*`) and publishes to GHCR at `ghcr.io/<owner>/beeperbox:<version>` + `:latest`, with buildx layer caching
- `.dockerignore` excluding docs, `.git`, `.github`, `.claude`, and markdown so build contexts stay small
- `LICENSE` (MIT)

### Security
- Published ports bound explicitly to `127.0.0.1` instead of Docker's `0.0.0.0` default. Before this, on a VPS with a public IP both the API and noVNC UI were reachable from the open internet — the Bearer token was the only control on the API and noVNC had no auth at all, so anyone hitting `:6080` could take over Beeper Desktop. After this change, only processes on the same host can reach the ports. Remote access now requires a deliberate opt-in (SSH tunnel, Tailscale/Wireguard, or a TLS-terminating reverse proxy with auth in front) — all three are documented in `docs/GUIDE.md`.

### Verified
- Image builds clean on Fedora 43 + Docker CE 29.3.1
- Container boots Beeper Desktop headless, Matrix sync loop stable, WhatsApp bridge reachable
- Browser-based first-run login via `http://localhost:6080/vnc.html` works
- After enabling **Settings → Developers → Enable API + Start API on launch**, `curl http://localhost:23374/v1/info` returns the Beeper Desktop info payload
- Config volume persists login across container restarts
- Healthcheck transitions `starting → healthy` within the 90s start-period with `FailingStreak: 0`
- All three failure modes (API down, API error, forwarder down) produce non-zero curl exit codes and flip the healthcheck
- Localhost-only port binding: `curl localhost:23374 → 200`, `curl <LAN-IP>:23374 → connection refused`
- `scripts/smoke-test.sh` completes 4/4 checks against a fresh build

### Known limitations
- Image size ~1GB, idle RAM ~500MB (Electron + Chromium are the bulk; Alpine is not a drop-in replacement — musl breaks Chromium)
- Beeper API binds to `[::1]:23373` inside the container and is not configurable; socat workaround is required
- Some bridges (notably WhatsApp on-device) log harmless `no bridge event found` backup errors during initial sync — safe to ignore
- x86_64 only — arm64 multi-arch build is on the roadmap
- Single user per container — multiple Beeper accounts need multiple containers with separate volumes and ports
- No streaming subscriptions — the Beeper Desktop API is request/response; real-time updates require polling or the advanced MCP path
