# programs.artcraft for NixOS (the flake's nixosModules.default).
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.artcraft;
  common = import ../lib/module-common.nix {
    inherit
      lib
      pkgs
      cfg
      ;
  };
  inherit (common)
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
    ;

  hostsList = lib.importJSON ../shared/studio-hosts.json;
  # The names hostFileBlockAnalytics puts in /etc/hosts: the `blocked`
  # entries only.
  blocked = map (h: h.host) (builtins.filter (h: h.status == "blocked") hostsList.hosts);

  folderPackages =
    if cfg.fonts.folder == "all" then config.fonts.packages else fontSet.passthru.packages;
  folder = folderOf (
    if cfg.fonts.folder == "all" then
      "artcraft-nix-font-folder-all"
    else
      "artcraft-nix-font-folder-artcraft"
  ) folderPackages;
  roleFontDirs = roleFontDirsOf folderPackages;
in
{
  _file = ./module.nix;

  imports = [
    (lib.mkRemovedOptionModule [ "programs" "artcraft" "nixpkgs" ] ''
      Remove this option to use your system's nixpkgs.
      To use artcraft-nix's pinned builds instead, set programs.artcraft.packages to
      artcraft-nix.packages.''${pkgs.stdenv.hostPlatform.system}.
    '')
  ];

  options.programs.artcraft =
    common.commonOptions {
      fontsEnableDescription = ''
        With `enable`, install the fonts listed in the apps (`include`, less
        `exclude`) and make the system's fonts visible to the apps that
        look only in `/usr/share/fonts` and `/usr/local/share/fonts`
        (`folder`). `false` does neither. See the README, "Fonts".
      '';
      folderOption = lib.mkOption {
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
    }
    // {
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
      warnings = unavailableWarnings;
    })
    (lib.mkIf (cfg.enable && cfg.fonts.enable) (
      lib.mkMerge [
        {
          fonts.packages = fontSet.passthru.packages;
          warnings = droppedUnfreeWarnings;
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
