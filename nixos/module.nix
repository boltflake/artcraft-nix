# programs.artcraft for NixOS (the flake's nixosModules.default).
#
#   packages: this flake's own packages, by system
#   stable:   the NixOS-stable set (legacyPackages.<system>.stable), by system
{
  packages,
  stable ? { },
}:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.artcraft;
  inherit (pkgs.stdenv.hostPlatform) system;
  names = import ../lib/packages.nix;
  hostsList = lib.importJSON ../shared/studio-hosts.json;
  # The names hostFileBlockAnalytics puts in /etc/hosts: the `blocked`
  # entries only.
  blocked = map (h: h.host) (builtins.filter (h: h.status == "blocked") hostsList.hosts);

  ours =
    (if cfg.nixpkgs == "stable" then stable else packages).${system}
      or (throw "programs.artcraft: artcraft-nix supports Linux only (x86_64 and aarch64), not ${system}");

  # What enable installs: every desktop app and Studio, or `apps`, less
  # `excludeApps`.
  chosen = builtins.filter (n: !builtins.elem n cfg.excludeApps) (
    if cfg.apps == null then names.desktop else cfg.apps
  );
  isUnavailable = n: !(ours ? ${n}) || (ours.${n}.meta.unavailable or false);
  unavailable = builtins.filter isUnavailable chosen;
  installed = map (n: ours.${n}) (builtins.filter (n: !isUnavailable n) chosen);
  appName = lib.types.enum names.all;

  # programs.artcraft.fonts: the selection (pkgs/fonts, from the user's own
  # nixpkgs whatever `nixpkgs` says: fonts load no libraries), and what the
  # font folder holds.
  catalogue = import ../lib/fonts.nix;
  fontName = lib.types.enum catalogue.names;
  fontSet = pkgs.callPackage ../pkgs/fonts { inherit (cfg.fonts) include exclude unfree; };
  # A link to each package's whole output, in a folder of its own, as
  # fontconfig reads fonts.packages (`<dir>` per package): a font anywhere in
  # a package is found, and two packages' same-named files both stay. An
  # entry can be a plain path (fonts.packages is a list of paths): it's
  # named by its place alone.
  folderOf =
    name: packages:
    pkgs.linkFarm name (
      lib.imap0 (i: p: {
        name = if lib.isDerivation p then "${toString i}-${p.name}" else toString i;
        path = p;
      }) packages
    );
  folderPackages =
    if cfg.fonts.folder == "all" then config.fonts.packages else fontSet.passthru.packages;
  folder = folderOf (
    if cfg.fonts.folder == "all" then
      "artcraft-nix-font-folder-all"
    else
      "artcraft-nix-font-folder-artcraft"
  ) folderPackages;
  # GridCraft's built-in role loader (ui, cell, cell-bold, serif, mono) checks
  # fixed folders directly under /usr/local/share/fonts/ without recursing
  # (storytold/gridcraft#1694). Expose flat symlinks for the role families
  # present in the folder's font set, using the same non-clobbering tmpfiles
  # `L` pattern as /usr/local/share/fonts/artcraft-nix.
  roleFontDirs =
    let
      findPkg =
        pname: lib.findFirst (p: lib.isDerivation p && lib.getName p == pname) null folderPackages;
    in
    lib.filterAttrs (_: p: p != null) {
      carlito = findPkg "carlito";
      liberation = findPkg "liberation-fonts";
      dejavu = findPkg "dejavu-fonts";
    };
in
{
  _file = ./module.nix;

  options.programs.artcraft = {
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

    nixpkgs = lib.mkOption {
      type = lib.types.enum [
        "unstable"
        "stable"
      ];
      default = "unstable";
      description = ''
        Whose libraries the apps load: `"unstable"` (this flake's
        nixos-unstable, the default) or `"stable"` (the NixOS release this
        flake tests). The same apps either way, normally at the same
        versions; NixOS stable can be a release behind when one fails only
        there. See the README, "NixOS stable".
      '';
    };

    fonts = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = ''
          With `enable`, install the fonts listed in the apps (`include`, less
          `exclude`) and make the system's fonts visible to the apps that
          look only in `/usr/share/fonts` and `/usr/local/share/fonts`
          (`folder`). `false` does neither. See the README, "Fonts".
        '';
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

      folder = lib.mkOption {
        type = lib.types.enum [
          "all"
          "artcraft"
          "none"
        ];
        default = "all";
        description = ''
          What `/usr/local/share/fonts/artcraft-nix` holds (plus flat
          `carlito`, `liberation` and `dejavu` links for GridCraft's fixed-path
          role loader when present), for WordCraft, GridCraft, DesignCraft,
          FilmCraft, TextureCraft and AniCraft, which don't read fontconfig
          and so don't see `fonts.packages` otherwise: `"all"` every font in
          `fonts.packages` (yours too), `"artcraft"` only the fonts this
          module installs, `"none"` no folder.
        '';
      };
    };

    hostFileBlockAnalytics = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        Block the analytics loaders ArtCraft Studio's window loads (Google
        Analytics' `www.googletagmanager.com` and Microsoft Clarity's
        `www.clarity.ms`) by pointing them at `0.0.0.0` and `::` in
        `networking.hosts`.

        This affects every program and every user on the machine, browsers
        included: a website that relies on Google Tag Manager may misbehave
        here. It applies whenever it's set, whatever `enable`, `apps` and
        `excludeApps` say. It doesn't apply to programs that resolve names
        themselves (an HTTP proxy, DNS over HTTPS), and an earlier copy of a
        loader in Studio's WebKit cache can still run until you delete
        `~/.local/share/ai.artcraft.app/WebKitCache`. See the README,
        "Studio's analytics".
      '';
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      environment.systemPackages = installed ++ [ ours.doctor ];
      # The apps draw with GL or Vulkan; the two headless companions don't,
      # so a server with only those gets no graphics stack.
      hardware.graphics.enable = lib.mkIf (lib.any (n: !lib.elem n names.companions) (
        builtins.filter (n: !isUnavailable n) chosen
      )) (lib.mkDefault true);
      warnings = map (
        n:
        "programs.artcraft: ${n} isn't installed: ${
          if ours ? ${n} then
            "upstream deleted its release files (${
              ours.${n}.passthru.unavailable.since or "recently"
            }); see the artcraft-nix status page"
          else
            "it isn't in the ${cfg.nixpkgs} set yet"
        }."
      ) unavailable;
    })
    (lib.mkIf (cfg.enable && cfg.fonts.enable) (
      lib.mkMerge [
        {
          fonts.packages = fontSet.passthru.packages;
          warnings = lib.optional (fontSet.passthru.droppedUnfree != [ ]) (
            "programs.artcraft.fonts: ${lib.concatStringsSep ", " fontSet.passthru.droppedUnfree} "
            + "aren't installed: they're unfree, and programs.artcraft.fonts.unfree is false."
          );
        }
        (lib.mkIf (cfg.fonts.folder != "none") {
          # The links never change; /etc moves with each generation. Nothing
          # already there is replaced (`L`, not `L+`, which would delete a
          # folder in its place), and an existing /usr/local/share/fonts
          # keeps its owner and mode (`-`); the doctor reports a conflict.
          environment.etc = {
            "artcraft-nix/fonts".source = folder;
          }
          // lib.mapAttrs' (
            n: p: lib.nameValuePair "artcraft-nix/role-fonts/${n}" { source = "${p}/share/fonts/truetype"; }
          ) roleFontDirs;
          systemd.tmpfiles.rules = [
            "d /usr/local/share/fonts - - - - -"
            "L /usr/local/share/fonts/artcraft-nix - - - - /etc/artcraft-nix/fonts"
          ]
          ++ map (n: "L /usr/local/share/fonts/${n} - - - - /etc/artcraft-nix/role-fonts/${n}") (
            builtins.attrNames roleFontDirs
          );
        })
      ]
    ))
    (lib.mkIf cfg.hostFileBlockAnalytics {
      networking.hosts = {
        "0.0.0.0" = blocked;
        "::" = blocked;
      };
      # The doctor's sign that this machine asked for the block (it then
      # reports a partial one as a problem, not a note).
      environment.etc."artcraft-nix/analytics-block".text = "${toString blocked}\n";
    })
  ];
}
