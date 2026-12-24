# Specification: Embedded OpenCode Rune Web UI & Same-Session CLI Switching

- **Status:** Milestone 1 Implemented (Ready for Dogfooding)
- **Date:** 2026-12-23
- **Target Branch:** `dev`
- **Target OpenCode Version:** OpenCode v2.6+ (Rune desktop/web architecture; v1 remains CLI-only)

---

## 1. Overview & Motivation

OpenCode v2.6.0 (released December 17, 2026) replaced its Electron/SolidJS desktop client with **Rune**, a Rust UI framework compiled natively for desktop and to **WebAssembly (`app_bg.wasm`)** for the browser-served web UI (`opencode serve` / `opencode service`). Both the CLI TUI and the Rune Web UI share a single local background daemon (`~/.local/state/opencode/service.json`) and live session store.

This specification defines a major expansion of `obsidian-opencode`:

1. **Add an embedded OpenCode Rune Web UI view** inside `obsidian-opencode` using a sandboxed Electron `<webview>` attached to the user's existing local OpenCode v2 background service.
2. **Add deterministic CLI ↔ Web UI same-session switching** so users can move an active session (`ses_...`) between the terminal TUI and the Rune GUI in place without losing context.
3. **Ship in two gated milestones** to avoid over-engineering:
   - **Milestone 1 (Ship & Dogfood First):** Stock Rune Web + same-session switching with zero Rust/WASM build pipeline and zero extra asset downloads.
   - **Dogfooding Checkpoint:** Use Milestone 1 in daily real-vault workflows for several days to evaluate which gaps actually hurt in practice.
   - **Milestone 2 (Gated / Optional):** If dogfooding justifies it, layer an optional downloaded patched Rune WASM bundle (modeled on `obsidian-t3code`) for full vault-native integration, with automatic fallback to stock Rune Web on version mismatch.

---

## 2. Locked Design Decisions

| # | Area | Decision |
|---|---|---|
| Q1 | Product vehicle | Evolve **`obsidian-opencode` in place** (keep plugin ID `opencode`, existing users, and CLI fallback), with Web UI code cleanly decoupled so it can be evolved or extracted independently. |
| Q2 | OpenCode version & server ownership | Target **OpenCode v2.6+ (Rune) exclusively** for Web UI (no pre-Rune v1 or v2.5 SolidJS web support). Attach to the user's shared local `opencode service` via `service.json`; offer optional one-click `opencode service start` if stopped; never spawn or patch a private server. |
| Q3 | Integration ceiling | **Plugin-first, minimal-patch ceiling** targeting the high-value `obsidian-t3code` core without over-engineering. |
| Q4 | Platform scope | **Desktop-only** (`isDesktopOnly: true`): Linux, Windows, and macOS with local same-machine OpenCode service (no WSL-host path split, no Obsidian Mobile in v1). |
| Q5 | Validation sequencing | Run a **Stage 0 live Obsidian spike** in an isolated test vault before locking implementation details. |
| Q6 | Rollout strategy | **Two-stage, dogfood-gated:** Ship **Milestone 1 (Stock Rune Web)** first and use it daily for several days before deciding whether **Milestone 2 (optional downloaded patched Rune WASM bundle)** is necessary. |
| Q7 | Default surface & placement | Add a **`Default view`** setting (`Terminal` / `Web UI` / `Last used`), defaulting to `Terminal` in Milestone 1. Open fresh Web UI views in a **main editor tab**; preserve the current pane (e.g., right sidebar with `?sidebar-closed=1`) when switching from an existing terminal. |
| Q8 | Same-session switch UX | **Replace the active leaf in place** and tear down the outgoing view (close PTY on `CLI → Web`, unload `<webview>` on `Web → CLI`). Block with a clear notice if the CLI ran with `--standalone`. |
| Q9 | Shared command routing & M2 parity cutline | Route shared Obsidian commands to the **most-recently-focused OpenCode view** (or configured default if none is open). Milestone 2 cutline (if built): vault-scoped sessions, explorer drag-drop + active note/selection into live draft, open files/folders in Obsidian, composer draft editing in Obsidian, `Escape` focus return, Follow Obsidian theme & fonts. Defer alias search, reading-view drags, and third-party folder-plugin hooks. |
| Q10 | `CONTEXT.md` alignment | Update `CONTEXT.md` to reflect dual-surface **OpenCode workspace integration (CLI terminal and Rune desktop/web UI)** with equal desktop reliability across Linux, Windows, and macOS for Web UI (while CLI macOS remains experimental). |

---

## 3. Verified Technical Baseline (OpenCode v2.6.x)

Verified directly against a live local OpenCode v2.6.x service (`opencode service status`) and `anomalyco/opencode-rune`:

- **Service discovery:** `~/.local/state/opencode/service.json` (XDG state directory on Linux; platform state directory on Windows/macOS) contains `{ id, version, url, pid, password }` with `url` on loopback (`http://127.0.0.1:<port>`).
- **Framing & CSP:** The server returns no `X-Frame-Options`, no `frame-ancestors` directive, and no COOP/COEP headers.
- **Rune Web runtime:** `app_bg.wasm` (~34.6 MB uncompressed) renders the UI to a WebGPU or CPU/WebGL `<canvas>` and uses an off-screen `<textarea>` bridge (`bridge.js`) for keyboard, IME, and clipboard.
- **URL parameters supported natively by `boot.js`:**
  - `?session=ses_...` — deep-links directly to a session and prefetches `/api/session/<id>/message` on frame 0.
  - `#token=<password>` (also `?password=`, `?auth_token=`, `#pair=`) — extracted before boot and immediately stripped from the URL via `history.replaceState`. Uses zero cookies and guarded `localStorage`/`sessionStorage` access.
  - `?theme=light|dark` — sets initial and live color scheme.
  - `?sidebar-closed=1` — collapses Rune's left sidebar (critical for narrow Obsidian sidebars).
  - `?tab-layout=...`, `?language=...`.
- **URL navigation:** `app.js` binds `history.pushState` and `history.replaceState` for route updates.
- **Why stock Rune Web cannot load custom GUI plugins:** In `anomalyco/opencode-rune` (`apps/desktop/src/plugin_host/runtime/sources.rs`), `folders()` returns `Vec::new()` on `wasm32`. Only compile-time built-in plugins (`embedded::BUILTINS`) run in stock Rune Web. However, Rune already implements full `Composer`, `Links`, `Sessions`, `Layout`, `Theme`, and `Workspace` plugin services internally — which makes a future Milestone 2 patch substantially smaller than patching a React app.

---

## 4. Stage 0: Pre-Implementation Live Obsidian Spike (Completed — All 5 Passed)

Executed on **2026-12-23** against **Obsidian 1.14.5** (Electron `43.8.3` / Chrome `150.0.7871.250`) in an isolated copied `test/vault` inside a headless virtual compositor (`kwin_wayland --virtual --xwayland`, zero personal vaults touched), backed by an isolated live `opencode v2.6.7` service (`opencode serve --hostname 127.0.0.1 --port 0 --service`).

| # | Check | Result | Measured Evidence & Architecture Impact |
|---|---|---|---|
| S1 | Sandboxed `<webview>` rendering | **PASS** | Cold WASM boot to rendered canvas: **1,085 ms**; warm reload (Service Worker controlled, same partition, no `#token=`): **321 ms**. Wheel scroll responsive (`2 ms`, zero `render-process-gone`). Under headless virtual framebuffer where `navigator.gpu.requestAdapter()` returns `null`, Rune cleanly fell back to CPU canvas rendering (`rune: the page draws on the CPU`) with crisp output. |
| S2 | Live session URL tracking | **PASS** | Real in-app tab clicks (`Alpha One` ↔ `Beta Two`) emitted `did-navigate-in-page` immediately and updated `guest.getURL()` to `/?theme=dark&session=ses_...`. **Bonus discovery:** Rune exposes a synchronized semantic accessibility DOM overlay (`role="tablist"`, `role="tab"`, `aria-label="New session"`, `role="form"`, `aria-label="Prompt"`, etc.) over the `<canvas>`, enabling reliable E2E automation and modal detection on stock Rune Web. |
| S3 | Auth & service restart lifecycle | **PASS (design note)** | `#token=<password>` authenticated on first load, was stripped immediately via `did-navigate-in-page` (~57 ms), and persisted across reloads in the partition without re-passing `#token=`. Stopping and restarting the service on a new port + new password and re-navigating reconnected in **542 ms** while preserving the active `sessionId`. **Important:** stopping the backend did *not* emit `did-fail-load` or `render-process-gone` (Rune drops SSE silently), so Milestone 1 must monitor `service.json` (watch/stat + health check on focus/reconnect) instead of relying solely on `<webview>` load errors. |
| S4 | Input, clipboard, IME, `Escape` focus | **PASS (design notes)** | ASCII input, text clipboard paste (`CLIP_TEXT_OK`), PNG image paste (`pasted-image-1.png` attachment chip), and CJK IME composition (`中文测试`) all rendered accurately in Rune's composer. **Adjustment 1 (`Escape`):** Rune's `bridge.js` unconditionally calls `event.preventDefault()` on `Escape` (not in `browserShortcut`), so `obsidian-t3code`'s bubble-phase `!event.defaultPrevented` listener will never fire. Use host-side `webContents.on("before-input-event")` (verified: blurring the guest to the host container lets `Ctrl+P` open Obsidian's Command Palette) combined with checking Rune's a11y DOM for open dialogs/menus so first `Escape` still dismisses Rune overlays. **Adjustment 2 (Theme):** `?theme=light\|dark` only styles the `boot.js` splash screen; Rune's rendered canvas follows `prefers-color-scheme` (verified live switch RGB `22,22,22` ↔ `255,255,255` with zero reload). |
| S5 | Narrow sidebar vs. main tab ergonomics | **PASS** | At **300 px** and **380 px** right-sidebar widths with `?sidebar-closed=1`, Rune automatically switches to its compact narrow layout (`Session \| Changes \| More...` tabs + full-width bottom composer) and remains clean and usable. Collapsing and expanding Obsidian's right sidebar kept the `<webview>` alive (`domReadyCount: 1`, JS sentinel preserved, zero WASM reload). |

---

## 5. Architecture & Module Design

All Web UI functionality must live in **decoupled modules** so that:
1. CLI terminal behavior and tests remain completely unaffected when Web UI is unused.
2. Milestone 2 (`interceptBufferProtocol` + patched WASM bundle + `window.opencodeObsidianHostV1` bridge) can plug into the same view without rewriting Milestone 1.

### 5.1 Proposed Module Layout

```text
src/
  modules/
    opencodeService.ts      # Discover & validate local OpenCode v2 service.json; start service on demand
    webGuest.ts             # Sandboxed Electron <webview> wrapper, URL builder, session URL parser
    webEscapeFocus.ts       # Unhandled Escape listener returning focus to Obsidian
    webHostAdapter.ts       # Seam: StockRuneAdapter (M1) vs. PatchedRuneAdapter (M2, optional)
    sessionSwitcher.ts      # Deterministic CLI <-> Web UI same-session switching & guards
    viewCoordinator.ts      # Extended to track Terminal + Web views & most-recently-focused surface
  views/
    opencodeWebView.ts      # ItemView ("opencode-web") hosting the Rune Web UI
```

### 5.2 Key Interfaces & Contracts

#### `opencodeService.ts`
- Resolves the OpenCode v2 service state file:
  - Linux: `$XDG_STATE_HOME/opencode/service.json` or `~/.local/state/opencode/service.json` (with Flatpak host-filesystem resolution when running inside Flatpak).
  - macOS / Windows: resolves via `opencode service status` plus platform state path conventions (verified against OpenCode v2.6+ on each OS).
- Parses `{ url, password, pid, version }` and validates that `url` is loopback (`127.0.0.1`, `localhost`, or `[::1]`) with `http:` protocol.
- Verifies OpenCode generation is `v2` and version is Rune-capable (`>= 2.6.0`, or probes the served index for Rune `boot.js` / `app_bg.wasm` markers when version strings are dev/nightly).
- Exposes `startService()` (invoking `opencode service start` via the configured executable and environment) ONLY when explicitly triggered by the user from the unavailable/setup state.
- **Security rule:** Never log, display, copy to clipboard, or persist `service.json`'s `password` into plugin settings (`data.json`).

#### `webGuest.ts`
- Creates an Electron `<webview>` with strict sandboxing (matching `obsidian-t3code/src/guest.ts`):
  ```ts
  guest.setAttribute("partition", partitionFor(vaultRoot));
  guest.setAttribute("webpreferences", "contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes");
  ```
  Never enables `allowpopups`, `disablewebsecurity`, `nodeintegration`, or custom `preload`.
- Builds target URLs:
  - Base: `${service.url}/`
  - Query params: `theme=${isDark ? "dark" : "light"}`, optional `session=${sessionId}`, optional `sidebar-closed=1` (when hosted in a sidebar split).
  - Auth fragment: `#token=${encodeURIComponent(service.password)}` (only on initial navigation or credential change; stripped immediately by `boot.js`).
- Tracks session ID changes via `did-navigate-in-page` and `guest.getURL()` (`?session=ses_...` or `/session/ses_...`).
- Blocks unexpected cross-origin navigations (`will-navigate` leaving `service.url` origin → cancel and open external `http(s):` links via Electron `shell.openExternal` after protocol validation).

#### `webHostAdapter.ts` (The Milestone 1 → Milestone 2 Seam)
```ts
export interface OpencodeWebHostAdapter {
  readonly mode: "stock" | "patched";
  attach(guest: WebGuest, context: WebHostContext): Promise<void>;
  detach(): Promise<void>;
  getCurrentSessionId(): Promise<string | null>;
  syncTheme(theme: ObsidianThemeSnapshot): Promise<void>;
  // Returns false in StockRuneAdapter when draft-only insertion is unsupported
  insertDraftContext?(context: VaultContextPayload): Promise<boolean>;
  openDraftInObsidian?(): Promise<boolean>;
}
```
- **Milestone 1 ships only `StockRuneAdapter`:**
  - `getCurrentSessionId()` reads the parsed `?session=` tracked from `<webview>` navigation.
  - `syncTheme()` updates dark/light scheme when Obsidian toggles `theme-dark` / `theme-light`.
  - No `interceptBufferProtocol` registration, no downloaded WASM bundle, no upstream patch dependency.

#### `sessionSwitcher.ts`
Handles both directions cleanly:

1. **CLI → Web UI:**
   - Guard 1: Check OpenCode CLI generation is `v2` (if `stable`, show notice: *"Web UI switching requires OpenCode v2.6+."*).
   - Guard 2: Inspect effective launch args (`settings.newSessionArgs` + session args). If `--standalone` or a non-local `--server` is active, show notice: *"Cannot switch a `--standalone` terminal session to the shared Web UI."*
   - Read active session via `terminalView.getCurrentSession()` (`CurrentSessionBridge`). If no active session ID is open yet (e.g., on the TUI home screen), switch to Web UI root (`/`).
   - Ensure local OpenCode v2 service is reachable (if stopped, prompt or offer one-click start before tearing down the terminal).
   - Tear down the terminal PTY cleanly and replace the **same `WorkspaceLeaf`** with `OPENCODE_WEB_VIEW_TYPE`, passing `{ sessionId, directory }`.

2. **Web UI → CLI:**
   - Read current `sessionId` via `webView.getCurrentSession()`.
   - If a `sessionId` is present, resolve its `directory` via `OpencodeClient` (`GET /api/session/<id>` → `location.directory`, falling back to `vaultRoot` if unavailable).
   - Tear down the `<webview>` cleanly (releasing WASM memory) and replace the **same `WorkspaceLeaf`** with `OPENCODE_TERMINAL_VIEW_TYPE`, seeding `sessionState.setOpenSession(sessionId, directory)` (or default vault CWD if on Web UI home with no active session).

---

## 6. Milestone 1: Functional Specification (Stock Rune Web + Switching)

### 6.1 Views & Workspace Placement
- **New view:** `OpencodeWebView` (`type = "opencode-web"`, display text `"OpenCode Web"` or `"OpenCode"`, icon `OPENCODE_ICON_ID`).
- **Fresh open placement:** Opens in a **main editor tab** (`workspace.getLeaf("tab")`) so Rune's diff/code/chat layout has adequate width.
- **Switch placement:** Switching `CLI ↔ Web UI` replaces the **current leaf in place**—if you were in the right sidebar, Web UI opens in the right sidebar with `?sidebar-closed=1`; if you were in a main tab, Terminal opens in that main tab.
- **Sidebar keep-alive:** Collapsing/expanding the sidebar preserves the live `<webview>` without reloading the 35 MB WASM app.
- **Maximized terminal / layout parity:** Web UI in a main tab natively uses Obsidian's full pane/split controls; when hosted in a sidebar leaf, users can drag the tab to the main area or use existing Obsidian tab controls.

### 6.2 Commands & Entry Points
- **New commands:**
  - `open-web-ui` — **Open Web UI** (reveals existing Web UI leaf or opens one in a main tab).
  - `switch-surface` — **Switch between Terminal and Web UI** (`checkCallback`: enabled whenever an OpenCode Terminal or Web UI leaf exists; acts on the active OpenCode view, or the sole open OpenCode view if focus is in a note).
- **Updated existing entry points:**
  - **Ribbon icon** & `open-opencode` / `new-session` / `obsidian://opencode` protocol handler: honor the **`Default view`** setting (`Terminal` / `Web UI` / `Last used`, defaulting to `Terminal` in Milestone 1).
  - **Conversations view** ([src/views/conversationView.ts](file:///home/krisspy/Projects/obsidian/obsidian-opencode/src/views/conversationView.ts)): show **"Open in Web UI"** alongside **"Restore in terminal"** when OpenCode v2.6+ is detected.
  - **`Copy session link`:** works from **both** Terminal (`CurrentSessionBridge`) and Web UI (`webView.getCurrentSession()`).
  - **Status bar indicator** ([src/modules/opencodeStatus.ts](file:///home/krisspy/Projects/obsidian/obsidian-opencode/src/modules/opencodeStatus.ts)): clicking reveals the most-recently-focused OpenCode view (or configured default).
- **Shared Obsidian context commands in Milestone 1:**
  - `Add active line or selection`, file-explorer drag-drop, and `@opencode` suggest continue to work identically when Terminal is the target.
  - When **Web UI** is the active/only target in Milestone 1:
    - `@opencode <prompt>` can create/send a prompt via the v2 HTTP API and open/reveal the session in Web UI.
    - `Add active line or selection` / drag-drop: because stock Rune Web has no draft-insertion API, show a clear, non-destructive notice (e.g., copying `@path#start-end` to clipboard so the user can paste immediately, or offering to switch to Terminal) — never silently drop input or auto-send an unfinished prompt.

### 6.3 Settings
Add to [src/settings.ts](file:///home/krisspy/Projects/obsidian/obsidian-opencode/src/settings.ts) and [src/settingsTab.ts](file:///home/krisspy/Projects/obsidian/obsidian-opencode/src/settingsTab.ts):
- **`defaultView`:** `"terminal" | "web" | "last-used"` (default: `"terminal"` in Milestone 1).
- **Web UI status / diagnostics block in Settings:** shows detected OpenCode generation/version, local background service status (`Running on 127.0.0.1:<port>` / `Stopped`), and a **"Start background service"** / **"Reconnect"** button.

### 6.4 Error, Recovery & Edge-Case States
- **OpenCode v1 (`stable`) installed:** Web UI view shows a clear message explaining OpenCode v2.6+ is required, with a button to open Terminal instead.
- **OpenCode v2 background service stopped:** Web UI view shows an inline empty state with a **"Start OpenCode service"** button (runs `opencode service start`, polls for `service.json`, then connects automatically) and a **"Retry"** button.
- **Service restarted on a new port/password:** Monitor `service.json` (`fs.watch` / mtime stat + health probe on view focus or reconnect, since Stage 0 showed Rune drops SSE silently without emitting `<webview>` `did-fail-load`), preserve current `sessionId`, and reconnect cleanly to the new `url` + `#token=`.
- **Obsidian theme toggle:** Pass `?theme=dark|light` on initial load to avoid a splash flash, and synchronize live dark/light changes to Rune's `prefers-color-scheme` signal (verified in Stage 0; Milestone 1 will verify `nativeTheme` alignment vs. explicit emulation without blocking DevTools).
- **`Escape` focus handoff:** Attach via guest `webContents.on("before-input-event")` (because Stage 0 proved Rune's `bridge.js` unconditionally calls `event.preventDefault()` on `Escape`), checking Rune's a11y DOM (`[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]`) so the first `Escape` dismisses Rune popups while an unused `Escape` blurs the `<webview>` and returns focus to Obsidian.
- **Vault mismatch awareness:** Because stock Rune Web shows all projects on the local OpenCode service, when opening Web UI without a specific session ID, attempt to open the most recently updated session matching `vaultRoot` (via `OpencodeClient.listSessions("v2")`) so the user lands in their vault context immediately.

### 6.5 Known Milestone 1 Limitations (Accepted Until Dogfooding)
- No vault-only filtering in Rune's left sidebar (other projects on the machine remain visible).
- Clicking file paths inside Rune's canvas opens Rune's viewer, not Obsidian's native editor.
- No live composer draft insertion for drag-drop / active-line references (clipboard fallback only) and no "Edit composer draft in Obsidian" round-trip.
- Theme syncing is coarse light/dark only (no custom Obsidian color palette or font sync).

---

## 7. Dogfooding Gate (Milestone 1 → Milestone 2 Decision)

Before writing a single line of Rust or setting up a WASM build pipeline for Milestone 2, run Milestone 1 in daily vault workflows for **at least several days** and score real-world friction against these criteria:

| Signal Observed During Dogfooding | If Painful Daily → | If Rarely Missed → |
|---|---|---|
| Clicking generated file references inside Rune doesn't open the note in Obsidian | Strong case for M2 (`Links.AddLinkHandler`) | Skip M2 |
| Dragging notes / adding selections / editing long drafts in Obsidian feels essential in Web mode (and CLI switch or clipboard paste feels clunky) | Strong case for M2 (`Composer.AttachFile` / `Text` / `SetText`) | Skip M2 |
| Non-vault coding projects cluttering Rune's sidebar cause frequent wrong-folder mistakes | Strong case for M2 (vault scoping) | Skip M2 |
| Rune's native theme/fonts clash badly with Obsidian's look | Moderate case for M2 (theme/font bridge) | Skip M2 |
| Upstream `anomalyco/opencode-rune` adds official web-plugin / host-bridge support in the meantime | **Best outcome:** skip forked WASM builds and adopt official upstream hooks | — |

---

## 8. Milestone 2 (Gated / Optional): Patched Rune WASM Bundle

*Only built if the Dogfooding Gate approves it.*

### 8.1 Architecture (Modeled on `obsidian-t3code`)
- Maintain a **minimal, client-only patch** against a pinned revision of `anomalyco/opencode-rune` (`upstream/opencode-rune-<ver>-obsidian-host-v1.patch`):
  1. One built-in Psychoscript plugin (`plugins/obsidian-host/`) using Rune's existing `Composer`, `Links`, `Sessions`, and `Layout` services.
  2. A thin `wasm32` bridge exposing `window.opencodeObsidianHostV1` (protocol version, generation nonce, request/reply queue — zero privileged preload).
  3. Minimal Rust hooks for vault-scoped project/session filtering and dynamic Obsidian color/font palette injection.
- Build the patched WASM bundle in GitHub Actions and publish as checksum-pinned GitHub Release assets (**"Download enhanced Web UI files"** in Settings, matching `obsidian-t3code`'s `components.ts` / `component-release.ts`).
- Serve patched static assets inside the `<webview>` partition via `electron.remote.session.fromPartition(partition).protocol.interceptBufferProtocol`, forwarding all `/api/*` and WebSocket requests directly to the untouched local `opencode service`.
- **Automatic safe fallback:** If the local `opencode service` version is incompatible with the downloaded WASM bundle (or components are not downloaded), automatically fall back to `StockRuneAdapter` (Milestone 1) with a non-blocking notice instead of breaking the view.

### 8.2 Locked Milestone 2 Parity Cutline
- **In scope:**
  - Vault-scoped sessions & projects (hide non-vault directories).
  - File-explorer drag-and-drop & **"Add current note / Add selection"** directly into the active composer draft (`Composer.AttachFile`, `Composer.AttachQuote`, `Composer.InsertText`).
  - **Open Markdown files & folders in Obsidian** from inside Rune (`Links.AddLinkHandler` + file actions).
  - **Edit composer draft in Obsidian** (temporary note + return draft with wikilink-to-mention formatting via `Composer.Text()` / `Composer.SetText()`).
  - Modal-aware **`Escape` returns focus to Obsidian**.
  - **Follow Obsidian theme colors & fonts**.
- **Explicitly deferred (post-v1):**
  - Frontmatter alias search inside Rune's file picker.
  - Reading-view drag interception.
  - Third-party folder-plugin integrations (Notebook Navigator, File Tree Alternative).

---

## 9. Documentation & `CONTEXT.md` Updates

When Milestone 1 ships:
- Update `CONTEXT.md`:
  - Expand **OpenCode workspace integration** to cover both the **OpenCode CLI terminal and Rune desktop/web UI**, including same-session switching, vault context, and session lifecycle.
  - Clarify **Platform reliability**: Web UI targets equal desktop reliability across Linux, Windows, and macOS; CLI retains Linux + Windows supported and macOS experimental.
- Update `manifest.json` description and `README.md` to document the Web UI view and CLI ↔ Web UI switch command.

---

## 10. Verification & Testing Plan

Aligned with [docs/agents/verification.md](../agents/verification.md):

- **Unit tests (Vitest):**
  - `opencodeService.test.ts`: `service.json` parsing, loopback URL validation, v2.6+ Rune detection, Flatpak path resolution, password redaction.
  - `webGuest.test.ts`: URL construction (`session`, `theme`, `sidebar-closed`, `#token`), session ID extraction from navigation URLs, external-navigation blocking.
  - `sessionSwitcher.test.ts`: `CLI → Web`, `Web → CLI`, `--standalone` guard, v1 `stable` guard, stopped-service handling, leaf-in-place replacement.
  - `viewCoordinator.test.ts`: dual-surface activation, most-recently-focused routing, sidebar keep-alive.
- **Required repo gate:** `npm run verify` (`typecheck`, `npm test`, `test:ci`, plugin-review self-tests, and source/manifest review with zero errors).
- **Isolated Obsidian app tests (WDIO):**
  - New spec covering `Open Web UI`, `Switch between Terminal and Web UI` (mocked loopback HTTP server serving a minimal Rune-like stub + real OpenCode v2.6+ workflow spec under `OPENCODE_REAL_E2E=1`).
- **Manual verification matrix (per release):**
  - Linux (Wayland/Flatpak & native), Windows, and macOS: cold/warm Rune WASM boot, dark/light theme toggle, `Escape` focus return, clipboard/IME, service restart recovery, and live `CLI ↔ Web UI` round-trip on an active session.
