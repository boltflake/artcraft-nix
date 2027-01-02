# hm-module-eval: the Home Manager module, evaluated purely with
# lib.evalModules and minimal Home Manager option stubs (so the flake needs
# no home-manager input): defaults, apps, excludeApps, companions,
# nixpkgs = "stable", unavailable packages, typos, Darwin behavior,
# fonts.fontconfig.enable, xdg.dataFile font folder and role-font links.
{
  lib,
  runCommand,
  stdenv,
  pkgs,
  self,
  onStable ? false,
  set ? (
    if onStable then
      self.legacyPackages.${stdenv.hostPlatform.system}.stable
    else
      self.packages.${stdenv.hostPlatform.system}
  ),
}:
let
  inherit (stdenv.hostPlatform) system;
  names = import ./packages.nix;

  hmStub = {
    options = {
      home.packages = lib.mkOption {
        type = lib.types.listOf lib.types.package;
        default = [ ];
      };
      fonts.fontconfig.enable = lib.mkEnableOption "fontconfig configuration";
      xdg.dataFile = lib.mkOption {
        type = lib.types.attrsOf (
          lib.types.submodule {
            options = {
              enable = lib.mkOption {
                type = lib.types.bool;
                default = true;
              };
              source = lib.mkOption {
                type = lib.types.path;
              };
              recursive = lib.mkOption {
                type = lib.types.bool;
                default = false;
              };
              text = lib.mkOption {
                type = lib.types.nullOr lib.types.lines;
                default = null;
              };
              target = lib.mkOption {
                type = lib.types.nullOr lib.types.str;
                default = null;
              };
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

  evalWithPkgs =
    pkgs': module: cfg:
    (lib.evalModules {
      modules = [
        hmStub
        { _module.args.pkgs = pkgs'; }
        module
        cfg
      ];
    }).config;

  outputsFor =
    ours':
    (import ../flake.nix).outputs {
      nixpkgs = { inherit lib; };
      self = {
        packages.${system} = if onStable then self.packages.${system} else ours';
        legacyPackages.${system}.stable = if onStable then ours' else { };
      };
    };

  moduleFor = ours': (outputsFor ours').homeManagerModules.default;
  eval = evalWithPkgs pkgs (moduleFor set);

  pkgsUnfree = import pkgs.path {
    inherit system;
    overlays = [ ];
    config.allowUnfree = true;
  };
  evalUnfree = evalWithPkgs pkgsUnfree (moduleFor set);

  darwinPkgs = pkgs // {
    stdenv = pkgs.stdenv // {
      hostPlatform = pkgs.stdenv.hostPlatform // {
        system = "x86_64-darwin";
      };
    };
  };
  # Evaluate against the real flake module so Darwin's `packages.<darwin> = { default = ...; }`
  # stub is exercised, not omitted by a synthetic `self`.
  evalDarwin = evalWithPkgs darwinPkgs self.homeManagerModules.default;

  setName = if onStable then "stable" else "unstable";
  stableOpt = lib.optionalAttrs onStable { programs.artcraft.nixpkgs = "stable"; };
  ours = set;
  availableIn = pkgSet: n: pkgSet ? ${n} && !(pkgSet.${n}.meta.unavailable or false);
  available = availableIn ours;
  desktop = builtins.filter available names.desktop;
  someApp = lib.findFirst available "gridcraft" names.appNames;
  sorted = lib.sort (a: b: a < b);

  installedApps =
    config:
    sorted (
      map lib.getName (
        builtins.filter (
          p: builtins.elem (lib.getName p) (names.all ++ [ "artcraft-nix" ])
        ) config.home.packages
      )
    );
  installedFonts =
    config:
    sorted (
      map lib.getName (
        builtins.filter (
          p:
          !builtins.elem (lib.getName p) (
            names.all
            ++ [
              "artcraft-nix"
              "craft-anything-ghidra"
            ]
          )
        ) config.home.packages
      )
    );
  expectInstalled = ns: sorted (ns ++ [ "artcraft-nix" ]);

  fontWarnings =
    config: builtins.filter (w: lib.hasPrefix "programs.artcraft.fonts:" w) config.warnings;
  ghidraWarnings =
    config:
    builtins.filter (w: lib.hasPrefix "programs.artcraft.craftAnything.ghidra:" w) config.warnings;
  hasGhidraDrv =
    pkgSet: config:
    builtins.elem pkgSet.craft-anything-ghidra.drvPath (map (p: p.drvPath) config.home.packages);
  markedWithCraftAnything = import ../pkgs {
    inherit pkgs;
    pinsDir = if onStable then ../versions/stable else ../versions;
    nixpkgs = if onStable then "stable" else "unstable";
    pinsOverlay = {
      craft-anything = marker [ "craft-anything" ];
    };
  };
  unfreeFonts = [
    "corefonts"
    "microsoft-aptos-fonts"
    "vista-fonts"
  ];
  fails = v: !(builtins.tryEval (builtins.deepSeq v v)).success;

  marker = p: {
    unavailable = {
      since = "2026-11-22T00:00:00Z";
      issue = null;
      packages = p;
    };
  };
  marked = import ../pkgs {
    inherit pkgs;
    pinsDir = if onStable then ../versions/stable else ../versions;
    nixpkgs = if onStable then "stable" else "unstable";
    pinsOverlay = {
      gridcraft = marker [ "gridcraft" ];
      artcraft = marker [ "artcraft-studio" ];
      figcraft = marker [ "figcraft-server" ];
    };
  };
  goneCfg = evalWithPkgs pkgs (moduleFor marked) (
    lib.recursiveUpdate stableOpt {
      programs.artcraft.enable = true;
      programs.artcraft.apps = [
        "photocraft"
        "gridcraft"
        "artcraft-studio"
        "figcraft"
        "figcraft-server"
      ];
    }
  );

  on = cfg: eval (lib.recursiveUpdate stableOpt cfg);
  onUnfree = cfg: evalUnfree (lib.recursiveUpdate stableOpt cfg);
  doctorOnly =
    apps: excludeApps:
    let
      c = evalWithPkgs pkgs (moduleFor marked) (
        lib.recursiveUpdate stableOpt {
          programs.artcraft = {
            enable = true;
            inherit apps excludeApps;
          };
        }
      );
    in
    installedApps c == expectInstalled [ ];

  cases = {
    "flake exports both default and artcraft Home Manager modules" =
      let
        hm = (outputsFor set).homeManagerModules;
        cDefault = evalWithPkgs pkgs hm.default (
          lib.recursiveUpdate stableOpt { programs.artcraft.enable = true; }
        );
        cArtcraft = evalWithPkgs pkgs hm.artcraft (
          lib.recursiveUpdate stableOpt { programs.artcraft.enable = true; }
        );
      in
      builtins.isFunction hm.default
      && builtins.isFunction hm.artcraft
      && installedApps cArtcraft == installedApps cDefault
      && installedFonts cArtcraft == installedFonts cDefault
      && builtins.attrNames cArtcraft.xdg.dataFile == builtins.attrNames cDefault.xdg.dataFile;

    "defaults: every desktop app, Studio and the doctor (${setName})" =
      installedApps (on {
        programs.artcraft.enable = true;
      }) == expectInstalled desktop;

    "apps: only those, companions included" =
      installedApps (on {
        programs.artcraft.enable = true;
        programs.artcraft.apps = [
          someApp
          "pdfcraft-cli"
          "figcraft-server"
        ];
      }) == expectInstalled (
        builtins.filter available [
          "figcraft-server"
          "pdfcraft-cli"
          someApp
        ]
      );

    "excludeApps: leaves Studio out" =
      installedApps (on {
        programs.artcraft.enable = true;
        programs.artcraft.excludeApps = [ "artcraft-studio" ];
      }) == expectInstalled (lib.remove "artcraft-studio" desktop);

    "empty apps: only the doctor" = doctorOnly [ ] [ ];
    "excludeApps applies to an explicit selection" = doctorOnly [ someApp ] [ someApp ];
    "unavailable app alone: only the doctor" = doctorOnly [ "gridcraft" ] [ ];

    "disabled: installs nothing, no fontconfig, no data files, no warnings" =
      let
        c = on {
          programs.artcraft.apps = [ "photocraft" ];
          programs.artcraft.fonts.include = [ "aptos" ];
        };
      in
      c.home.packages == [ ] && !c.fonts.fontconfig.enable && c.xdg.dataFile == { } && c.warnings == [ ];

    "disabled on Darwin: evaluates cleanly without throwing" =
      let
        c = evalDarwin { programs.artcraft.enable = false; };
      in
      c.home.packages == [ ] && !c.fonts.fontconfig.enable && c.xdg.dataFile == { } && c.warnings == [ ];

    "enabled on Darwin: fails evaluation cleanly on both home.packages and warnings" =
      let
        c = evalDarwin { programs.artcraft.enable = true; };
      in
      fails c.home.packages && fails c.warnings;

    "a typo in apps fails evaluation" =
      fails
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ "photocraf" ];
        }).home.packages;

    "hostFileBlockAnalytics is not an option in the Home Manager module" =
      fails
        (on {
          programs.artcraft.hostFileBlockAnalytics = true;
        }).home.packages;

    "the packages come from the ${setName} set" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ someApp ];
        };
        p = lib.findFirst (x: lib.getName x == someApp) null c.home.packages;
      in
      p != null && p.drvPath == ours.${someApp}.drvPath;

    "unavailable (real markers): left out with a warning, also when apps names them; the rest install" =
      installedApps goneCfg == expectInstalled (
        builtins.filter (availableIn marked) [
          "figcraft"
          "photocraft"
        ]
      )
      && lib.all (n: builtins.any (w: lib.hasInfix "${n} isn't installed" w) goneCfg.warnings) [
        "gridcraft"
        "artcraft-studio"
        "figcraft-server"
      ];

    # fonts
    "fonts: by default the free groups, fontconfig on, no unfree font and no warning" =
      let
        c = on { programs.artcraft.enable = true; };
      in
      lib.all (n: builtins.elem n (installedFonts c)) [
        "carlito"
        "caladea"
        "liberation-fonts"
        "lato"
        "playfair-display"
        "artcraft-nix-fonts"
      ]
      && !lib.any (n: builtins.elem n (installedFonts c)) unfreeFonts
      && c.fonts.fontconfig.enable
      && fontWarnings c == [ ];

    "fonts: user can override fonts.fontconfig.enable = false" =
      !(on {
        programs.artcraft.enable = true;
        fonts.fontconfig.enable = false;
      }).fonts.fontconfig.enable;

    "fonts: with allowUnfree, the Office fonts too" =
      let
        c = onUnfree { programs.artcraft.enable = true; };
      in
      lib.all (n: builtins.elem n (installedFonts c)) (unfreeFonts ++ [ "carlito" ])
      && fontWarnings c == [ ];

    "fonts: include takes groups and entries, exclude removes them" =
      installedFonts (on {
        programs.artcraft = {
          enable = true;
          fonts.include = [
            "metric"
            "inter"
          ];
          fonts.exclude = [ "liberation" ];
        };
      }) == sorted [
        "artcraft-nix-fonts"
        "caladea"
        "carlito"
        "liberation-sans-narrow"
      ];

    "fonts: include = [ ] installs no fonts, leaves fontconfig off, keeps the folder link" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ ];
        };
      in
      installedFonts c == [ ]
      && !c.fonts.fontconfig.enable
      && builtins.attrNames c.xdg.dataFile == [ "fonts/artcraft-nix" ];

    "fonts: an unfree font in include, unfree = false: left out, with a warning" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [
            "aptos"
            "carlito"
          ];
        };
      in
      installedFonts c == [ "carlito" ]
      && lib.any (w: lib.hasInfix "aptos aren't installed" w) (fontWarnings c);

    "fonts: unfree = true without allowUnfree fails evaluation (nixpkgs' own error)" = fails (
      map (p: p.drvPath)
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.unfree = true;
        }).home.packages
    );

    "fonts: a typo in include fails evaluation" =
      fails
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ "carlit" ];
        }).home.packages;

    "fonts.enable = false: no fonts, no fontconfig, no dataFile links and no font warnings" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.enable = false;
          programs.artcraft.fonts.include = [ "aptos" ];
        };
      in
      installedFonts c == [ ]
      && !c.fonts.fontconfig.enable
      && c.xdg.dataFile == { }
      && fontWarnings c == [ ];

    "fonts.folder: artcraft (default) links artcraft-nix and role font dirs via xdg.dataFile" =
      let
        c = on { programs.artcraft.enable = true; };
        withDejavu = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [
            "metric"
            "dejavu"
          ];
        };
        excluded = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.exclude = [ "carlito" ];
        };
      in
      sorted (builtins.attrNames c.xdg.dataFile) == [
        "fonts/artcraft-nix"
        "fonts/carlito"
        "fonts/liberation"
      ]
      && lib.hasSuffix "-artcraft-nix-font-folder-artcraft" (
        toString c.xdg.dataFile."fonts/artcraft-nix".source
      )
      && c.xdg.dataFile."fonts/carlito".source == "${pkgs.carlito}/share/fonts/truetype"
      && c.xdg.dataFile."fonts/liberation".source == "${pkgs.liberation_ttf}/share/fonts/truetype"
      &&
        sorted (builtins.attrNames withDejavu.xdg.dataFile) == [
          "fonts/artcraft-nix"
          "fonts/carlito"
          "fonts/dejavu"
          "fonts/liberation"
        ]
      && withDejavu.xdg.dataFile."fonts/dejavu".source == "${pkgs.dejavu_fonts}/share/fonts/truetype"
      &&
        sorted (builtins.attrNames excluded.xdg.dataFile) == [
          "fonts/artcraft-nix"
          "fonts/liberation"
        ];

    "fonts.folder: none creates no xdg.dataFile links while keeping fonts in home.packages" =
      let
        defaultCfg = on { programs.artcraft.enable = true; };
        none = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "none";
        };
      in
      none.xdg.dataFile == { }
      && none.fonts.fontconfig.enable
      && installedFonts none == installedFonts defaultCfg;

    "fonts.folder: all is rejected in Home Manager" =
      fails
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "all";
        }).xdg.dataFile;

    # craftAnything.ghidra
    "craftAnything.ghidra: off by default, leaves craft-anything-ghidra out with no warning" =
      let
        c = on { programs.artcraft.enable = true; };
      in
      !hasGhidraDrv ours c && ghidraWarnings c == [ ];

    "craftAnything.ghidra: enabled with default apps installs craft-anything-ghidra from the ${setName} set" =
      let
        c = on {
          programs.artcraft = {
            enable = true;
            craftAnything.ghidra.enable = true;
          };
        };
      in
      if available "craft-anything" then
        hasGhidraDrv ours c && ghidraWarnings c == [ ]
      else
        !hasGhidraDrv ours c && ghidraWarnings c != [ ];

    "craftAnything.ghidra: enabled with explicit craft-anything installs craft-anything-ghidra" =
      let
        c = on {
          programs.artcraft = {
            enable = true;
            apps = [ "craft-anything" ];
            craftAnything.ghidra.enable = true;
          };
        };
      in
      if available "craft-anything" then
        hasGhidraDrv ours c && ghidraWarnings c == [ ]
      else
        !hasGhidraDrv ours c && ghidraWarnings c != [ ];

    "craftAnything.ghidra: enabled without craft-anything selected skips helper and warns" =
      let
        excluded = on {
          programs.artcraft = {
            enable = true;
            excludeApps = [ "craft-anything" ];
            craftAnything.ghidra.enable = true;
          };
        };
        otherOnly = on {
          programs.artcraft = {
            enable = true;
            apps = [ "photocraft" ];
            craftAnything.ghidra.enable = true;
          };
        };
      in
      !hasGhidraDrv ours excluded
      && !hasGhidraDrv ours otherOnly
      && builtins.any (lib.hasInfix "isn't in the selected apps") (ghidraWarnings excluded)
      && builtins.any (lib.hasInfix "isn't in the selected apps") (ghidraWarnings otherOnly);

    "craftAnything.ghidra: disabled module installs nothing and emits no warning" =
      let
        c = on {
          programs.artcraft.craftAnything.ghidra.enable = true;
        };
      in
      !hasGhidraDrv ours c && ghidraWarnings c == [ ];

    "craftAnything.ghidra: unavailable craft-anything skips helper and warns" =
      let
        c = evalWithPkgs pkgs (moduleFor markedWithCraftAnything) (
          lib.recursiveUpdate stableOpt {
            programs.artcraft = {
              enable = true;
              apps = [ "craft-anything" ];
              craftAnything.ghidra.enable = true;
            };
          }
        );
      in
      !hasGhidraDrv markedWithCraftAnything c
      && builtins.any (lib.hasInfix "isn't available") (ghidraWarnings c);
  };
  failed = builtins.attrNames (lib.filterAttrs (_: ok: !ok) cases);
in
runCommand "hm-module-eval" { } (
  lib.concatMapStrings (n: "echo ${lib.escapeShellArg "ok: ${n}"}\n") (builtins.attrNames cases)
  + (
    if failed == [ ] then
      "touch $out\n"
    else
      lib.concatMapStrings (n: "echo ${lib.escapeShellArg "FAILED: ${n}"}\n") failed + "exit 1\n"
  )
)
