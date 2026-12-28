# BetterRail Remote

The host dials the standalone betterrail-relay service via WSS. Only the optional integration tests import a trusted local server checkout specified by BR_RELAY_DIR.

The CLI owns device keys, invitations, enrollment and revocation. TLS 1.3 over the WebSocket stream proves possession of self-signed keys. Peer certificates are pinned before application access. The only enrollment exception is a new client presenting an invitation secret inside the pinned connection and confirmed on the host against the client's displayed fingerprint. Pairing never opens an engine connection. Each device has a separate route and one concurrent tunnel.

HTTP/2 CONNECT multiplexes fixed loopback TCP streams over the authenticated session. The client exposes a gated loopback HTTP/WebSocket gateway for the stock BetterRail UI. No protocol changes, filesystem sharing with the relay, arbitrary destinations, engine imports, cloud accounts or access levels. A paired browser client has full host authority. Only the local CLI manages pairing. Dependencies are Node built-ins, ws, qrcode-generator and local OpenSSL for certificate generation.

The optional browser onboarding page runs on loopback and decodes camera frames locally using jsQR.

Native clients select br-mobile/1 via ALPN at enrollment. The host persists this constraint and rejects a browser downgrade for that key. mobile.mjs maps length-prefixed UTF-8 JSON to the local engine WebSocket and accepts only project/workspace listing, chat/session creation, session state, snapshots, nudge, pause, abort, TODO and Intercom. It drops unrelated pushes and limits transcript pages to 500 messages and 2M characters. Agent prompts still carry the authority of the agent. The relay has no dependency on this framing.
