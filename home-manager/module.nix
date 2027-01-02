# programs.artcraft for Home Manager (the flake's homeManagerModules.default).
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
    ours
    installed
    unavailableWarnings
    fontSet
    droppedUnfreeWarnings
    folderOf
    roleFontDirsOf
    ;

  folderPackages = fontSet.passthru.packages;
  folder = folderOf "artcraft-nix-font-folder-artcraft" folderPackages;
  roleFontDirs = roleFontDirsOf folderPackages;
in
{
  _file = ./module.nix;
  key = "artcraft-nix.homeManagerModules.artcraft";

  imports = [
    (lib.mkRemovedOptionModule [ "programs" "artcraft" "nixpkgs" ] ''
      Remove this option to use your system's nixpkgs.
      To use artcraft-nix's pinned builds instead, set programs.artcraft.packages to
      artcraft-nix.packages.''${pkgs.stdenv.hostPlatform.system}.
    '')
  ];

  options.programs.artcraft = common.commonOptions {
    fontsEnableDescription = ''
      With `enable`, install the fonts listed in the apps (`include`, less
      `exclude`) into `home.packages`, enable `fonts.fontconfig.enable` by
      default when fonts are installed, and link them under
      `~/.local/share/fonts` (`xdg.dataFile`) for the apps that don't read
      fontconfig (`folder`). `false` does none of these. See the README,
      "Fonts".
    '';
    folderOption = lib.mkOption {
      type = lib.types.enum [
        "artcraft"
        "none"
      ];
      default = "artcraft";
      description = ''
        Whether to link `~/.local/share/fonts/artcraft-nix` (via `xdg.dataFile`,
        plus flat `carlito`, `liberation` and `dejavu` role-font links when
        present) for WordCraft, GridCraft, DesignCraft, FilmCraft, TextureCraft
        and AniCraft, which don't read fontconfig: `"artcraft"` links the fonts
        this module installs, `"none"` creates no folder links.
      '';
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      home.packages = installed ++ [ ours.doctor ];
      warnings = unavailableWarnings;
    })
    (lib.mkIf (cfg.enable && cfg.fonts.enable) (
      lib.mkMerge [
        {
          home.packages = folderPackages;
          fonts.fontconfig.enable = lib.mkIf (folderPackages != [ ]) (lib.mkDefault true);
          warnings = droppedUnfreeWarnings;
        }
        (lib.mkIf (cfg.fonts.folder != "none") {
          xdg.dataFile = {
            "fonts/artcraft-nix".source = folder;
          }
          // lib.mapAttrs' (
            n: p: lib.nameValuePair "fonts/${n}" { source = "${p}/share/fonts/truetype"; }
          ) roleFontDirs;
        })
      ]
    ))
  ];
}
