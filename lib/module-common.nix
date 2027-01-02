# Shared helpers for the NixOS and Home Manager `programs.artcraft` modules.
{
  lib,
  pkgs,
  cfg,
}:
let
  inherit (pkgs.stdenv.hostPlatform) system;
  names = import ./packages.nix;
  catalogue = import ./fonts.nix;

  supportedPlatform = builtins.elem system [
    "x86_64-linux"
    "aarch64-linux"
  ];

  ours =
    if !supportedPlatform then
      throw "programs.artcraft: artcraft-nix supports Linux only (x86_64 and aarch64), not ${system}"
    else if cfg.packages ? doctor then
      cfg.packages
    else
      throw ''
        programs.artcraft.packages replaces the entire package set and must include `doctor`.
        Pass `artcraft-nix.packages.''${pkgs.stdenv.hostPlatform.system}` for pinned builds, or `pkgs.artcraft-nix` for the overlay set built against your `pkgs`.
      '';

  # What enable installs: every desktop app and Studio, or `apps`, less
  # `excludeApps`.
  chosen = builtins.filter (n: !builtins.elem n cfg.excludeApps) (
    if cfg.apps == null then names.desktop else cfg.apps
  );
  isUnavailable = n: !(ours ? ${n}) || (ours.${n}.meta.unavailable or false);
  unavailable = builtins.filter isUnavailable chosen;
  installed = map (n: ours.${n}) (builtins.filter (n: !isUnavailable n) chosen);

  unavailableWarnings = map (
    n:
    "programs.artcraft: ${n} isn't installed: ${
      if ours ? ${n} then
        "upstream deleted its release files (${
          ours.${n}.passthru.unavailable.since or "recently"
        }); see the artcraft-nix status page"
      else
        "the configured programs.artcraft.packages set doesn't include it"
    }."
  ) unavailable;

  # programs.artcraft.fonts: the selection (pkgs/fonts, always from the user's
  # own nixpkgs: fonts load no libraries).
  fontSet = pkgs.callPackage ../pkgs/fonts { inherit (cfg.fonts) include exclude unfree; };

  droppedUnfreeWarnings = lib.optional (fontSet.passthru.droppedUnfree != [ ]) (
    "programs.artcraft.fonts: ${lib.concatStringsSep ", " fontSet.passthru.droppedUnfree} "
    + "aren't installed: they're unfree, and programs.artcraft.fonts.unfree is false."
  );

  # A link to each package's whole output, in a folder of its own, as
  # fontconfig reads fonts.packages (`<dir>` per package): a font anywhere in
  # a package is found, and two packages' same-named files both stay. An
  # entry can be a plain path (fonts.packages is a list of paths): it's
  # named by its place alone.
  folderOf =
    name: fontPackages:
    pkgs.linkFarm name (
      lib.imap0 (i: p: {
        name = if lib.isDerivation p then "${toString i}-${p.name}" else toString i;
        path = p;
      }) fontPackages
    );

  # GridCraft's built-in role loader (ui, cell, cell-bold, serif, mono) checks
  # fixed folders without recursing (storytold/gridcraft#1694). Find the role
  # families present in a font package list.
  roleFontDirsOf =
    fontPackages:
    let
      findPkg = pname: lib.findFirst (p: lib.isDerivation p && lib.getName p == pname) null fontPackages;
    in
    lib.filterAttrs (_: p: p != null) {
      carlito = findPkg "carlito";
      liberation = findPkg "liberation-fonts";
      dejavu = findPkg "dejavu-fonts";
    };

  appName = lib.types.enum names.all;
  fontName = lib.types.enum catalogue.names;

  commonOptions =
    {
      fontsEnableDescription,
      folderOption,
    }:
    {
      enable = lib.mkEnableOption "the ArtCraft apps (every desktop app and ArtCraft Studio, unless `apps` says otherwise)";

      apps = lib.mkOption {
        type = lib.types.nullOr (lib.types.listOf appName);
        default = null;
        example = [
          "photocraft"
          "pdfcraft"
          "pdfcraft-cli"
        ];
        description = ''
          The packages to install, by name: any of the desktop apps,
          `artcraft-studio`, and the companions `pdfcraft-cli` and
          `figcraft-server`. `null` installs every desktop app and Studio. A
          name that isn't one of this flake's packages fails evaluation.
        '';
      };

      excludeApps = lib.mkOption {
        type = lib.types.listOf appName;
        default = [ ];
        example = [ "artcraft-studio" ];
        description = "Packages to leave out of what `apps` (or its default) installs.";
      };

      packages = lib.mkOption {
        type = lib.types.lazyAttrsOf lib.types.package;
        default = import ../pkgs { inherit pkgs; };
        defaultText = lib.literalExpression "import ../pkgs { inherit pkgs; }";
        description = ''
          ArtCraft packages built with your nixpkgs by default.
          Supply a complete alternative set, including doctor, to
          use a different build of the apps and their dependencies.
        '';
      };

      fonts = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = fontsEnableDescription;
        };

        include = lib.mkOption {
          type = lib.types.nullOr (lib.types.listOf fontName);
          default = null;
          example = [
            "office"
            "metric"
          ];
          description = ''
            The fonts to install, by catalogue entry (`aptos`, `carlito`, …)
            or group (`office`, `metric`, `lookalikes`, `defaults`, `extras`).
            `null` installs the groups `office`, `metric`, `lookalikes` and
            `defaults`. A name that isn't one fails evaluation.
          '';
        };

        exclude = lib.mkOption {
          type = lib.types.listOf fontName;
          default = [ ];
          example = [ "lookalikes" ];
          description = "Entries or groups to leave out of what `include` (or its default) installs.";
        };

        unfree = lib.mkOption {
          type = lib.types.bool;
          default = pkgs.config.allowUnfree or false;
          defaultText = lib.literalExpression "pkgs.config.allowUnfree or false";
          description = ''
            Install the unfree fonts (`aptos`, `corefonts`, `vista-fonts`).
            It follows nixpkgs' `allowUnfree`; with `allowUnfreePredicate`,
            set it to `true` and allow `microsoft-aptos-fonts`, `corefonts`
            and `vista-fonts`. `false` leaves them out, with a warning only
            when `include` names one.
          '';
        };

        folder = folderOption;
      };
    };
in
{
  inherit
    names
    ours
    chosen
    isUnavailable
    installed
    unavailableWarnings
    fontSet
    droppedUnfreeWarnings
    folderOf
    roleFontDirsOf
    commonOptions
    ;
}
