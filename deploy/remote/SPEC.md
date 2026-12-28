# BetterRail Remote

Standalone Node sidecars outside the Bun workspace. The relay matches two outgoing WebSockets by an opaque 256-bit route. It authenticates host registrations, never terminates the inner TLS and cannot select a destination on the host. A compromised relay can observe metadata, block traffic or force reconnects.

The CLI owns device keys, invitations, enrollment and revocation. TLS 1.3 over the WebSocket stream proves possession of self-signed keys. Peer certificates are pinned before application access. The only enrollment exception is a new client presenting an invitation secret inside the pinned connection and confirmed on the host against the client's displayed fingerprint. Pairing never opens an engine connection. Each device has a separate route and one concurrent tunnel.

HTTP/2 CONNECT multiplexes fixed loopback TCP streams over the authenticated session. The client exposes a gated loopback HTTP/WebSocket gateway for the stock BetterRail UI. No protocol changes, filesystem sharing with the relay, arbitrary destinations, engine imports, cloud accounts or access levels. Each trusted client has full host authority. Only the local CLI manages pairing. Dependencies are Node built-ins, ws, qrcode-generator and local OpenSSL for certificate generation.

Compose supports the existing external proxy network directly, or an optional TCP edge on that network forwarding only to a certificate-verified TLS listener on the LAN PC. The LAN certificate and inner device identities are independent. The edge never reads device keys or needs an engine volume. Camera scanning uses jsQR served locally on an ephemeral loopback origin. No camera frames leave the browser.
