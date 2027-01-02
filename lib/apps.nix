# Runnable flake apps (`apps.<system>.<name>`): every individually runnable
# package in `packages` (the 18 Craft Apps, ArtCraft Studio, the two
# companions, `doctor` and `init`), each Craft App's secondary `-cli` binary
# when its name isn't reserved by a package, and `default` which lists them.
{
  lib,
  pkgs,
  packages,
}:
let
  names = import ./packages.nix;
  # Package and tool names reserved so a Craft App's secondary binary (such as
  # pdfcraft's own `pdfcraft-cli`) can never shadow or take over a top-level
  # package app (the standalone `pdfcraft-cli` companion).
  reserved = names.all ++ names.tools ++ [ "default" ];

  primaryNames = builtins.filter (n: packages ? ${n}) (
    names.all
    ++ [
      "doctor"
      "init"
    ]
  );

  primaryApps = lib.genAttrs primaryNames (
    n:
    let
      pkg = packages.${n};
    in
    {
      type = "app";
      program = "${pkg}/bin/${pkg.meta.mainProgram}";
      meta.description = pkg.meta.description;
    }
  );

  secondaryApps = builtins.listToAttrs (
    lib.concatMap (
      n:
      let
        pkg = packages.${n};
        entry = names.entries.apps.${n};
        unavailable = pkg.meta.unavailable or false;
        extraBins = builtins.filter (
          b: b != pkg.meta.mainProgram && !(builtins.elem b reserved)
        ) entry.bins;
      in
      map (bin: {
        name = bin;
        value = {
          type = "app";
          program = "${pkg}/bin/${bin}";
          meta.description =
            if unavailable then
              "${bin} (unavailable)"
            else
              "Command-line interface for ${n}: ${pkg.meta.description}";
        };
      }) extraBins
    ) (builtins.filter (n: packages ? ${n}) names.appNames)
  );

  listed = builtins.filter (n: packages ? ${n}) (names.all ++ [ "doctor" ]);
in
primaryApps
// secondaryApps
// {
  # Plain `nix run` names the apps and exits non-zero: there is no single
  # ArtCraft program. `nix run .#<app>` runs one.
  default = {
    type = "app";
    meta.description = "Lists the apps to run";
    program = "${pkgs.writeShellScript "artcraft-nix-apps" ''
      echo "artcraft-nix has one program per app. Run one of them:" >&2
      for a in ${lib.escapeShellArgs listed}; do
        echo "  nix run github:boltflake/artcraft-nix#$a" >&2
      done
      echo "" >&2
      echo "Each Craft App also exposes #<app>-cli (for example photocraft-cli)," >&2
      echo "and #init sets up a NixOS flake." >&2
      exit 1
    ''}";
  };
}
