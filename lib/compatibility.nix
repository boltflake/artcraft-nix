# Offline compatibility check against an arbitrary nixpkgs tree: evaluates
# packages, the overlay, the font catalogue, and the NixOS and Home Manager
# modules with caller-built defaults on both supported Linux systems.
{ nixpkgsPath }:
let
  lib = import (nixpkgsPath + "/lib");
  systems = [
    "x86_64-linux"
    "aarch64-linux"
  ];
  nixpkgs = {
    outPath = nixpkgsPath;
    inherit lib;
  };
  flakeOutputs = (import ../flake.nix).outputs {
    self = flakeOutputs // {
      outPath = ../.;
    };
    inherit nixpkgs;
  };
  names = import ./packages.nix;

  hmStub = {
    options = {
      assertions = lib.mkOption {
        type = lib.types.listOf lib.types.unspecified;
        default = [ ];
      };
      home.packages = lib.mkOption {
        type = lib.types.listOf lib.types.package;
        default = [ ];
      };
      fonts.fontconfig.enable = lib.mkEnableOption "fontconfig configuration";
      xdg.dataFile = lib.mkOption {
        type = lib.types.attrsOf (
          lib.types.submodule {
            options.source = lib.mkOption {
              type = lib.types.path;
            };
          }
        );
        default = { };
      };
      warnings = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
      };
    };
  };

  evalSystem =
    system:
    let
      pkgs = import nixpkgsPath {
        inherit system;
        overlays = [ ];
        config = { };
      };
      packages = import ../pkgs { inherit pkgs; };
      namedPackages = removeAttrs packages [ "default" ];
      packageNames = builtins.attrNames namedPackages;
      overlay = pkgs.extend flakeOutputs.overlays.default;

      overlayOk = lib.all (
        n:
        overlay.artcraft-nix ? ${n}
        && lib.hasSuffix ".drv" namedPackages.${n}.drvPath
        && overlay.artcraft-nix.${n}.drvPath == namedPackages.${n}.drvPath
      ) packageNames;

      fontCatalogue = (pkgs.callPackage ./font-catalogue.nix { }).drvPath;
      studio = packages.artcraft-studio.drvPath;
      server = packages.figcraft-server.drvPath;

      available = n: packages ? ${n} && !(packages.${n}.meta.unavailable or false);
      someDesktop = lib.findFirst available null names.desktop;

      nixosConfig =
        (import (nixpkgsPath + "/nixos/lib/eval-config.nix") {
          system = null;
          modules = [
            flakeOutputs.nixosModules.default
            {
              nixpkgs.pkgs = pkgs;
              boot.loader.grub.enable = false;
              fileSystems."/" = {
                device = "none";
                fsType = "tmpfs";
              };
              system.stateVersion = pkgs.lib.trivial.release;
              programs.artcraft.enable = true;
              services.figcraft-server.enable = true;
            }
          ];
        }).config;
      nixosFailed = builtins.filter (a: !a.assertion) nixosConfig.assertions;
      nixosSystemDrvs = map (p: p.drvPath) nixosConfig.environment.systemPackages;
      nixosOk =
        nixosFailed == [ ]
        && builtins.elem packages.doctor.drvPath nixosSystemDrvs
        && (someDesktop == null || builtins.elem packages.${someDesktop}.drvPath nixosSystemDrvs)
        && (
          !available "figcraft-server"
          || (
            nixosConfig.services.figcraft-server.package.drvPath == server
            && builtins.elem server nixosSystemDrvs
          )
        );

      hmConfig =
        (lib.evalModules {
          modules = [
            hmStub
            { _module.args.pkgs = pkgs; }
            flakeOutputs.homeManagerModules.default
            { programs.artcraft.enable = true; }
          ];
        }).config;
      hmFailed = builtins.filter (a: !a.assertion) hmConfig.assertions;
      hmDrvs = map (p: p.drvPath) hmConfig.home.packages;
      hmOk =
        hmFailed == [ ]
        && builtins.elem packages.doctor.drvPath hmDrvs
        && (someDesktop == null || builtins.elem packages.${someDesktop}.drvPath hmDrvs)
        && hmConfig.xdg.dataFile ? "fonts/artcraft-nix";
    in
    assert overlayOk;
    assert lib.hasSuffix ".drv" packages.default.drvPath;
    assert lib.hasSuffix ".drv" fontCatalogue;
    assert lib.hasSuffix ".drv" studio;
    assert lib.hasSuffix ".drv" server;
    assert nixosOk;
    assert hmOk;
    {
      packageCount = builtins.length packageNames;
      nixpkgsVersion = pkgs.lib.version;
      overlay = true;
      fontCatalogue = builtins.unsafeDiscardStringContext fontCatalogue;
      studio = builtins.unsafeDiscardStringContext studio;
      server = builtins.unsafeDiscardStringContext server;
      nixosModule = true;
      homeManagerModule = true;
    };
in
{
  results = lib.genAttrs systems evalSystem;
}
