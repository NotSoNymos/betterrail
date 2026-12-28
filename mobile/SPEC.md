# Mobile

Standalone Android Gradle root. No imports from the web app, Node host or Bun workspace. Device.kt owns Android Keystore and the private profile. Transport.kt consumes br9 invitations, connects over WSS, pins the inner TLS peer, presents the client certificate and exchanges bounded length-prefixed JSON over br-mobile/1. A short-lived loopback socket pair feeds encrypted bytes to the platform TLS stack. No HTTP listener, WebView or agent credentials.

RailModel.kt owns the session cache, RPC correlation, explicit mutations, reconnect and refresh. Reconnection reloads state and never resends writes. MainActivity.kt renders Compose panes, scanner and controls. The app speaks to deploy/remote/mobile.mjs on an authorized PC via a relay that only forwards encrypted bytes. Changes to protocol or projection require a matching host test and mobile tests.
