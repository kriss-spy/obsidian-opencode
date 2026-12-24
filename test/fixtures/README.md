# Terminal buffer fixtures

For a terminal UI or link bug, capture the affected OpenCode layout before changing code.

1. Reproduce the report in Obsidian. Keep the affected terminal size and sidebar layout.
2. Run `node scripts/capture-terminal-fixture.mjs --snippet` from this repository.
3. Open Obsidian's developer console. Paste and run the printed snippet. It copies JSON from the first OpenCode terminal view.
4. Paste the clipboard into a temporary `dump.json`. Inspect it for private content before saving it in Git.
5. Run `node scripts/capture-terminal-fixture.mjs /path/to/dump.json issue-number-layout.json`.
6. Record the platform, OpenCode/Obsidian versions, reproduction steps, and expected links beside the fixture.
7. Load the JSON in a regression test. Confirm that it fails on the reported behavior before fixing code.

For multiple terminal views, change `[0]` in the snippet to select the affected view.
The script refuses to overwrite an existing fixture. Use a new name for another capture.

Version 1 records the active buffer, dimensions, viewport/base offsets, cursor, mouse mode, and every buffer row.
Each row retains `text`, `isWrapped`, and `[characters, width]` cells. Width 0 marks a wide character's continuation cell.
Do not trim spaces, infer wrapping from text, or truncate rows to `cols`: resized alternate buffers can retain stale columns.
This format captures text layout, not colors, images, or a screenshot. Keep screenshots for visual claims that require them.

`terminal-buffer-example.json` is a format example transcribed from the existing issue #68 screenshot fixture (`user-input-http.ts`).
It is not a live buffer capture or proof that the original report is fixed. Its test demonstrates replay through the link provider.

## Issue #93: Flatpak external editor resize

`issue-93-flatpak-editor-before.json` was captured from the affected CloudNotes
terminal on 2026-11-29 with `captureTerminalBuffer`, through Obsidian's CLI.
The terminal was running `/usr/bin/nvim` through OpenCode in Flatpak Obsidian.
Plugin and OpenCode versions were 2.4.1 on Fedora 44 x64.
Obsidian was 1.15.1 with installer 1.15.0.
After maximizing, xterm and `stty` reported 99 columns and 49 rows.
Neovim's RPC endpoint reported 50 columns and 49 rows.
The capture contains the disposable `hello` draft; no vault note content is included.

The screenshot supplied with the report shows the editor occupying only part
of the maximized terminal. The buffer alone does not encode background colors
or Neovim's internal dimensions. The resize integration test in
`src/modules/ptySession.test.ts` uses this capture's target dimensions and a real
PTY with a detached editor child. It failed before the supervisor change because
the editor never received the resize signal. It now checks both resize and restore.

## Issue #81: live FishSlop link captures

`issue-81-fishslop-wrapped-urls.json` and `issue-81-fishslop-note.json` were
captured from the affected CloudNotes OpenCode terminal on 2026-11-29.
Both use the unmodified `captureTerminalBuffer` output, including wide cells,
trailing spaces, scrollbar marks, dimensions and native wrap flags.
The second capture followed scrolling down within the same session.

Environment: Fedora 44 x64, Flatpak Obsidian 1.15.1 (installer 1.15.0),
plugin 2.4.1 and OpenCode 2.4.1. The terminal was 53 columns by 49 rows.

The first capture displays four public X URLs across hard TUI row breaks.
Their numeric IDs precede prose on the final row. The original provider
returned `https://x` or a truncated `/status/` target instead of the full URL.
The second capture displays `FishSlop.md` with a destination containing `%20`.
The target note exists at the corresponding path containing a space.
The original provider found no link on any of its three destination rows.
Replay tests failed for both captures before the fixes.

The reporter used an ordinary click for the FishSlop browser error.
The original implementation left ordinary clicks to OpenCode during mouse
reporting and tested only Cmd/Ctrl+click note navigation. The renewed report
exposed that gap. The app regression now verifies that an ordinary click on
this indexed vault destination opens the note and sends no mouse press or
release to OpenCode. Web clicks and non-link TUI input retain their ownership.

Version 1 captures do not retain character underline attributes or OSC 8 IDs.
A separate live probe found no OSC 8 IDs in the URL frame. It did find
OpenCode-emitted underline attributes on the labels and URL text.
The tests cover plugin target reconstruction and hover overlays. They do not
establish that every OpenCode-rendered underline defect or the older
scrolling-dependent note-path report is fixed.
The source-links screenshot also has a transcription-based test for the
YouTube and Columbia URLs before Chinese prose. It is not a live capture of
that separate terminal window.

## Startup input and theme picker captures

`startup-theme-stray-input.json` was captured from the reported CloudNotes
session before changing code. It contains `/asdf` above the composer while
the composer still displays `Ask anything`. The user supplied the matching
screenshot. The installed plugin and CLI were 2.4.1; Obsidian was Flatpak
1.15.1 on Linux.

`opencode-search-themes-picker.json` was captured in an isolated Obsidian
1.15.1 vault with real OpenCode 2.4.1. Its actual header is `Search themes`,
which the previous `Themes`-only recognizer missed.

The first-frame app regression uses a deterministic peer and a release file.
An acknowledged terminal response proves the peer processed prior input
before the test checks for premature user input. The old installed bundle
failed that assertion. This peer test is separate from the real CLI
diagnostic, which covers early typing, preview, Escape, Enter and idle state.
The real diagnostic's local paths and screenshots remain in
`test-results/theme-regression/`; it is not a portable CI spec.

## Rapid theme preview output

`real-theme-preview-output.json` contains two consecutive, unmodified stdout
chunks from real OpenCode 2.4.1 in native Obsidian 1.15.1 on Linux.
The isolated terminal was 35 columns by 48 rows. The user action was repeated
Down input in `Search themes`. No prompts or vault note content are included.
The first 4096-byte chunk starts synchronized output (`CSI ? 2026 h`), but the
end control arrives in the second 4244-byte chunk. Each chunk uses base64 to
preserve UTF-8 bytes and escape controls. The matching buffer and full timed
trace remain locally in `test-results/theme-rapid/`.

Before the fix, the PTY replay test forwarded the unfinished first chunk to
xterm. The installed-app replay deliberately holds that transport boundary
open for 150 ms and detects renders inside the unfinished frame. The real-CLI
diagnostic also detected 17 such renders during rapid and paced navigation.
The replay covers this captured output pattern. It does not establish native
Windows/macOS behavior or every terminal application's output protocol.

## Issue #81: MiniMax result beside the scrollbar

`issue-81-minimax-hardwrap.json` was captured from CloudNotes on 2026-11-30
through a dedicated local debugging connection after restarting Obsidian.
The existing MiniMax session was restored with its previous-tab shortcut;
no model prompt was submitted. The terminal used 70 columns and 46 rows,
OpenCode 2.4.1, Flatpak Obsidian 1.15.1, and the installed `ee1f417` build.

The note exists at `study/AI/explore AI/AIGC/platforms/minimax design.md`.
Rows 20 and 21 split its `.md` extension beside OpenCode's right scrollbar.
The provider recognized an earlier reference inside the question, but not
this `Created` result. Its reconstruction included each row's scrollbar glyph
and padding. The captured-row unit regression failed before trimming that
TUI decoration from output paragraphs. The app regression checks the final
result row explicitly, so the earlier question cannot make the test pass.
