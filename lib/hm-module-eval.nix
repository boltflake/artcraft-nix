# hm-module-eval: the Home Manager module, evaluated purely with
# lib.evalModules and minimal Home Manager option stubs (so the flake needs
# no home-manager input): caller-built defaults, pinned package overrides,
# apps, excludeApps, companions, unavailable packages, partial overrides,
# removed options, dual imports, typos, Darwin behavior,
# fonts.fontconfig.enable, xdg.dataFile font folder and role-font links.
{
  lib,
  runCommand,
  stdenv,
  pkgs,
  self,
}:
let
  inherit (stdenv.hostPlatform) system;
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

  evalModulesWithPkgs =
    pkgs': modules: cfg:
    (lib.evalModules {
      modules = [
        hmStub
        { _module.args.pkgs = pkgs'; }
      ]
      ++ modules
      ++ [ cfg ];
    }).config;

  evalWithPkgs = pkgs': module: evalModulesWithPkgs pkgs' [ module ];
  eval = evalWithPkgs pkgs self.homeManagerModules.default;

  pkgsUnfree = import pkgs.path {
    inherit system;
    overlays = [ ];
    config.allowUnfree = true;
  };
  evalUnfree = evalWithPkgs pkgsUnfree self.homeManagerModules.default;

  probeOverlay = _final: prev: {
    makeWrapper = prev.makeWrapper.overrideAttrs (_: {
      artcraftProbe = "1";
    });
    carlito = prev.carlito.overrideAttrs (_: {
      artcraftFontProbe = "1";
    });
  };
  probePkgs = pkgs.extend probeOverlay;
  probeOurs = import ../pkgs { pkgs = probePkgs; };

  darwinPkgs = pkgs // {
    stdenv = pkgs.stdenv // {
      hostPlatform = pkgs.stdenv.hostPlatform // {
        system = "x86_64-darwin";
      };
    };
  };
  evalDarwin = evalWithPkgs darwinPkgs self.homeManagerModules.default;

  ours = import ../pkgs { inherit pkgs; };
  pinned = self.packages.${system};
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
          p: !builtins.elem (lib.getName p) (names.all ++ [ "artcraft-nix" ])
        ) config.home.packages
      )
    );
  expectInstalled = ns: sorted (ns ++ [ "artcraft-nix" ]);

  fontWarnings =
    config: builtins.filter (w: lib.hasPrefix "programs.artcraft.fonts:" w) config.warnings;
  failedAssertions = config: map (a: a.message) (builtins.filter (a: !a.assertion) config.assertions);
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
    pinsOverlay = {
      gridcraft = marker [ "gridcraft" ];
      artcraft = marker [ "artcraft-studio" ];
      figcraft = marker [ "figcraft-server" ];
    };
  };
  goneCfg = eval {
    programs.artcraft = {
      enable = true;
      packages = marked;
      apps = [
        "photocraft"
        "gridcraft"
        "artcraft-studio"
        "figcraft"
        "figcraft-server"
      ];
    };
  };

  doctorOnly =
    apps: excludeApps:
    let
      c = eval {
        programs.artcraft = {
          enable = true;
          packages = marked;
          inherit apps excludeApps;
        };
      };
    in
    installedApps c == expectInstalled [ ] && failedAssertions c == [ ];

  cases = {
    "flake exports both default and artcraft Home Manager modules as functions, and dual import deduplicates" =
      let
        hm = self.homeManagerModules;
        cDefault = evalWithPkgs pkgs hm.default { programs.artcraft.enable = true; };
        cArtcraft = evalWithPkgs pkgs hm.artcraft { programs.artcraft.enable = true; };
        cBoth = evalModulesWithPkgs pkgs [ hm.default hm.artcraft ] { programs.artcraft.enable = true; };
      in
      builtins.isFunction hm.default
      && builtins.isFunction hm.artcraft
      && failedAssertions cDefault == [ ]
      && failedAssertions cArtcraft == [ ]
      && failedAssertions cBoth == [ ]
      && installedApps cArtcraft == installedApps cDefault
      && installedFonts cArtcraft == installedFonts cDefault
      && builtins.attrNames cArtcraft.xdg.dataFile == builtins.attrNames cDefault.xdg.dataFile
      && installedApps cBoth == installedApps cDefault
      && installedFonts cBoth == installedFonts cDefault;

    "defaults: every desktop app, Studio and the doctor" =
      let
        c = eval { programs.artcraft.enable = true; };
      in
      failedAssertions c == [ ] && installedApps c == expectInstalled desktop;

    "apps: only those, companions included" =
      installedApps (eval {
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
      installedApps (eval {
        programs.artcraft.enable = true;
        programs.artcraft.excludeApps = [ "artcraft-studio" ];
      }) == expectInstalled (lib.remove "artcraft-studio" desktop);

    "empty apps: only the doctor" = doctorOnly [ ] [ ];
    "excludeApps applies to an explicit selection" = doctorOnly [ someApp ] [ someApp ];
    "unavailable app alone: only the doctor" = doctorOnly [ "gridcraft" ] [ ];

    "disabled: installs nothing, no fontconfig, no data files, no warnings, no failed assertions" =
      let
        c = eval {
          programs.artcraft.apps = [ "photocraft" ];
          programs.artcraft.fonts.include = [ "aptos" ];
        };
      in
      c.home.packages == [ ]
      && !c.fonts.fontconfig.enable
      && c.xdg.dataFile == { }
      && c.warnings == [ ]
      && failedAssertions c == [ ];

    "disabled on Darwin: evaluates cleanly without throwing" =
      let
        c = evalDarwin { programs.artcraft.enable = false; };
      in
      c.home.packages == [ ]
      && !c.fonts.fontconfig.enable
      && c.xdg.dataFile == { }
      && c.warnings == [ ]
      && failedAssertions c == [ ];

    "enabled on Darwin: fails evaluation cleanly on both home.packages and warnings even with custom packages" =
      let
        cDefault = evalDarwin { programs.artcraft.enable = true; };
        cOverride = evalDarwin {
          programs.artcraft = {
            enable = true;
            packages = {
              inherit (ours) doctor;
            };
          };
        };
      in
      fails (map (p: p.drvPath) cDefault.home.packages)
      && fails cDefault.warnings
      && fails (map (p: p.drvPath) cOverride.home.packages)
      && fails cOverride.warnings;

    "a typo in apps fails evaluation" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ "photocraf" ];
        }).home.packages
    );

    "hostFileBlockAnalytics is not an option in the Home Manager module" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.hostFileBlockAnalytics = true;
        }).home.packages
    );

    "caller-built defaults follow caller pkgs overlay; pinned override restores self.packages while fonts stay caller-built" =
      let
        defaultCfg = evalWithPkgs probePkgs self.homeManagerModules.default {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
          };
        };
        pinnedCfg = evalWithPkgs probePkgs self.homeManagerModules.default {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            packages = pinned;
          };
        };
        findPkg = name: list: lib.findFirst (x: lib.isDerivation x && lib.getName x == name) null list;
        defaultApp = findPkg someApp defaultCfg.home.packages;
        defaultDoctor = findPkg "artcraft-nix" defaultCfg.home.packages;
        defaultCarlito = findPkg "carlito" defaultCfg.home.packages;
        pinnedApp = findPkg someApp pinnedCfg.home.packages;
        pinnedDoctor = findPkg "artcraft-nix" pinnedCfg.home.packages;
        pinnedCarlito = findPkg "carlito" pinnedCfg.home.packages;
      in
      probeOurs.${someApp}.drvPath != pinned.${someApp}.drvPath
      && probeOurs.doctor.drvPath != pinned.doctor.drvPath
      && probePkgs.carlito.drvPath != pkgs.carlito.drvPath
      && failedAssertions defaultCfg == [ ]
      && failedAssertions pinnedCfg == [ ]
      && defaultApp != null
      && defaultApp.drvPath == probeOurs.${someApp}.drvPath
      && defaultDoctor != null
      && defaultDoctor.drvPath == probeOurs.doctor.drvPath
      && defaultCarlito != null
      && defaultCarlito.drvPath == probePkgs.carlito.drvPath
      && pinnedApp != null
      && pinnedApp.drvPath == pinned.${someApp}.drvPath
      && pinnedDoctor != null
      && pinnedDoctor.drvPath == pinned.doctor.drvPath
      && pinnedCarlito != null
      && pinnedCarlito.drvPath == probePkgs.carlito.drvPath;

    "partial override without doctor fails evaluation" =
      let
        c = eval {
          programs.artcraft = {
            enable = true;
            packages = {
              inherit (ours) photocraft;
            };
          };
        };
      in
      fails (map (p: p.drvPath) c.home.packages) && fails c.warnings;

    "valid override missing a selected app warns and installs only what is present" =
      let
        c = eval {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            packages = {
              inherit (ours) doctor;
            };
          };
        };
      in
      failedAssertions c == [ ]
      && installedApps c == expectInstalled [ ]
      && builtins.any (
        w: lib.hasInfix "${someApp} isn't installed" w && lib.hasInfix "programs.artcraft.packages" w
      ) c.warnings;

    "removed programs.artcraft.nixpkgs option triggers assertion even when disabled" =
      let
        disabled = eval { programs.artcraft.nixpkgs = "stable"; };
        enabled = eval {
          programs.artcraft = {
            enable = true;
            nixpkgs = "stable";
          };
        };
        hasMsg =
          c:
          builtins.any (
            m:
            lib.hasInfix "programs.artcraft.nixpkgs" m
            && lib.hasInfix "programs.artcraft.packages" m
            && lib.hasInfix "artcraft-nix.packages." m
          ) (failedAssertions c);
      in
      hasMsg disabled && hasMsg enabled;

    "unavailable (real markers): left out with a warning, also when apps names them; the rest install" =
      failedAssertions goneCfg == [ ]
      &&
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
        c = eval { programs.artcraft.enable = true; };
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
      !(eval {
        programs.artcraft.enable = true;
        fonts.fontconfig.enable = false;
      }).fonts.fontconfig.enable;

    "fonts: with allowUnfree, the Office fonts too" =
      let
        c = evalUnfree { programs.artcraft.enable = true; };
      in
      lib.all (n: builtins.elem n (installedFonts c)) (unfreeFonts ++ [ "carlito" ])
      && fontWarnings c == [ ];

    "fonts: include takes groups and entries, exclude removes them" =
      installedFonts (eval {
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
        c = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ ];
        };
      in
      installedFonts c == [ ]
      && !c.fonts.fontconfig.enable
      && builtins.attrNames c.xdg.dataFile == [ "fonts/artcraft-nix" ];

    "fonts: an unfree font in include, unfree = false: left out, with a warning" =
      let
        c = eval {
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
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.unfree = true;
        }).home.packages
    );

    "fonts: a typo in include fails evaluation" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ "carlit" ];
        }).home.packages
    );

    "fonts.enable = false: no fonts, no fontconfig, no dataFile links and no font warnings" =
      let
        c = eval {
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
        c = eval { programs.artcraft.enable = true; };
        withDejavu = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [
            "metric"
            "dejavu"
          ];
        };
        excluded = eval {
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
        defaultCfg = eval { programs.artcraft.enable = true; };
        none = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "none";
        };
      in
      none.xdg.dataFile == { }
      && none.fonts.fontconfig.enable
      && installedFonts none == installedFonts defaultCfg;

    "fonts.folder: all is rejected in Home Manager" = fails (
      builtins.attrNames
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "all";
        }).xdg.dataFile
    );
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
