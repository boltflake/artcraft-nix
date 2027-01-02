# programs.artcraft for Home Manager (the flake's homeManagerModules.default).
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
  common = import ../lib/module-common.nix {
    inherit
      lib
      pkgs
      packages
      stable
      cfg
      ;
  };
  inherit (common)
    ours
    installed
    unavailableWarnings
    ghidraWarnings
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
      warnings = unavailableWarnings ++ ghidraWarnings;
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
