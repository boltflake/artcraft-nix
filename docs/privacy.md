# Privacy, network traffic and Studio's analytics

## What leaves your machine

artcraft-nix adds nothing and, by default, takes nothing away. From an audit
of the apps' code at their latest releases (2026-11-22), with the four
follow-up checks settled against the pinned releases and Studio binaries on
2027-01-02:

- **The Craft Apps** use no telemetry or crash-report library. By default the
  only request they make on their own is the update check (see
  [Updating](updates.md#inside-the-apps)): a `GET` to
  `api.github.com/repos/storytold/<app>/releases`, with no account or device
  identifier. GitHub sees your IP address and the app's name, and for
  AniCraft and Craft Anything their version. CADCraft checks only once its
  config folder exists; TextureCraft, EffectCraft and MaterialCraft skip it
  when started with `--control`. Font and model downloads happen only when
  you ask. Even after you enable font downloads, the font store does not
  refresh font indexes at start (`craft-font-store` has a daily
  `update_indexes` helper, but neither `craft-font-manager` nor any packaged
  Craft App calls it; indexes refresh only when you click **Update sources**,
  click **Try Again** on a failed load, or add/edit a font source). One
  shared-store exception: WordCraft (v0.22.0) shares that download setting
  with its language packs, and once enabled fetches its pinned
  `storytold/craft-i18n` language-pack `index.json` once at start if no
  index for its current pin is cached yet (once cached, later starts make no
  request).
- **Craft Anything** (checked at v0.8.0, 2027-01-02):
  - **Discovery scan:** runs at start until first-run setup is done (and on
    later starts if no configured backend can build and no agent CLI is
    saved), as well as on demand (opening **Settings → AI** or the
    missing-builder prompt, clicking **Look again** / **Detect**, running
    `craft-anything-cli ai detect`, or running `craft-anything-cli rebuild`
    with no enabled backend). It checks AI API key environment variables,
    probes local AI servers on loopback (Ollama, LM Studio and its
    configured or nearby ports 1235–1239, llama.cpp, vLLM, Lemonade) and any
    private/LAN servers configured in OpenCode, reads host aliases from
    `~/.ssh/config` without running `ssh`, and searches `PATH` plus standard
    user and system bin folders for 16 known agent CLIs. The agent CLI scan
    is filesystem-only and executes nothing, with one exception: if more
    than one distinct `opencode` binary is found, it runs
    `<candidate> run --help` (checking for `--format` and `--standalone`,
    within a 900 ms scan budget and cached by path, mtime and size) to
    prefer OpenCode 2 over 1.x.
  - **Managed engine installs:** never start automatically at start, when
    opening a target, or when switching modes. Turning on Deep mode without
    Ghidra only opens a dialog, and in the UI downloading Ghidra or Godot
    waits for you to click **Download and use Ghidra** / **Download**;
    pinned tools (`adb`, `jadx`, `apktool`, `rizin`, `vineflower`) have no
    UI download button and are installed only via `engines_install` (CLI,
    MCP or an AI session). Once you start an AI session or an unrestricted
    MCP server, however, the `engines_install` tool (`Toolset::Setup`)
    requires no separate consent prompt and can be called by the model or
    MCP client (`craft-anything-cli mcp --restricted` blocks it). Ghidra
    (with its Java) and the pinned tools are verified against hardcoded
    SHA-256 pins before unpacking; Godot is verified against the SHA-512
    list (`SHA512-SUMS.txt`) fetched over HTTPS from its GitHub release.
- **ArtCraft Studio**, as shipped, even when nobody is signed in:
  - loads Google Analytics, Microsoft Clarity and Google Fonts in its window
    (see [Studio's analytics](#studios-analytics-hostfileblockanalytics) below
    to block the analytics);
  - checks the login with `api.storyteller.ai` at each start, and fetches the
    image and video model lists and the image cost from it;
  - polls Storyteller's job list while running: every 35 seconds when signed
    out (by its code, and timed on 2026-11-22);
  - tells a running Discord "Playing — Crafting Arts with ArtCraft" every 60
    seconds over Discord's local socket, so your Discord friends see it.

  Activity reports go to Storyteller only when you're signed in, and AI
  providers are called only when you act. PostHog (`us.i.posthog.com`) is
  bundled in Studio's frontend code, but is inert in the pinned `0.41.1`
  Linux builds on both x86_64 and aarch64 (checked 2027-01-02): the Linux
  release workflow does not set `VITE_POSTHOG_API_KEY`, the embedded
  `/assets/index-CwDGerO3.js` passes `void 0` to `posthog.init(...)` with no
  `phc_` token anywhere in the binary or assets, and `posthog-js` aborts
  before making any request.
- **Listening:** PhotoCraft and VectorCraft listen on `127.0.0.1` on a random
  port, behind a token, so a second launch can hand files to the running app.
  PdfCraft uses a Unix socket in `$XDG_RUNTIME_DIR/pdfcraft/`. The control
  servers and FigCraft's live sharing (port 47900) listen only when you turn
  them on.
- **Written elsewhere:** Studio keeps its data in `~/Artcraft`, and a cookie
  store (your sign-in) in `~/.cache/ai.artcraft.app/.cookies`.
  Craft Anything's `setup` command, after asking, writes its CLI's
  `/nix/store/…` path into other tools' MCP configs (Claude Code, Codex,
  Cursor and others). That path stops working after an update and garbage
  collection, so either use Home Manager's `programs.artcraft.mcp.enable`
  ([docs/installation.md](installation.md#home-manager), which regenerates
  `programs.mcp.servers` on each switch, with `--restricted` by default for
  Craft Anything), or point clients at a path that stays put instead:
  `/run/current-system/sw/bin/craft-anything-cli` with the NixOS module, or
  `~/.nix-profile/bin/craft-anything-cli` (or your profile's path).
  Graphical clients may not see your shell's `PATH`, so a bare name isn't
  enough.

## Studio's analytics: `hostFileBlockAnalytics`

Studio's window loads Google Analytics (`www.googletagmanager.com/gtag/js`)
and Microsoft Clarity (`www.clarity.ms/tag/`) every time, and has no setting
for it. By default artcraft-nix leaves Studio exactly as upstream builds it.
If you'd rather it didn't load them, the module can block those two names in
your machine's hosts file:

```nix
programs.artcraft.hostFileBlockAnalytics = true;
```

**What it does.** It adds `www.googletagmanager.com` and `www.clarity.ms` to
`networking.hosts`, each at both `0.0.0.0` and `::`. It doesn't change
Studio at all. Both trackers' other scripts and collection hosts are only
reached through these two loaders, so blocking them is enough: in testing,
Google Analytics' own host was never looked up, because its loader never
arrived. It works whether your system resolves names through `/etc/hosts`
directly (NixOS's default) or through systemd-resolved, which treats those
entries as names with no address; a VM test checks both.

**Read this before you turn it on:**

- **It's machine-wide.** Every program and every user on the machine gets no
  address for those two names, browsers included. A website that relies on
  Google Tag Manager may misbehave on this machine. It applies whenever it's
  set, whatever `enable`, `apps` and `excludeApps` say.
- **It doesn't block** a proxy that resolves names itself (an HTTP proxy set
  for your session), a program with its own DNS over HTTPS, an address
  already cached or written as a literal, systemd-resolved with
  `ReadEtcHosts=no`, a name service order customised to ask DNS first, or the
  same name mapped to a real address elsewhere in your hosts configuration
  (`extraHosts`, `hostFiles`), which may win.
- **Clear Studio's web cache** for it to take effect at once: a copy of a
  loader cached before you turned the option on can still run until it
  expires (on 2026-11-22 Google's loader allowed caching for 15 minutes,
  `max-age=900`; Clarity's none). Quit Studio and delete
  `~/.local/share/ai.artcraft.app/WebKitCache`. Only that folder:
  `~/.cache/ai.artcraft.app` holds your sign-in.
- **On or off takes effect for new lookups** after the rebuild; Studio or a
  browser already running may keep old answers until restarted.
- **`0.0.0.0` and `::` mean this machine** when resolved through
  `/etc/hosts`, so a local server listening on port 443 would receive those
  connections. Tested with a server there that accepts them and never
  answers: Studio still started as quickly as without one.
- **It covers what the audited Studio version (0.41.1) uses.** Each new Studio
  release is checked for third-party hosts in its page that aren't in the
  list below; a new one opens an issue for review. Blocking more is a
  decision made here, never automatic.
- It doesn't touch Studio's Storyteller traffic, Google Fonts or Discord
  presence.

`artcraft-nix doctor` reports whether the block is complete, partial (a
name at only one of the two addresses, so lookups for the other address
family go to DNS) or absent, and warns if a proxy is configured.

### Audited Studio host list

The committed list is `shared/studio-hosts.json`:

| Host | Status | What |
| --- | --- | --- |
| `www.googletagmanager.com` | blocked by the option | Google Analytics' loader |
| `www.clarity.ms` | blocked by the option | Microsoft Clarity's loader |
| `www.google-analytics.com` | disclosed | Google Analytics' collection host, reached only through its loader |
| `*.clarity.ms` | disclosed | Clarity's collection hosts (lettered subdomains a hosts file can't match) |
| `api.storyteller.ai` | disclosed | Storyteller: the login check, model lists, image cost and job polling |
| `fonts.googleapis.com`, `fonts.gstatic.com` | disclosed | Google Fonts |
| `unpkg.com` | disclosed | detect-gpu's benchmark data |
| `us.i.posthog.com` | disclosed | PostHog, inert in 0.41.1 Linux builds (`VITE_POSTHOG_API_KEY` unset; `posthog.init(void 0, …)` aborts with no token, checked 2027-01-02) |

### Without the module

On NixOS (both lines are needed):

```nix
networking.hosts = {
  "0.0.0.0" = [ "www.googletagmanager.com" "www.clarity.ms" ];
  "::" = [ "www.googletagmanager.com" "www.clarity.ms" ];
};
```

On another system, add these lines to `/etc/hosts`:

```
0.0.0.0 www.googletagmanager.com www.clarity.ms
::      www.googletagmanager.com www.clarity.ms
```

Back to [README](../README.md#the-nixos-module).
