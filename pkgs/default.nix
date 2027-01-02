# Every package this flake ships, built on the given pkgs. Used for the
# flake's own outputs (pinned nixpkgs), by the modules (the user's nixpkgs by
# default), and by the overlay (the user's).
{
  pkgs,
  # Merged into the pins, by repository (lib/versions.nix): for checks only.
  pinsOverlay ? { },
}:
let
  inherit (pkgs) lib;
  versions = import ../lib/versions.nix { inherit lib pinsOverlay; };
  callPackage = lib.callPackageWith (pkgs // { inherit versions; });
  names = import ../lib/packages.nix;
  inherit (names) entries repoOf companions;

  # builtins: the set's names must not need `pkgs` (through the overlay,
  # `pkgs` is the final package set, whose names depend on these).
  apps = builtins.mapAttrs (
    name: entry:
    callPackage ./craft-app.nix {
      inherit name entry;
      dlopenCommon = entries.dlopen.common;
    }
  ) entries.apps;

  all = apps // {
    artcraft-studio = callPackage ./artcraft-studio/package.nix { };
    pdfcraft-cli = callPackage ./pdfcraft-cli/package.nix { };
    figcraft-server = callPackage ./figcraft-server/package.nix { };
  };
  # Builtins only: through the overlay, `pkgs` is the final package set,
  # whose names depend on these: nothing here may touch `pkgs` or its lib.
  pinned = builtins.filter (n: builtins.pathExists (../versions + "/${repoOf.${n}}.json")) (
    builtins.attrNames all
  );
  set = builtins.intersectAttrs (builtins.listToAttrs (
    map (n: {
      name = n;
      value = null;
    }) pinned
  )) all;

  # Every desktop app and Studio, leaving out the companions and any
  # package whose release files upstream deleted.
  desktop = lib.filterAttrs (n: p: !builtins.elem n companions && !(p.meta.unavailable or false)) set;

  tools = {
    # `artcraft-nix doctor`, `artcraft-nix-init`, and the font set.
    doctor = callPackage ./doctor/package.nix {
      packages = set;
    };
    init = callPackage ./init/package.nix { };
    # The fonts listed in the apps (lib/fonts.nix): the default selection, free
    # ones only here (`.override { unfree = true; }` with allowUnfree).
    fonts = callPackage ./fonts { };
  };
in
set
// tools
// {
  default = pkgs.buildEnv {
    name = "artcraft-suite";
    paths = builtins.attrValues desktop;
    pathsToLink = [
      "/bin"
      "/share"
    ];
    passthru = {
      packages = builtins.attrNames desktop;
    };
    meta = {
      description = "Every ArtCraft desktop app and ArtCraft Studio";
      platforms = lib.platforms.linux;
    };
  };
}
