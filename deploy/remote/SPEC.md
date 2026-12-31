# BetterRail Remote

The host dials the standalone betterrail-relay service via WSS. Only the optional integration tests import a trusted local server checkout specified by BR_RELAY_DIR.

The CLI owns device keys, invitations, enrollment and revocation. TLS 1.3 over the WebSocket stream proves possession of self-signed keys. Peer certificates are pinned before application access. The only enrollment exception is a new client presenting an invitation secret inside the pinned connection and confirmed on the host against the client's displayed fingerprint. Pairing never opens an engine connection. Each device has a separate route and one concurrent tunnel.

HTTP/2 CONNECT multiplexes fixed loopback TCP streams over the authenticated session. The client exposes a gated loopback HTTP/WebSocket gateway for the stock BetterRail UI. No protocol changes, filesystem sharing with the relay, arbitrary destinations, engine imports, or cloud accounts. A paired browser client has full host authority. Only the local CLI manages pairing. Dependencies are Node built-ins, ws, qrcode-generator and local OpenSSL for certificate generation.

The optional browser onboarding page runs on loopback and decodes camera frames locally using jsQR.

Native clients select br-mobile/1 via ALPN at enrollment. The host persists this constraint and rejects a browser downgrade for that key. mobile.mjs maps length-prefixed UTF-8 JSON to the local engine WebSocket and accepts only project/workspace listing, chat/session creation, session state, snapshots, nudge, pause, abort, TODO and Intercom. It drops unrelated pushes and limits transcript pages to 500 messages and 2M characters. Agent prompts still carry the authority of the agent. The relay has no dependency on this framing.

R9.2 requires an expiring grant with a pinned transport. Browser forwarding requires explicit enrollment and a runtime flag. Mobile welcome carries security=2, role and allProjects. The host derives workspace and session membership from engine lists per tunnel, rebuilds RPC parameters and filters replies and pushes. Viewer is read-only, operator may also control runs and developer may also create sessions and submit prompts. Since R9.2.1 explicit developer enrollment or re-grant sets directPrompts=true. The host checks both role and the persisted flag, publishes the effective value in welcome and rate-limits direct sends per grant across reconnects. Only legacy developer records still use per-request approval. A policy change invalidates the tunnel. A separate service account owns state, with optional systemd encrypted identity injection. This boundary cannot sandbox local agents or redact secrets from allowed conversations.

## R9.3

A Linux system socket supplies a loopback-only administration listener on fd 3. The service runs as betterrail-remote. Its separate web origin owns authentication, device state, QR display and configuration. Only the local Settings frame may embed it. No management method is exposed through engine RPC, the browser gateway, or the relay. The installer stores the digest of a random management code in root-owned storage. Short-lived bearer sessions live in memory. Do not send secrets, device data or messages to the embedding page.

The daemon starts unconfigured. Disabling access persists across restarts, aborts enrollment, stops registrations and closes existing channels. This does not cancel engine work. Device grants and expiring invitations share the CLI policy. The controller reads the local project list on demand and never accepts an engine URL from the browser. The service account retains the identity and host token. The optional TPM credential remains authoritative. The native wire protocol is unchanged.

R9.6 uses a dedicated loopback WebSocket at /tabs for the local web UI. The host verifies the
engine origin and listener host, projects only authorized placements and forwards scoped
developer edits to the current desktop. A change requires a matching snapshot revision and
an acknowledgement. No persisted queue, command replay or access to panel administration.

R9.8.4. A scoped tunnel may request open tabs first. The desktop layout only narrows the
engine-authorized results. Workspace indexes are connection-local, invalidated on membership
changes, and never confer access. A history resume stamp covers the projected rows, not tool
bodies. The host checks a matching prefix before sending a suffix and resets on divergence.

## R9.8.5

In open-only mode, group desktop IDs plus the active phone chat by workspace. The engine is authoritative for membership. A partial selection is never a full directory cache hit. Older engines may return extra rows, which are filtered before authorization.

## R9.8.7

Reassemble bounded engine slices under the existing session ACL. Preview is a read of the current watch, guarded by scope and token. No file path RPC. A failed watch must not terminate the control connection.
