<img src="docs/header.svg" width="100%" alt="artcraft-nix: All ArtCraft applications, packaged for Nix within minutes">

<p align="center">
  <a href="https://boltflake.github.io/artcraft-nix/"><img src="docs/live-status.svg" width="272" alt="Live: package status"></a>
</p>

This flake packages every signed [ArtCraft](https://getartcraft.com) app from
[storytold](https://github.com/storytold) for `x86_64-linux` and
`aarch64-linux`: the 18 Craft Apps, ArtCraft Studio, and two companion
tools. It's a community project, not affiliated with or endorsed by the
ArtCraft team.

- **<ins>Always up to date</ins>.** A watcher checks every app's releases
  every minute. Each new release is tested and published here automatically,
  usually within minutes.
- **Tested before it's published.** Every package is built and smoke-tested
  on both systems for every update; `main` moves only if everything passes.
- **Signed releases, checked.** Each release's checksum file must carry a
  valid signature from upstream's release key, and every download must match
  it ([Signatures](docs/updates.md#signatures)).
- **One line to install.** `programs.artcraft.enable = true;` installs every
  desktop app, Studio, the fonts listed in the apps
  ([Fonts](docs/fonts.md)), and `artcraft-nix doctor`.
- **Nix stays in charge.** Built-in updaters can't replace the apps. When
  you see the update prompt and artcraft-nix has published that version, run
  `nix flake update artcraft-nix` and rebuild ([Updating](#updating)).

## Contents

- [Quick start](#quick-start)
- [Setup](#setup)
- [Packages](#packages)
- [The NixOS module](#the-nixos-module)
- [Updating](#updating)
- [NixOS stable](#nixos-stable)
- [When something isn't working: `artcraft-nix doctor`](#when-something-isnt-working-artcraft-nix-doctor)
- [Guides and references](#guides-and-references)

## Quick start

Try any desktop app, Studio, Craft App CLI, companion, or helper without
touching your configuration:

```sh
nix run github:boltflake/artcraft-nix#photocraft
nix run github:boltflake/artcraft-nix#artcraft-studio
nix run github:boltflake/artcraft-nix#photocraft-cli -- --help
nix run github:boltflake/artcraft-nix#pdfcraft-cli -- text some.pdf
nix run github:boltflake/artcraft-nix#doctor
```

Plain `nix run github:boltflake/artcraft-nix` lists the apps and exits 1,
since there's no single ArtCraft program. On macOS, it reports that only
Linux is supported.

## Setup

<details id="with-flakes" open>
<summary><b>Flake (NixOS)</b></summary>
<br>

```nix
{
  inputs.artcraft-nix.url = "github:boltflake/artcraft-nix";

  outputs = { nixpkgs, artcraft-nix, ... }: {
    nixosConfigurations.my-machine = nixpkgs.lib.nixosSystem {
      modules = [
        ./configuration.nix                       # your existing system configuration
        artcraft-nix.nixosModules.default
        {
          programs.artcraft = {
            enable = true;                        # every desktop app, Studio, fonts and `artcraft-nix doctor`

            # Optional: uncomment what you need
            # apps = [ "photocraft" "pdfcraft" ]; # install only these (companions too: "pdfcraft-cli", "figcraft-server")
            # excludeApps = [ "artcraft-studio" ];# or leave some out
            # nixpkgs = "stable";                 # NixOS stable's libraries (default: unstable)
            # hostFileBlockAnalytics = true;      # block Studio's analytics loaders in /etc/hosts, machine-wide (read docs/privacy.md first)
          };
        }
      ];
    };
  };
}
```

All options are in [The NixOS module](#the-nixos-module).

</details>

<details id="not-a-flake-yet">
<summary><b>If your system isn't a flake yet</b></summary>
<br>

Enable flakes in `configuration.nix`
(`nix.settings.experimental-features = [ "nix-command" "flakes" ];`),
rebuild, then generate `/etc/nixos/flake.nix`:

```sh
sudo nix run github:boltflake/artcraft-nix#init
```

Read what it prints before going on — it warns about anything the flake
would expose (such as private files in `/etc/nixos`) or couldn't see — then
run the rebuild command it prints, for example:

```sh
sudo nixos-rebuild switch
```

It stays on your current NixOS branch and never overwrites an existing
`flake.nix` (`-- --dry-run` previews it). See
[docs/installation.md](docs/installation.md#if-your-system-isnt-a-flake-yet)
for full details, the flake template and how to revert.

</details>

<details id="home-manager">
<summary><b>Home Manager</b></summary>
<br>

```nix
{ inputs, ... }:
{
  imports = [ inputs.artcraft-nix.homeManagerModules.default ];

  programs.artcraft = {
    enable = true;                        # every desktop app, Studio, fonts and `artcraft-nix doctor`
    # apps = [ "photocraft" "pdfcraft" ];
    # excludeApps = [ "artcraft-studio" ];
    # nixpkgs = "stable";
  };
}
```

Installs apps, `artcraft-nix doctor` and fonts into `home.packages` and
links `~/.local/share/fonts/artcraft-nix` via `xdg.dataFile` (no root
needed). Ensure GL/Vulkan drivers are enabled on NixOS
(`hardware.graphics.enable = true;`), or see below on another distribution.
Full details and direct `home.packages` usage are in
[docs/installation.md](docs/installation.md#home-manager).

</details>

<details id="without-flakes">
<summary><b>Without flakes</b></summary>
<br>

```sh
nix-env -f https://github.com/boltflake/artcraft-nix/archive/main.tar.gz -iA photocraft
```

```nix
# configuration.nix
let
  artcraft-nix = import (fetchTarball "https://github.com/boltflake/artcraft-nix/archive/main.tar.gz") { };
in
{
  imports = [ artcraft-nix.nixosModules.default ];
  programs.artcraft.enable = true;
}
```

See [docs/installation.md](docs/installation.md#without-flakes) for
`suite`, `stable`, cross-architecture `{ system = ...; }` and pinned
tarballs.

</details>

<details id="other-distributions">
<summary><b>Nix on another distribution</b></summary>
<br>

The packages run on any `x86_64` or `aarch64` Linux with Nix, through
[nixGL](https://github.com/nix-community/nixGL) for your distribution's GL
and Vulkan drivers:

```sh
nix profile install github:boltflake/artcraft-nix#photocraft
nix run --impure github:nix-community/nixGL -- photocraft
```

`artcraft-nix doctor` checks for nixGL and shadowing distribution packages.
See [docs/installation.md](docs/installation.md#nix-on-another-distribution).

</details>

## Packages

### Photos and images

| Package | What it is |
| --- | --- |
| `lightcraft` | Organise photos and develop raw files, non-destructively |
| `photocraft` | Edit photos and layered PSD documents |

### Video, animation and sound

| Package | What it is |
| --- | --- |
| `anicraft` | Draw and animate 2D vector art on a timeline |
| `effectcraft` | Motion graphics and visual effects compositor |
| `filmcraft` | Edit video, color and sound |
| `soundcraft` | Record, edit and mix audio and MIDI |

### 3D textures and materials

| Package | What it is |
| --- | --- |
| `materialcraft` | Design procedural PBR materials with node graphs |
| `texturecraft` | Paint PBR textures directly on 3D meshes |

### Design and drawing

| Package | What it is |
| --- | --- |
| `cadcraft` | Draft, dimension and plot 2D drawings |
| `designcraft` | Lay out magazines, books and print documents |
| `figcraft` | Design and prototype user interfaces |
| `stencilcraft` | Prepare vector paths, kerf compensation, tiling, and cutter jobs *(early development)* |
| `vectorcraft` | Draw and edit vector illustrations, SVG and PDF |

### Documents and office

| Package | What it is |
| --- | --- |
| `deckcraft` | Create and present slide decks |
| `gridcraft` | Calculate, analyse and chart data in workbooks |
| `pdfcraft` | Read, organize, combine, split and secure PDFs |
| `wordcraft` | Write and design documents; open and save Word files |

### AI

| Package | What it is |
| --- | --- |
| `artcraft-studio` | ArtCraft Studio: create AI images and video |
| `craft-anything` | Find out how any software works, then craft your own |

### Companion tools (headless)

| Package | What it is |
| --- | --- |
| `figcraft-server` | FigCraft's collaboration server, headless (from FigCraft's release) |
| `pdfcraft-cli` | PdfCraft's headless command-line tool (from PdfCraft's release) |

### Bundles and helpers

| Package | What it is |
| --- | --- |
| `craft-anything-ghidra` | Exposes nixpkgs' Ghidra (with OpenJDK 25) as `analyzeHeadless` for Craft Anything's Deep mode ([below](#craft-anything-deep-mode-ghidra)) |
| `default` | Every desktop app and Studio, in one environment (not the two companions) |
| `doctor` | `artcraft-nix doctor` ([below](#when-something-isnt-working-artcraft-nix-doctor)) |
| `fonts` | The fonts listed in the apps, the free ones ([docs/fonts.md](docs/fonts.md)) |
| `init` | Makes a NixOS system that isn't a flake yet into one with the apps |

**Runnable flake apps (`apps.<system>.<name>`):** every runnable package
above (all 18 Craft Apps, `artcraft-studio`, `figcraft-server`,
`pdfcraft-cli`, `doctor`, and `init`) plus every Craft App's `-cli`
(for example `#photocraft-cli`, `#wordcraft-cli`, `#craft-anything-cli`) is
exposed directly for `nix run`. `packages.<system>.default` is the desktop
bundle, while `apps.<system>.default` prints the app list and exits 1.
`fonts` has no executable, and `craft-anything-ghidra` is a `PATH` helper
rather than a standalone flake app.

**`pdfcraft` and `pdfcraft-cli`:** both install a `pdfcraft-cli` binary from
the same release. `nix run …#pdfcraft-cli` runs the standalone headless
companion (which has no OCR models); when you need OCR on the command line,
use `nix shell github:boltflake/artcraft-nix#pdfcraft -c pdfcraft-cli …`
(or install `pdfcraft`, which takes priority when both are installed).

**Upstream builds, as shipped:** desktop packages install binaries, desktop
entries, icons, metainfo, MIME types and licences (giving you menu entries
and file associations), patched only for NixOS libraries and started through
a small wrapper; each package file lists its changes and `as-shipped` holds
it to that list ([docs/updates.md](docs/updates.md#inside-the-apps)).
Current versions are on the
[status page](https://boltflake.github.io/artcraft-nix/), rebuilt about
hourly (it says "Out of date" if its last check against upstream is over
two hours old).

## The NixOS module

`programs.artcraft`:

| Option | Default | What it does |
| --- | --- | --- |
| `enable` | `false` | Install every desktop app and Studio (or `apps`, less `excludeApps`), and `artcraft-nix doctor`. |
| `apps` | `null` | Install only these packages, by name: any app, `artcraft-studio`, `pdfcraft-cli`, `figcraft-server`. Unknown names fail evaluation. |
| `excludeApps` | `[ ]` | Leave these out. |
| `nixpkgs` | `"unstable"` | Whose libraries the apps load: `"unstable"` or `"stable"` ([NixOS stable](#nixos-stable)). |
| `fonts.enable` | `true` | With `enable`, install the apps' fonts and expose them to apps that don't read fontconfig ([docs/fonts.md](docs/fonts.md)). |
| `fonts.include` | `null` | Install only these entries or groups (`null` = `office`, `metric`, `lookalikes`, `defaults`). Unknown names fail evaluation. |
| `fonts.exclude` | `[ ]` | Leave these font entries or groups out. Unknown names fail evaluation. |
| `fonts.unfree` | `allowUnfree` | Install unfree Office fonts (`aptos`, `corefonts`, `vista-fonts`). |
| `fonts.folder` | `"all"` | What `/usr/local/share/fonts/artcraft-nix` (and role-font links) holds: `"all"` of `fonts.packages`, `"artcraft"`, or `"none"`. |
| `craftAnything.ghidra.enable` | `false` | Expose nixpkgs' Ghidra (with OpenJDK 25) on `PATH` as `analyzeHeadless` for Craft Anything's Deep mode, when `craft-anything` is selected and available ([below](#craft-anything-deep-mode-ghidra)). |
| `hostFileBlockAnalytics` | `false` | Block Studio's two analytics loaders (`www.googletagmanager.com`, `www.clarity.ms`) in `/etc/hosts`, machine-wide ([below](#studios-analytics-hostfileblockanalytics)). |

- **Graphics & portals:** `enable` turns on `hardware.graphics.enable` by
  default when installing desktop apps or Studio (not for headless
  companions alone). File dialogs use an XDG desktop portal (falling back to
  `zenity` on `PATH`); desktop environments bring their own portal, while on
  a bare window manager you can enable `xdg.portal.enable = true;` with a
  backend such as `xdg-desktop-portal-gtk` or install `zenity`. The doctor
  tells you if neither is there.
- **Home Manager:** `homeManagerModules.default` offers the same
  `programs.artcraft` options at user scope, except `hostFileBlockAnalytics`
  and `hardware.graphics.enable`, with `fonts.folder` defaulting to
  `"artcraft"` (`"artcraft"` or `"none"`, under `~/.local/share/fonts`).
- **Overlay (without the module):** `overlays.default` exposes everything
  under `pkgs.artcraft-nix` and puts each package at top level unless
  nixpkgs has a different program of that name (replacing nixpkgs' own
  builds of the eleven storytold apps it packages). See
  [docs/installation.md](docs/installation.md#overlay-without-the-module).
- **Unavailable packages:** if upstream deletes a release's files, the
  module warns and leaves that package out even if `apps` names it, while
  installing the rest ([docs/updates.md](docs/updates.md#unavailable-packages)).

### Fonts: `programs.artcraft.fonts`

With `enable`, the module installs the fonts listed in the apps (~82 MB by
default, 65 MB without unfree Office fonts; or ~24 MB lean with
`fonts.include = [ "office" "metric" ]`) and links
`/usr/local/share/fonts/artcraft-nix` (or `~/.local/share/fonts/artcraft-nix`
in Home Manager) plus flat role-font links so apps that don't read
fontconfig can find them. See [docs/fonts.md](docs/fonts.md) for the full
catalogue, licences, substitutions, unfree rules and folder details.

### Craft Anything Deep mode (Ghidra)

Craft Anything's optional Deep mode uses Ghidra's headless analyzer
(`analyzeHeadless`). On NixOS, its guided installer downloads unpatched FHS
Ghidra and JDK 25 binaries that won't run, while nixpkgs' `pkgs.ghidra`
installs `ghidra-analyzeHeadless` rather than `analyzeHeadless`.

Enable the option in either the NixOS or Home Manager module (or install the
standalone `craft-anything-ghidra` / `pkgs.artcraft-nix.craft-anything-ghidra`
package alongside `craft-anything`):

```nix
programs.artcraft = {
  enable = true;
  apps = [ "craft-anything" ]; # or leave null for all desktop apps
  craftAnything.ghidra.enable = true;
};
```

- Leaves `craft-anything` itself unchanged (`as-shipped` contract preserved)
  and keeps Craft Anything's Clean room / Deep mode toggle under your control.
- Uses nixpkgs' source-built `pkgs.ghidra` (not `pkgs.ghidra-bin`, which
  lacks the ARM64 Linux native decompiler), following your
  `programs.artcraft.nixpkgs` pin (`"unstable"` or `"stable"`).
- Exports only `bin/analyzeHeadless`: your global `java`, `JAVA_HOME` and
  `ghidra` stay untouched, while sibling `launch.properties`
  (`JAVA_HOME_OVERRIDE`) and the wrapper supply OpenJDK 25 privately even
  without ambient Java or with an older JDK on `PATH`.
- Craft Anything checks `engines.ghidra.install_dir` and its managed engine
  store (`~/.config/craft-anything/engines/ghidra/`, or under
  `$CRAFT_ANYTHING_CONFIG_DIR`) **before** `PATH`; if you previously tried
  the in-app Ghidra download button, remove that managed copy so `PATH` wins.
  Verify what Craft Anything sees with:

```sh
craft-anything-cli --json engines-list
artcraft-nix doctor
```

### FigCraft server: `services.figcraft-server`

`nixosModules.default` also includes `services.figcraft-server` (or import
`nixosModules.figcraft-server` standalone) to run `figcraft-server` as a
hardened systemd service with optional scheduled backups. See
[docs/figcraft-server.md](docs/figcraft-server.md) for all options, TLS
reverse proxy setup and admin commands.

### Studio's analytics: `hostFileBlockAnalytics`

The Craft Apps include no telemetry (by default only GitHub release checks,
plus Craft Anything's local/configured backend discovery and WordCraft's
optional language-pack index when font downloads are enabled). ArtCraft
Studio loads Google Analytics (`www.googletagmanager.com`) and Microsoft
Clarity (`www.clarity.ms`) as shipped; `hostFileBlockAnalytics = true` adds
both loaders to `networking.hosts` at `0.0.0.0` and `::`, machine-wide. It
does not cover HTTP proxies that resolve names themselves, DoH, or custom
resolver configurations, and requires clearing
`~/.local/share/ai.artcraft.app/WebKitCache` to take effect immediately.
Read the full audit, caveats, audited host list and manual recipes in
[docs/privacy.md](docs/privacy.md) before turning it on.

## Updating

With a flake:

```sh
cd /etc/nixos                      # or wherever your flake is
nix flake update artcraft-nix      # just this input
sudo nixos-rebuild switch
```

New upstream releases are verified, tested on both Linux architectures, and
published to `main` automatically; every app version change gets a
`YYYY.MM.DD.N` release tag. Inside the apps, built-in updaters never
overwrite the Nix store — wait for the
[status page](https://boltflake.github.io/artcraft-nix/) and rebuild.

See [docs/updates.md](docs/updates.md) for updating non-flake, channel,
profile, `npins`/`niv` and Home Manager setups, pinning and rolling back,
the release Atom feed, nixpkgs cadence, GPG signatures and unavailable
packages.

## NixOS stable

`programs.artcraft.nixpkgs` chooses whose libraries the apps load (Mesa,
Wayland, X11, WebKitGTK for Studio, …) without changing app versions:

| `nixpkgs` | Libraries |
| --- | --- |
| `"unstable"` (default) | the `nixos-unstable` this flake pins |
| `"stable"` | the current NixOS release (26.11 today), at the revision this flake pins and tests |

Without the module, use `artcraft-nix.legacyPackages.<system>.stable`. Pick
`"stable"` if an app hits graphics issues so Mesa matches a stable NixOS
system's GPU drivers (it follows this flake's pin, not your system, so you
may still get a second copy of the libraries). If a release fails checks
only on NixOS stable, the stable set stays on the last passing versions
until it catches up (shown on the
[status page](https://boltflake.github.io/artcraft-nix/) and in a
`stable-behind` issue).

## When something isn't working: `artcraft-nix doctor`

The module installs `artcraft-nix doctor`; without it, run
`nix run github:boltflake/artcraft-nix#doctor`. It is read-only (no sudo,
exits 1 if a problem is found) and checks:

- whether each app on `PATH` is artcraft-nix's or shadowed by another copy
  (nixpkgs, deb/rpm or other distro package, or a manual install);
- copies outside Nix: Flatpaks (`ai.storyteller.*`), AppImages in
  `~/Applications`, `~/AppImages` and `~/.local/bin`, the ArtCraft Launcher,
  and distribution packages;
- GL/Vulkan drivers (`/run/opengl-driver`, Vulkan ICDs) or nixGL on other
  distributions;
- whether an XDG desktop portal answers on the session bus, or `zenity` is
  on `PATH`, for file dialogs;
- the module's font folder links under `/usr/local/share/fonts` (NixOS) or
  `~/.local/share/fonts` (Home Manager) — `artcraft-nix` and role-font
  links;
- when `craft-anything` (or `craft-anything-cli`) is on `PATH`, whether
  `analyzeHeadless`, its private JDK and native decompiler are available for
  Craft Anything's Deep mode
  ([Craft Anything Deep mode (Ghidra)](#craft-anything-deep-mode-ghidra));
- Studio's analytics block in `/etc/hosts` and proxies that bypass it.

```
$ artcraft-nix doctor
artcraft-nix doctor (this build: nixpkgs unstable)

The apps on PATH
  ok: photocraft: artcraft-nix's (photocraft 0.23.1)
  note: gridcraft at /run/current-system/sw/bin/gridcraft is another Nix package's (nixpkgs packages some of the apps too), not artcraft-nix's (…)

Copies outside Nix
  PROBLEM: AppImage /home/me/Applications/PhotoCraft-0.22.0-x86_64.AppImage
    -> it updates itself and can shadow the Nix app; delete it if artcraft-nix's is the one you use

Graphics drivers
  ok: GL drivers in /run/opengl-driver
  ok: Vulkan drivers: 2 ICD file(s)
…
1 problem(s) found.
```

**Reporting problems.** Report security issues privately per
[SECURITY.md](SECURITY.md). For packaging issues, run the doctor first, then
[open an issue](https://github.com/boltflake/artcraft-nix/issues) with its
output, your artcraft-nix commit or release, and steps to reproduce. App
bugs that also happen without Nix belong upstream under
[storytold](https://github.com/storytold).

## Guides and references

- [Installation and setup](docs/installation.md) — `init`, non-flakes, Home Manager, overlay, nixGL
- [Fonts (`programs.artcraft.fonts`)](docs/fonts.md) — full font catalogue, licences, substitutions, unfree rules, font folder
- [FigCraft server (`services.figcraft-server`)](docs/figcraft-server.md) — options, backups, TLS reverse proxy, admin commands
- [Privacy, network traffic and Studio's analytics](docs/privacy.md) — full audit, Craft Anything details, `hostFileBlockAnalytics`, Studio host list
- [Updating, pinning, releases and packaging details](docs/updates.md) — update recipes, rollback, release feed, signatures, unavailable packages, supported systems
- [Acceptance matrix](docs/acceptance-matrix.md) — per-package archive layout, libraries and smoke evidence
- [Security](SECURITY.md) · [Maintaining artcraft-nix](MAINTAINING.md)

## License

The Nix code and scripts here are under the [MIT License](LICENSE). The apps
are storytold's, under MIT or Apache-2.0, with fonts under the SIL Open Font
License; each package installs their licence files.
