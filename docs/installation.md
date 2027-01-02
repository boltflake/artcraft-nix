# Installation and setup

Detailed setup recipes for [artcraft-nix](../README.md): converting a
non-flake NixOS system, non-flake imports, Home Manager, the overlay and
running on another Linux distribution.

For the minimal flake example, see [Setup](../README.md#setup) in the README.

## Contents

- [If your system isn't a flake yet](#if-your-system-isnt-a-flake-yet)
- [Without flakes](#without-flakes)
- [Home Manager](#home-manager)
- [Overlay (without the module)](#overlay-without-the-module)
- [Nix on another distribution](#nix-on-another-distribution)

## If your system isn't a flake yet

1. Turn flakes on: add this line to your `configuration.nix`, then run
   `sudo nixos-rebuild switch`:

   ```nix
   nix.settings.experimental-features = [ "nix-command" "flakes" ];
   ```

2. Turn your system into a flake with the ArtCraft apps:

   ```sh
   sudo nix run github:boltflake/artcraft-nix#init
   ```

   Read what it prints before you go on: it warns about anything the flake
   would expose or couldn't see. Then:

   ```sh
   sudo nixos-rebuild switch
   ```

   This writes `/etc/nixos/flake.nix` with the apps enabled, on the same
   NixOS branch your system follows now, so it stays on its release. An
   existing `flake.nix` is never overwritten. To see the file first, add
   `-- --dry-run`. It prints the rebuild command to use.

   To go back, delete `flake.nix` (and `flake.lock`); if you've rebuilt
   with it, rebuild again or boot the previous generation.
   `nix flake init -t github:boltflake/artcraft-nix` gives you the same
   template to fill in yourself.

## Without flakes

Everything the flake has (the packages, the NixOS and Home Manager modules,
and the overlay) also works with `nix-env`, `nix-shell`, `nix-build` or an
`import`:

```sh
# Install one app for your user (run it again to update):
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

- Your machine's packages are at the top: `photocraft`, `artcraft-studio`
  and the rest; `suite` is every desktop app and Studio together. Another
  machine type's: `{ system = "aarch64-linux"; }` in the `{ }`.
- `artcraft-nix.flake` has every flake output (including `apps`).
- `artcraft-nix.stable` is the [NixOS stable](../README.md#nixos-stable)
  package set for the selected system.
- For a fixed set of versions, use a release's tarball
  (`…/archive/2026.11.22.1.tar.gz`) or a commit's (see
  [Pinning and rolling back](updates.md#pinning-and-rolling-back)).

## Home Manager

Import `homeManagerModules.default` (or `homeManagerModules.artcraft`) and
enable `programs.artcraft`:

```nix
{ inputs, ... }:
{
  imports = [ inputs.artcraft-nix.homeManagerModules.default ];

  programs.artcraft = {
    enable = true;                        # every desktop app, Studio, fonts and `artcraft-nix doctor`

    # Optional: uncomment what you need
    # apps = [ "photocraft" "pdfcraft" ]; # install only these (companions too: "pdfcraft-cli", "figcraft-server")
    # excludeApps = [ "artcraft-studio" ];# or leave some out
    # nixpkgs = "stable";                 # NixOS stable's libraries (default: unstable)

    # Non-NixOS Linux: wrap desktop apps and Studio via Home Manager's nixGL
    # (also set `targets.genericLinux.nixGL.packages` in your HM config)
    # nixGL.enable = true;

    # Declarative MCP server registration (Home Manager 25.11+):
    # registers `<app>-cli mcp` in `programs.mcp.servers` (wire into clients
    # via `enableMcpIntegration` where supported — OpenCode on 25.11+,
    # Claude Code, Codex and Zed on 26.05+ — or point clients at mcp.json)
    # mcp = {
    #   enable = true;
    #   root = "/home/alice/artcraft";    # existing directory for read/write roots
    # };
  };
}
```

The module installs the apps, `artcraft-nix doctor` and the fonts into
`home.packages`, enables `fonts.fontconfig.enable` by default when fonts
are installed, and links `~/.local/share/fonts/artcraft-nix` (plus flat
`carlito`, `liberation` and `dejavu` role-font links when present) via
`xdg.dataFile`, without needing root. Options match the
[NixOS module](../README.md#the-nixos-module) except the system-wide ones:
`hostFileBlockAnalytics` (which edits `/etc/hosts` and requires root) and
`hardware.graphics.enable` aren't in the Home Manager module, and
`fonts.folder` defaults to `"artcraft"` and takes `"artcraft"` or `"none"`
(since Home Manager has no separate `fonts.packages`).

Home Manager-only options:

| Option | Default | What it does |
| --- | --- | --- |
| `nixGL.enable` | `false` | Wrap desktop apps and Studio with `config.lib.nixGL.wrap` for non-NixOS Linux (companions and `doctor` stay unwrapped; warns if `targets.genericLinux.nixGL.packages` isn't configured). |
| `mcp.enable` | `false` | Register selected Craft Apps' unwrapped `<app>-cli mcp` servers in Home Manager's `programs.mcp.servers` (Home Manager 25.11+; skips Studio and `figcraft-server`, falls back to `pdfcraft-cli` when desktop `pdfcraft` isn't selected). |
| `mcp.root` | `null` | Existing absolute directory passed to `--automation-read-root` and `--automation-write-root` for apps that support roots (required for `anicraft`, `craft-anything`, `designcraft`, `figcraft`, `photocraft`, `texturecraft` and `wordcraft`; `filmcraft`, `gridcraft`, `lightcraft` and `stencilcraft` ignore it). |

- **`nixGL.enable`:** set `targets.genericLinux.nixGL.packages` (Home
  Manager 25.11+; `nixGL.packages` on 25.05). If it is unset or `null`, the
  module warns and installs the packages unwrapped.
- **`mcp.enable` and `mcp.root`:** enables `programs.mcp.enable` by default
  when at least one server is registered, runs servers headless where
  supported, and passes `--restricted` to `craft-anything` by default.
  `mcp.root` must be an existing absolute path (`~` is not expanded).
  Per-server `command` and `args` use `lib.mkDefault`, so you can override
  individual servers in `programs.mcp.servers.<app>` without list
  concatenation. `programs.mcp` writes `~/.config/mcp/mcp.json` on Home
  Manager 25.11+; client `enableMcpIntegration` options vary by release
  (OpenCode supports it on 25.11+, while Claude Code, Codex and Zed require
  26.05+ or manual client configuration on 25.11).

Without the module, the packages also work directly in `home.packages`:

```nix
{ inputs, pkgs, ... }:
{
  home.packages = with inputs.artcraft-nix.packages.${pkgs.stdenv.hostPlatform.system}; [
    photocraft
    pdfcraft
    artcraft-studio
  ];
}
```

The apps need GL or Vulkan drivers: on NixOS set
`hardware.graphics.enable = true;` in the system configuration (the NixOS
module does it for you). On another distribution, enable `nixGL.enable`
with `targets.genericLinux.nixGL.packages` or see below.

## Overlay (without the module)

The overlay puts everything under `pkgs.artcraft-nix`, and each package at
the top level too, unless your nixpkgs has a different program by that name:

```nix
nixpkgs.overlays = [ artcraft-nix.overlays.default ];
environment.systemPackages = [ pkgs.photocraft pkgs.artcraft-nix.artcraft-studio ];
hardware.graphics.enable = true;
```

nixpkgs packages eleven of the apps itself, from storytold's own repositories
(PhotoCraft, VectorCraft, FilmCraft, LightCraft, PdfCraft, EffectCraft,
SoundCraft, WordCraft, DeckCraft, CADCraft, GridCraft). The overlay replaces
those with this flake's tested, current builds; a check makes sure that's
only ever done for the same program.

## Nix on another distribution

The packages run on any x86_64 or aarch64 Linux with Nix, but Nix's apps
can't load your distribution's GL and Vulkan drivers by themselves. With
Home Manager, set `targets.genericLinux.nixGL.packages` and
`programs.artcraft.nixGL.enable = true;` to wrap the desktop apps and
Studio automatically. Without Home Manager, run them through
[nixGL](https://github.com/nix-community/nixGL):

```sh
nix profile install github:boltflake/artcraft-nix#photocraft
nix run --impure github:nix-community/nixGL -- photocraft
```

`artcraft-nix doctor` checks for nixGL (both nixGL-wrapped apps on `PATH`
and shell nixGL variables) and for copies of the apps installed by your
package manager, which can shadow Nix's.
