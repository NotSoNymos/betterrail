---
id: submodule-server-spec
type: submodule-design
status: active
title: spec — worktree spec-graph reads
parent: module-server
depends-on: [module-contracts]
references: [module-spec-graph]
tags: [spec-viewer, public-surface-checked]
---

## Responsibility

Serve the Specs panel, project setup and palette from one asynchronous index per worktree root.
Only the host's background reads prune literal directories from `.thinkrail/watch-exclude`.
The host lazily builds a snapshot, shares concurrent reads, and keeps at most eight completed roots.
Markdown events, directory changes, rule edits and incomplete change lists mark it dirty.
The next read revalidates it. A 60 second TTL covers missed watcher events, including an unavailable
watcher. A change during a scan prevents that result from being marked fresh. An evicted scan cannot
publish into its replacement. The graph waits for a cold or stale scan. Welcome may open before a workspace watcher exists,
so its one-time project setup check joins any pending scan or revalidates the root. Palette reads
can use the previous snapshot while waiting and tokenize sections only on demand for up to four roots.

## Boundary

- `specGraph` maps graph nodes to the wire DTO. Unknown workspaces reject.
- `projectHasSpecs` reports durable specs and ignores task specs. Failures return false.
- `specSnapshot` and `specSections` expose search results and a pending rebuild promise.
- `evictSpecRoot` drops a removed root. `invalidateSpecSnapshot` marks relevant changes.
- **Public surface (barrel):** `specGraph`, `projectHasSpecs`, `specSnapshot`,
  `invalidateSpecSnapshot`, `evictSpecRoot`, `specSections`, `SpecSnapshot`, `SpecSnapshotEntry`,
  `SpecSections`, `SpecSectionHit`.
- **Allowed deps:** `watch` (directory exclusions), `persistence` (workspace lookup); `contracts` (DTOs); **`pi-spec-graph/core`** (the
  pi-free read model — the one host-side value-import of the extension package, sanctioned in
  `module-spec-graph`).
- **Forbidden:** `host`; other sibling features; `pi-spec-graph`'s extension entry or `tools/` (pi-coupled);
  any pi package.
