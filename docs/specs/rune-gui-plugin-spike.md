# Spike Report: Official OpenCode GUI Plugin (`./gui-experimental`) for Native Rune Web UI Integration

- **Issue:** [#102](https://github.com/kriss-spy/obsidian-opencode/issues/102)
- **Related:** [#80](https://github.com/kriss-spy/obsidian-opencode/issues/80) (composer draft editing in Obsidian), [#97](https://github.com/kriss-spy/obsidian-opencode/issues/97) (follow Obsidian theme), `docs/specs/rune-web-ui.md`
- **Date:** 2027-01-02
- **Target OpenCode Binary:** `opencode v2.7.0` (`/home/krisspy/.opencode/bin/opencode`, Rune Web `app_bg.wasm` 31.39 MB + lazy-loaded `psychoscript.73b2f22d83e1.wasm` 2.50 MB, contract `1.23`)
- **Test Harness:** Completely isolated temporary `HOME` / `XDG_*` profiles, ephemeral `opencode serve --hostname 127.0.0.1 --port 0 --service`, ephemeral localhost Node HTTP/WS bridge (`127.0.0.1:0`), headless Google Chrome `159.0.8154.112` over CDP (`--headless=new`). Zero personal config, real `opencode service`, or personal vaults touched.

---

## 1. Executive Recommendation

**Overall Verdict: CONDITIONAL GO — Replace the forked ~35 MB Rust/WASM Milestone 2 plan for `Links`, `Composer`, and `Theme` with a lightweight plain-JS OpenCode `./gui-experimental` plugin communicating over an authenticated localhost HTTP long-poll bridge.**

OpenCode v2.7.0 **already enables server-served Psychoscript GUI plugins on stock Rune Web (`wasm32`) by default — with zero feature flags (`remote_gui_plugins` is no longer required)** and zero server-side plugin code needed. All three high-value Milestone 2 capabilities (`Links` click interception, `Composer` draft read/write + structured attachments preserving attachments across `SetText`, and `Theme` registration + live zero-reload canvas RGB updates) were verified live against stock `opencode v2.7.0`.

Three real limitations shape the design and must be accepted or mitigated explicitly:
1. **`WebSocket.Connect` is unavailable on `wasm32`** (`code: 1006, reason: "WebSocket service is not available on wasm32"`), so the plugin↔Obsidian transport must use **`Http.FetchAsync` with HTTP long-polling** (verified at **5–8 ms RTT**).
2. **Sidebar / vault-only project filtering is NO-GO** on the current plugin API (`Sessions.SetOwner(..., { hideFromList: true })` does not filter other projects from Rune's Home / project list).
3. **Trust prompts & origin-scoped storage:** First load shows an explicit Rune trust modal (`Enable plugin ...?`). Trust survives same-port reloads **and** `options` updates (so rotating an ephemeral Obsidian bridge port/token does **not** re-prompt), but **re-prompts on plugin code edits or if `opencode service` restarts on a new ephemeral port**.

---

## 2. Capability Verdict Matrix

| Capability | Verdict | Measured Evidence on Stock `opencode v2.7.0` (`wasm32`) | Key Blockers / Caveats |
|---|---|---|---|
| **Plugin loading (`./gui-experimental`)** | **GO** | Stock Rune Web automatically fetched `GET /api/plugin?location[directory]=<vault>` and `GET /api/plugin/gui?id=<id>&include=files&revision=<sha256>` with zero flags and loaded a GUI-only plugin (`package.json` + `gui/plugin.toml` + `gui/init.js`). Works from project-scoped `<vault>/.opencode/opencode.json`. | Requires one-time click on Rune's trust modal (`Enable`); re-prompts if plugin files change or server restarts on a different port. Export name `./gui-experimental` and contract `1.23` may evolve across upstream releases. |
| **`Links` (`ctx.AddLinkHandler` + `ctx.AddFileViewer`)** | **GO** | Clicking a real rendered Markdown link `[hello.md](notes/hello.md:3:1)` in Rune's session timeline invoked `match({ href: "notes/hello.md:3:1" })` → `open({ href: "notes/hello.md:3:1" })` and forwarded the payload via `Http.FetchAsync` to the localhost bridge before Rune's built-in viewer opened. `ctx.AddFileViewer` (`extensions: ["md", "markdown"]`) also fired on `Workspace.OpenFile("notes/hello.md")` receiving `{ directory, path, sessionId }`. | `Links.Open(...)` called from *within the same plugin* does not re-enter its own handler (self-recursion guard); only real UI clicks or external callers trigger it. Bare non-linked file-path chips in assistant output should be verified separately during implementation. |
| **`Composer`** | **GO** | `Composer.Text()`, `SetText()`, `InsertText()`, `Selection()`, `IsEmpty()`, `AttachFile()` (`-> "att-1"`), `AttachNote()` (`-> "att-2"`), `AttachQuote()` all worked live (**5–8 ms RTT**). All three attachment cards rendered natively (`hello.md:1-3`, `Vault Note`, quote card) and were **100% preserved** after calling `Composer.SetText("Replaced draft from Obsidian #80!")`. | `SetText()` / `InsertText()` commit on the next Rune frame (not visible synchronously to `Composer.Text()` in the same JS turn). `ctx.AddCommand` / `ctx.AddComposerPill` can trigger "Edit draft in Obsidian" natively from Rune. |
| **`Theme` (`ctx.AddTheme` + `Theme`)** | **CONDITIONAL GO** | `ctx.AddTheme(spec)` registered `obsidian-spike:obsidian-live` in Settings → Appearance → Theme picker. Selecting it changed live canvas RGB from `[22,22,22]` to `#3b1266` purple (`[51,38,73]`). **Zero-reload live palette updates** changed canvas RGB to `#0d4723` green (`[32,68,42]`) via re-`AddTheme` + `handle.Refresh()` and `#5c1111` red (`[76,36,32]`) via `handle.Withdraw()` + `AddTheme`. Reload automatically restored `obsidian-spike:obsidian-live` once the sidecar plugin loaded. `Theme.Changed` fired on manual switches. | 1) No `Theme.SetTheme(id)` method in `Theme` service (only `Changed`, `Current`, `Font`, `IsDark`, `Resolve`, `Scheme`, `SetScheme`); initial activation requires user selection in Rune Settings or syncing `"theme": "<pluginId>:obsidian"` in the partition's `opencode.global.dat:rune.settings`. 2) `Theme.SetScheme("dark")` switched canvas rendering immediately, while `Theme.IsDark()` / `Theme.Current().scheme` still reflected browser `prefers-color-scheme` (`light`) unless emulated media also matched. 3) `Theme.Font("ui"\|"code")` is read-only (no font setter). 4) Applies to Rune Web UI only — CLI/xterm half of #97 remains separate. |
| **`WebSocket` / `Http` bridge** | **CONDITIONAL GO** (`Http`: **GO**, `WebSocket`: **NO-GO**) | `WebSocket.Connect("ws://127.0.0.1:...")` failed immediately on `wasm32` with `{ code: 1006, reason: "WebSocket service is not available on wasm32" }`. `Http.FetchAsync` succeeded to `http://127.0.0.1:<bridgePort>` with custom headers and sustained a bidirectional long-poll command loop (`GET /poll` + `POST /result`) at **5–8 ms RTT**. | Cross-port `fetch` under `webSecurity=yes` requires strict CORS preflight (`OPTIONS`) handling on the Obsidian bridge (pin `Access-Control-Allow-Origin` to the exact active `opencode` loopback origin + per-launch bearer token). Live verification used headless Chrome; real Electron/Obsidian `<webview>` verification is still required before shipping. |
| **Sidebar / Vault scoping (`Sessions` / `Layout`)** | **NO-GO** | `Sessions.List()` returned both vault and `other-project` sessions (`id`, `directory`, `projectId`, `title`). Calling `Sessions.SetOwner(otherSes, { hideFromList: true })` returned `ok` (6 ms), **but `Other Project Beta` and `other-project` remained visible** in Rune's Home / session list. No project-filter API exists on `Layout` or `Workspace`. | Cannot achieve strict Milestone 2 vault-only sidebar hiding via stock plugin API. Keep Milestone 1 mitigations (`?sidebar-closed=1` in sidebars, landing directly on the most recent vault session via `?session=`) or optionally add a custom vault-filtered session panel via `ctx.AddPanel`. |

---

## 3. Verified Setup & Wire Protocol (`opencode v2.7.0`)

### 3.1 No Feature Flag Required; Graduated Endpoint
- **No `remote_gui_plugins` flag** exists in `opencode v2.7.0` (`Config.experimental` has no `remote_gui_plugins` field and `app_bg.wasm` has no `remote_gui_plugins` gate). Sidecar GUI plugin discovery runs automatically in stock Rune Web (`apps/desktop/src/plugin_host/runtime/sidecar/{fetch,reconcile,staging}.rs`).
- **Actual HTTP endpoints** (verified via `/openapi.json` and live CDP network capture):
  - `GET /api/plugin?location[directory]=<dir>` → returns `Plugin.Info[]` with `features.gui: true`.
  - `GET /api/plugin/gui?id=<pluginID>&include=files&revision=<sha256>&location[directory]=<dir>` → returns `Plugin.GuiBundle` (`directory`, `manifest`, `revision`, `options`, `files: [{ path, content }]`).
  - Note: `/api/experimental/plugin/:pluginID/gui/bundle` does **not** exist in v2.7.0; the API graduated to `/api/plugin/gui`.

### 3.2 Minimal GUI-Only Plugin Package (Zero Server Code)
A plugin does **not** need a server entrypoint (`server.js`). OpenCode's plugin loader (`PluginModule.load`) activates a pure GUI plugin from `package.json`:

```json
{
  "name": "obsidian-opencode-gui",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    "./gui-experimental": "./gui/plugin.toml"
  }
}
```

`gui/plugin.toml`:
```toml
id = "obsidian-opencode"
name = "Obsidian OpenCode"
version = "0.1.0"
contract = "1.23"
entry = "init.js"
capabilities = ["network"]
```

- **Contract version:** OpenCode v2.7.0 implements contract `1.23` (built-in plugins declare `1.0`–`1.23`). Server implicit `plugin.toml` scanning skips `^2\.\d+$` contracts; always declare `1.x` matching the supported Rune contract.
- **Entrypoint syntax (`gui/init.js`):**
  - Imports `defineWindow` (or `define` / `defineApp`) from virtual module `"@opencode/plugin"` and optional UI primitives from `"@opencode/ui"`.
  - Accesses services via `ctx.GetService("<ServiceName>")` and JSON options via `ctx.options` (or `App.PluginOptions()`).
  - Verified window services in v2.7.0: `Http`, `WebSocket` (stubbed on `wasm32`), `Links`, `Composer`, `Theme`, `Sessions`, `Layout`, `Workspace`, `Server`, `App`, `Commands`, `Toast`, `Store`, `Tabs`, `Menu`, `System`.

### 3.3 Project-Scoped vs. Global Registration
Registering an absolute directory path in `<vault>/.opencode/opencode.json`:
```json
{
  "plugins": [
    {
      "package": "/abs/path/to/obsidian-opencode-gui",
      "options": { "bridgePort": 42379, "token": "<per-launch-random>" }
    }
  ]
}
```
- **Verified:** `<vault>/.opencode/opencode.json` makes OpenCode serve the plugin **only** for `location[directory]=<vault>` — zero modifications to `~/.config/opencode/opencode.json` and zero leakage to other projects on the machine (`other-project`'s `/api/plugin` did not include it).
- **Trade-off:** Because `<vault>/.opencode/opencode.json` lives inside the vault, `obsidian-opencode` must only create/update it via explicit user opt-in (merging with any existing user config) and should warn users if their vault is synced/git-tracked. Also, if a user navigates in Rune Web to a session outside the vault directory, the project-scoped plugin is not advertised for that foreign directory.

---

## 4. Security, Auth, Trust & `<webview>` Sandbox Boundaries

### 4.1 Empirically Measured Trust Persistence Matrix
When Rune Web first discovers a server-served GUI plugin, it blocks execution and shows a modal:
> `Enable plugin "Obsidian Spike"?` — lists server URL, package/project path, and requested capabilities (`network` → *"Send HTTP and WebSocket network requests"*).

| Scenario | Re-prompts Trust? | Measured Result |
|---|---|---|
| Same-port page reload or re-navigation | **No** | `readyFired=true`, `trustPrompt=false`. Stored in `localStorage` under `rune.plugin_trust:srv:http://127.0.0.1:<port>/<pluginId>` = `<sha256>`. |
| Updating **only** `options` in `opencode.json` (e.g., new Obsidian `bridgePort` / auth `token`) | **No** | `readyFired=true`, `trustPrompt=false`, plugin immediately received updated `ctx.options`. Trust hashes plugin files/manifest, **not** `options`. |
| Editing `init.js` (or upgrading plugin files) | **Yes** | `readyFired=false`, modal re-appeared (`Enable plugin ...?`). |
| `opencode service` restarting on a **new ephemeral port** | **Yes** | `readyFired=false`, modal re-appeared. Chromium `localStorage` is origin-scoped (`http://127.0.0.1:<newPort>`) and the trust key embeds the server URL. |

**Operational implication:** If `opencode service` changes its port across reboots or upgrades, both `rune.plugin_trust:...` and `opencode.global.dat:rune.settings` (saved theme choice) live in per-origin `localStorage` and will reset on the new port. `obsidian-opencode` should surface clear guidance (and detect untrusted/unconnected plugin state gracefully, falling back to `StockRuneAdapter`).

### 4.2 Sandboxed `<webview>` & Localhost Bridge Security
Inspecting `src/modules/webGuest.ts`:
- `createWebGuest()` sets `webpreferences="contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes"` with per-vault `partition="persist:obsidian-opencode-<hash>"`, no `preload`, and no `allowpopups`.
- Rune Web is served over `http://127.0.0.1:<opencodePort>` with no restrictive `Content-Security-Policy` `connect-src`, so `Http.FetchAsync` (`fetch`) to `http://127.0.0.1:<bridgePort>` does not violate Mixed Content or `<webview>` sandboxing.
- Under `webSecurity=yes`, cross-port loopback `fetch` sends a CORS `OPTIONS` preflight with `Origin: http://127.0.0.1:<opencodePort>`. Production bridge requirements:
  1. Bind strictly to `127.0.0.1:0` (ephemeral loopback port).
  2. Require a high-entropy per-launch secret token (passed via `options` in `opencode.json`, which does **not** invalidate trust) on every request.
  3. Set `Access-Control-Allow-Origin` strictly to the active `opencode` loopback origin (`http://127.0.0.1:<opencodePort>`), never `*`.
  4. Validate all inbound `Links` / file-open paths against the vault root (prevent traversal and reject arbitrary URL schemes).

---

## 5. Implications & Concrete Caveats for #80 and #97

### For #80 (Edit OpenCode Composer in Temporary Obsidian Note)
- **Recommendation: GO on Rune Web via `./gui-experimental` plugin (`Composer` + `Http.FetchAsync` long-poll).**
- **Why it fits:**
  - `Composer.Text()` and `Composer.SetText()` provide lossless draft read/write without clipboard hacks or fragile synthetic keystrokes.
  - **Attachment preservation verified:** `Composer.AttachFile`, `Composer.AttachQuote`, and `Composer.AttachNote` cards all survived `Composer.SetText()` untouched, directly satisfying #80's *"preserve existing attachments and structured references across the text-editing round trip"* requirement.
  - `ctx.AddCommand` and/or `ctx.AddComposerPill` can expose a native **"Edit draft in Obsidian"** entry point directly inside Rune, binding each request to `Sessions.Routed().id` so returning a draft always targets the originating session (never whichever tab is focused later).
  - Bonus: Obsidian file-explorer drag-drop and "Add active line/selection" can also upgrade from Milestone 1 plain-text `wc.insertText()` to native structured `Composer.AttachFile` / `Composer.AttachQuote` cards when the plugin is connected.
- **Caveats for #80:**
  - `Composer.SetText()` commits on the next frame; verify completion via next-frame `Composer.Text()` readback or `Composer.TextChanged` signal before deleting the temporary Obsidian draft note.
  - Must verify the originating session (`Sessions.Routed().id`) still matches before applying `Composer.SetText()`; if the user switched sessions or closed the view, keep the temporary draft recoverable and report failure.
  - Retain `StockRuneAdapter` fallback when the GUI plugin is disabled/untrusted or on OpenCode `< 2.7.0`.

### For #97 (Follow Obsidian Theme in Embedded OpenCode)
- **Recommendation: CONDITIONAL GO for Rune Web UI (`opencode-rune`) via `ctx.AddTheme` + `Theme`; keep CLI/xterm (`opencode-cli`) tracked separately.**
- **Why it fits:**
  - `ctx.AddTheme({ id, name, dark: { seeds, overrides }, light: { seeds, overrides } })` supports live, zero-reload palette updates verified down to actual `<canvas>` RGB pixels (`[51,38,73]` → `[32,68,42]` → `[76,36,32]`) with zero session interruption.
  - Persists cleanly under canonical ID `<pluginId>:<themeId>` in the `<webview>` partition's `opencode.global.dat:rune.settings` and auto-restores across reloads — completely isolated from ordinary OpenCode CLI/desktop clients and shared config.
  - `Theme.Changed` + `Theme.Current().id` lets the plugin detect when the user explicitly selects another OpenCode theme and automatically suspend theme following (matching #97's acceptance criteria).
- **Caveats for #97:**
  - **No `Theme.SetTheme(id)` API:** To activate the generated theme automatically when the user opts into "Follow Obsidian theme" (or resumes following), either guide the user to pick it in Rune's Theme Picker once, or coordinate via `opencode.global.dat:rune.settings` inside the isolated `<webview>` partition (respecting manual overrides and verifying reload/hot-apply behavior in Electron).
  - **Dark/light scheme sync:** `Theme.SetScheme("dark"|"light")` updates the rendered variant, while `Theme.IsDark()` can still reflect browser `prefers-color-scheme`; keep scheme synchronized with `StockRuneAdapter`'s media emulation so both agree.
  - **Full semantic token coverage:** This spike verified `seeds` (9 keys) and `overrides` (`background-base`, `surface-base`). Before implementing #97, audit the full `ThemeVariant` token map (`palette`, `overrides`, `v2Overrides`) for Markdown, syntax, selection, border, and diff coverage.
  - **Fonts:** `Theme.Font("ui"|"code")` is read-only; font following is not exposed via the plugin `Theme` service.
  - **Service port changes:** Because `opencode.global.dat:rune.settings` is origin-scoped in `localStorage`, a service restart on a new port resets the saved theme selection back to `oc-2` (alongside re-prompting plugin trust).

---

## 6. Checks Run & Verification Gaps

- **Passed (isolated spike):**
  - Server-side `/openapi.json`, `/api/plugin`, `/api/plugin/gui?id=...&include=files`, and project-scoped `<vault>/.opencode/opencode.json` discovery on `opencode v2.7.0`.
  - Live headless Chrome `159.0.8154.112` CDP runs executing a plain-JS `./gui-experimental` plugin on stock Rune Web (`wasm32`): `Http.FetchAsync` long-poll bridge (5–8 ms RTT), `WebSocket.Connect` unavailability confirmation, real Markdown link click interception via `ctx.AddLinkHandler`, `ctx.AddFileViewer` invocation, `Composer` text/attachment + attachment-preservation tests, `ctx.AddTheme` selection + live zero-reload canvas RGB updates + reload auto-restore, `Sessions.SetOwner` non-filtering test, and all 4 trust persistence scenarios.
- **Not run in this spike:**
  - Real Electron / Obsidian `<webview>` partition execution (no Obsidian binary cached in this worktree environment; must be verified in a real Obsidian WDIO spec before shipping).
  - Native Windows and macOS OpenCode v2.7.0 service behavior (especially whether `opencode service` reuses or rotates its loopback port across restarts, and Flatpak path visibility for `<vault>/.opencode/opencode.json` plugin paths).
  - Assistant-generated bare code-path link clicks (outside Markdown `[text](href)` syntax).
