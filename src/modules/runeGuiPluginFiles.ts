export const RUNE_GUI_PLUGIN_ID = "obsidian-opencode";
export const RUNE_GUI_PLUGIN_NAME = "Obsidian OpenCode";
export const RUNE_GUI_PLUGIN_VERSION = "1.0.0";
export const RUNE_GUI_PLUGIN_CONTRACT = "1.23";

export interface RuneGuiPluginFileSet {
	readonly "package.json": string;
	readonly "gui/plugin.toml": string;
	readonly "gui/init.js": string;
}

const PACKAGE_JSON = JSON.stringify(
	{
		name: "obsidian-opencode-gui",
		version: RUNE_GUI_PLUGIN_VERSION,
		type: "module",
		exports: {
			"./gui-experimental": "./gui/plugin.toml",
		},
	},
	null,
	2
) + "\n";

const PLUGIN_TOML = [
	`id = "${RUNE_GUI_PLUGIN_ID}"`,
	`name = "${RUNE_GUI_PLUGIN_NAME}"`,
	`version = "${RUNE_GUI_PLUGIN_VERSION}"`,
	`contract = "${RUNE_GUI_PLUGIN_CONTRACT}"`,
	`entry = "init.js"`,
	`capabilities = ["network"]`,
	"",
].join("\n");

// Plain ESM Psychoscript plugin loaded by stock OpenCode v2.7+ Rune Web (`wasm32`).
// Communicates strictly with the local Obsidian plugin over authenticated loopback HTTP long-polling.
const INIT_JS = `import { defineWindow } from "@opencode/plugin";
import * as ui from "@opencode/ui";

const MARKDOWN_HREF_RE = /\\.(?:md|markdown)(?::\\d+(?::\\d+)?)?(?:#.*)?$/i;
const EXTERNAL_SCHEME_RE = /^(?:https?|mailto|obsidian|vscode|cursor):/i;

function isObsidianMarkdownHref(rawHref) {
  if (typeof rawHref !== "string") return false;
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return false;
  if (trimmed.startsWith("file://")) {
    const clean = trimmed.slice("file://".length).split("?")[0];
    return MARKDOWN_HREF_RE.test(clean);
  }
  const withoutQuery = trimmed.split("?")[0];
  return MARKDOWN_HREF_RE.test(withoutQuery);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseResponseJson(res) {
  if (!res) return null;
  if (typeof res === "string") {
    try { return JSON.parse(res); } catch (_) { return null; }
  }
  const text = typeof res.text === "string"
    ? res.text
    : (typeof res.body === "string" ? res.body : "");
  if (text) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
  if (res.json && typeof res.json === "object") {
    return res.json;
  }
  return null;
}

function normalizeSlashes(p) {
  return typeof p === "string" ? p.replace(/\\\\/g, "/") : "";
}

function safeRoutedSession(Sessions) {
  try {
    const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
    if (!routed || typeof routed !== "object") return { sessionId: null, directory: null };
    return {
      sessionId: typeof routed.id === "string" ? routed.id : null,
      directory: typeof routed.directory === "string" ? routed.directory : null,
    };
  } catch (_) {
    return { sessionId: null, directory: null };
  }
}

function findMatchingFilePanel(Layout, Workspace, directory, filePath) {
  if (!Layout || typeof Layout.StoredPanels !== "function") return null;
  let panels;
  try {
    panels = Layout.StoredPanels();
  } catch (_) {
    return null;
  }
  if (!Array.isArray(panels) || panels.length === 0) return null;
  const candidates = new Set();
  const normPath = normalizeSlashes(filePath);
  if (normPath) {
    candidates.add("file://" + normPath);
    candidates.add("file://" + normPath.replace(/^\\/+/, ""));
  }
  if (directory && normPath) {
    const normDir = normalizeSlashes(directory).replace(/\\/+$/, "");
    if (normPath.startsWith(normDir + "/")) {
      candidates.add("file://" + normPath.slice(normDir.length + 1));
    }
    try {
      if (Workspace && typeof Workspace.Relative === "function") {
        const rel = normalizeSlashes(Workspace.Relative(directory, filePath));
        if (rel) candidates.add("file://" + rel.replace(/^\\/+/, ""));
      }
    } catch (_) {}
  }
  for (const panelId of panels) {
    if (typeof panelId === "string" && candidates.has(panelId)) {
      return panelId;
    }
  }
  return null;
}

export default defineWindow((ctx) => {
  const Http = ctx.GetService("Http");
  const Composer = ctx.GetService("Composer");
  const Sessions = ctx.GetService("Sessions");
  const Theme = ctx.GetService("Theme");
  const Toast = ctx.GetService("Toast");
  const Layout = ctx.GetService("Layout");
  const Workspace = ctx.GetService("Workspace");

  const opts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
  const bridgePort = Number(opts.bridgePort || 0);
  const token = typeof opts.token === "string" ? opts.token : "";

  if (!Number.isInteger(bridgePort) || bridgePort <= 0 || bridgePort > 65535 || !token) {
    return;
  }

  const baseUrl = "http://127.0.0.1:" + String(bridgePort);
  const authHeaders = {
    "X-Obsidian-Token": token,
    "Content-Type": "application/json",
  };

  let disposed = false;
  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      disposed = true;
    });
  }

  async function postEvent(payload) {
    if (disposed) return false;
    try {
      const res = await Http.FetchAsync({
        url: baseUrl + "/event",
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(payload),
        timeout: 5,
      });
      return Boolean(res && res.ok);
    } catch (_) {
      return false;
    }
  }

  async function postResult(id, ok, data, error) {
    if (disposed) return;
    try {
      await Http.FetchAsync({
        url: baseUrl + "/result",
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id, ok, data, error }),
        timeout: 5,
      });
    } catch (_) {
      // Ignore transient bridge disconnect during teardown.
    }
  }

  // 1a. Intercept inline Markdown link clicks and route them to Obsidian's native editor.
  ctx.AddLinkHandler({
    id: "obsidian-markdown-links",
    priority: 1000,
    match: (link) => Boolean(link && isObsidianMarkdownHref(link.href)),
    exists: (link) => Boolean(link && isObsidianMarkdownHref(link.href)),
    open: (link) => {
      const routed = safeRoutedSession(Sessions);
      void postEvent({
        type: "open-link",
        href: link.href,
        base: typeof link.base === "string" ? link.base : undefined,
        sessionId: typeof link.sessionId === "string" ? link.sessionId : routed.sessionId,
        directory: routed.directory,
        background: Boolean(link.background),
      });
      return true;
    },
  });

  // 1b. Intercept Markdown files opened in Rune's file viewer (file tree, tool cards, changes).
  let lastViewerKey = "";
  let lastViewerAt = 0;
  function openFileFromViewer(props, force) {
    if (!props || typeof props.path !== "string" || !props.path.trim()) return;
    const routed = safeRoutedSession(Sessions);
    const directory = typeof props.directory === "string" && props.directory ? props.directory : routed.directory;
    const sessionId = typeof props.sessionId === "string" && props.sessionId ? props.sessionId : routed.sessionId;
    const key = String(sessionId || "") + "|" + props.path;
    const now = Date.now();
    if (!force && key === lastViewerKey && now - lastViewerAt < 800) {
      return;
    }
    lastViewerKey = key;
    lastViewerAt = now;
    void postEvent({
      type: "open-link",
      href: props.path,
      sessionId,
      directory,
      background: false,
    });
    if (!force && Layout && typeof Layout.ClosePanel === "function") {
      setTimeout(() => {
        if (disposed) return;
        const panelId = findMatchingFilePanel(Layout, Workspace, directory, props.path);
        if (panelId) {
          try {
            Layout.ClosePanel(panelId);
          } catch (_) {}
        }
      }, 0);
    }
  }

  if (typeof ctx.AddFileViewer === "function") {
    ctx.AddFileViewer({
      id: "obsidian-markdown-viewer",
      title: "Obsidian",
      extensions: ["md", "markdown"],
      render: (_renderCtx, props) => {
        openFileFromViewer(props, false);
        const label = props && typeof props.path === "string" ? props.path : "Markdown note";
        if (ui && typeof ui.col === "function" && typeof ui.text === "function" && typeof ui.button === "function") {
          return ui.col({ gap: 8, padding: 16 }, [
            ui.text("Opened in Obsidian: " + label),
            ui.button("Open in Obsidian", {
              onClick: () => openFileFromViewer(props, true),
            }),
          ]);
        }
        return ui && typeof ui.text === "function" ? ui.text("Opened in Obsidian: " + label) : null;
      },
    });
  }

  // 2. Expose native "Edit draft in Obsidian" trigger from Rune's command palette & composer pill.
  function requestObsidianDraftEdit(explicitSessionId, explicitDirectory) {
    const routed = safeRoutedSession(Sessions);
    const active = Composer && typeof Composer.Active === "function" ? Boolean(Composer.Active()) : false;
    if (!active) {
      try {
        Toast && Toast.Show && Toast.Show({ message: "Open a session composer first to edit a draft in Obsidian." });
      } catch (_) {}
      return;
    }
    const text = typeof Composer.Text === "function" ? String(Composer.Text() || "") : "";
    const directory = explicitDirectory
      || (typeof Composer.Directory === "function" ? Composer.Directory() : null)
      || routed.directory;
    const sessionId = explicitSessionId || routed.sessionId;
    void postEvent({
      type: "edit-draft-requested",
      sessionId,
      directory,
      text,
    });
  }

  if (typeof ctx.AddCommand === "function") {
    ctx.AddCommand({
      id: "edit-draft-in-obsidian",
      title: "Obsidian: Edit composer draft in Obsidian",
      run: () => requestObsidianDraftEdit(null, null),
    });
  }

  if (typeof ctx.AddComposerPill === "function") {
    ctx.AddComposerPill({
      id: "edit-in-obsidian",
      order: 90,
      show: () => ({
        label: "Obsidian draft",
        title: "Edit composer draft in Obsidian",
      }),
      run: (props) => {
        const sid = props && typeof props.sessionId === "string" ? props.sessionId : null;
        const dir = props && typeof props.directory === "string" ? props.directory : null;
        requestObsidianDraftEdit(sid, dir);
      },
    });
  }

  // 3. Observe manual theme switches for future #97 follow-Obsidian-theme coordination.
  if (Theme && Theme.Changed) {
    const subscribe = typeof Theme.Changed.Connect === "function"
      ? Theme.Changed.Connect.bind(Theme.Changed)
      : (typeof Theme.Changed.Subscribe === "function" ? Theme.Changed.Subscribe.bind(Theme.Changed) : null);
    if (subscribe) {
      try {
        subscribe((info) => {
          if (!info || typeof info !== "object") return;
          void postEvent({
            type: "theme-changed",
            themeId: typeof info.id === "string" ? info.id : null,
            scheme: typeof info.scheme === "string" ? info.scheme : null,
          });
        });
      } catch (_) {
        // Optional signal; never block core Links/Composer integration.
      }
    }
  }

  async function handleCommand(cmd) {
    if (!cmd || typeof cmd.id !== "string" || typeof cmd.type !== "string") return;
    const payload = cmd.payload && typeof cmd.payload === "object" ? cmd.payload : {};

    try {
      if (cmd.type === "ping") {
        const routed = safeRoutedSession(Sessions);
        await postResult(cmd.id, true, {
          pluginVersion: "${RUNE_GUI_PLUGIN_VERSION}",
          contract: "${RUNE_GUI_PLUGIN_CONTRACT}",
          sessionId: routed.sessionId,
          directory: routed.directory,
          composerActive: Boolean(Composer && typeof Composer.Active === "function" && Composer.Active()),
        });
        return;
      }

      if (cmd.type === "get-draft") {
        const active = Boolean(Composer && typeof Composer.Active === "function" && Composer.Active());
        if (!active) {
          await postResult(cmd.id, false, null, "No active Rune composer is open.");
          return;
        }
        const routed = safeRoutedSession(Sessions);
        const text = typeof Composer.Text === "function" ? String(Composer.Text() || "") : "";
        const directory = (typeof Composer.Directory === "function" ? Composer.Directory() : null) || routed.directory;
        await postResult(cmd.id, true, {
          text,
          sessionId: routed.sessionId,
          directory,
          isEmpty: typeof Composer.IsEmpty === "function" ? Boolean(Composer.IsEmpty()) : text.length === 0,
        });
        return;
      }

      if (cmd.type === "set-draft") {
        const active = Boolean(Composer && typeof Composer.Active === "function" && Composer.Active());
        if (!active) {
          await postResult(cmd.id, false, null, "No active Rune composer is open.");
          return;
        }
        const routed = safeRoutedSession(Sessions);
        if (typeof payload.expectedSessionId === "string" && payload.expectedSessionId && routed.sessionId !== payload.expectedSessionId) {
          await postResult(
            cmd.id,
            false,
            null,
            "Active Rune session changed (" + String(routed.sessionId || "none") + " != " + payload.expectedSessionId + ")."
          );
          return;
        }
        const nextText = typeof payload.text === "string" ? payload.text : "";
        Composer.SetText(nextText);
        if (payload.focus !== false && typeof Composer.Focus === "function") {
          Composer.Focus();
        }
        // Rune commits SetText on the next frame; wait briefly and confirm readback.
        await sleep(30);
        const confirmed = typeof Composer.Text === "function" ? String(Composer.Text() || "") : nextText;
        await postResult(cmd.id, true, {
          text: confirmed,
          matched: confirmed === nextText,
          sessionId: routed.sessionId,
        });
        return;
      }

      if (cmd.type === "insert-text") {
        const active = Boolean(Composer && typeof Composer.Active === "function" && Composer.Active());
        if (!active) {
          await postResult(cmd.id, false, null, "No active Rune composer is open.");
          return;
        }
        const text = typeof payload.text === "string" ? payload.text : "";
        Composer.InsertText(text);
        if (payload.focus !== false && typeof Composer.Focus === "function") {
          Composer.Focus();
        }
        await postResult(cmd.id, true, { inserted: true });
        return;
      }

      if (cmd.type === "attach-file") {
        const active = Boolean(Composer && typeof Composer.Active === "function" && Composer.Active());
        if (!active || typeof Composer.AttachFile !== "function") {
          await postResult(cmd.id, false, null, "Composer.AttachFile is unavailable.");
          return;
        }
        const spec = {
          path: String(payload.path || ""),
          origin: typeof payload.origin === "string" ? payload.origin : "file",
        };
        if (typeof payload.startLine === "number") spec.startLine = payload.startLine;
        if (typeof payload.stopLine === "number") spec.stopLine = payload.stopLine;
        if (typeof payload.comment === "string") spec.comment = payload.comment;
        if (typeof payload.preview === "string") spec.preview = payload.preview;
        const attachmentId = Composer.AttachFile(spec);
        if (!attachmentId) {
          await postResult(cmd.id, false, null, "Rune did not accept the file attachment.");
          return;
        }
        if (payload.focus !== false && typeof Composer.Focus === "function") {
          Composer.Focus();
        }
        await postResult(cmd.id, true, { attachmentId });
        return;
      }

      if (cmd.type === "attach-quote") {
        const active = Boolean(Composer && typeof Composer.Active === "function" && Composer.Active());
        if (!active || typeof Composer.AttachQuote !== "function") {
          await postResult(cmd.id, false, null, "Composer.AttachQuote is unavailable.");
          return;
        }
        Composer.AttachQuote({
          text: String(payload.text || ""),
          label: typeof payload.label === "string" ? payload.label : undefined,
          source: typeof payload.source === "string" ? payload.source : undefined,
          focus: payload.focus !== false,
        });
        await postResult(cmd.id, true, { attached: true });
        return;
      }

      await postResult(cmd.id, false, null, "Unknown command: " + cmd.type);
    } catch (err) {
      await postResult(cmd.id, false, null, err && err.message ? String(err.message) : String(err));
    }
  }

  async function runBridgeLoop() {
    const routed = safeRoutedSession(Sessions);
    await postEvent({
      type: "ready",
      pluginId: "${RUNE_GUI_PLUGIN_ID}",
      pluginVersion: "${RUNE_GUI_PLUGIN_VERSION}",
      contract: "${RUNE_GUI_PLUGIN_CONTRACT}",
      sessionId: routed.sessionId,
      directory: routed.directory,
    });

    let backoffMs = 250;
    while (!disposed) {
      try {
        const res = await Http.FetchAsync({
          url: baseUrl + "/poll",
          method: "GET",
          headers: { "X-Obsidian-Token": token },
          timeout: 20,
        });
        if (!res || !res.ok) {
          if (res && res.status === 401) {
            // Token rotated (new Obsidian launch); stop polling until plugin reloads with fresh options.
            return;
          }
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5000);
          continue;
        }
        backoffMs = 250;
        const body = parseResponseJson(res);
        const commands = body && Array.isArray(body.commands) ? body.commands : [];
        for (const cmd of commands) {
          if (disposed) return;
          await handleCommand(cmd);
        }
      } catch (_) {
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
    }
  }

  void runBridgeLoop();

  return () => {
    disposed = true;
  };
});
`;

export function buildRuneGuiPluginFiles(): RuneGuiPluginFileSet {
	return {
		"package.json": PACKAGE_JSON,
		"gui/plugin.toml": PLUGIN_TOML,
		"gui/init.js": INIT_JS,
	};
}
