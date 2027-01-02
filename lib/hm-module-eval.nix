# hm-module-eval: the Home Manager module, evaluated purely with
# lib.evalModules and minimal Home Manager option stubs (so the flake needs
# no home-manager input): defaults, apps, excludeApps, companions,
# nixpkgs = "stable", unavailable packages, typos, Darwin behavior,
# fonts.fontconfig.enable, xdg.dataFile font folder and role-font links,
# optional nixGL wrapping, and declarative programs.mcp registration.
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
      assertions = lib.mkOption {
        type = lib.types.listOf (
          lib.types.submodule {
            options = {
              assertion = lib.mkOption {
                type = lib.types.bool;
              };
              message = lib.mkOption {
                type = lib.types.str;
              };
            };
          }
        );
        default = [ ];
      };
    };
  };

  # Mirrors Home Manager's nixGL wrapper behavior: preserves package name
  # (`drvPath` differs) when packages != null, and is identity when null.
  fakeWrap =
    pkg:
    runCommand pkg.name {
      passthru = {
        wrappedByNixGL = true;
        originalDrvPath = pkg.drvPath;
      };
    } "mkdir -p $out";

  hmNixGLStub =
    { config, ... }:
    {
      options.targets.genericLinux.nixGL.packages = lib.mkOption {
        type = lib.types.nullOr (lib.types.attrsOf lib.types.anything);
        default = null;
      };
      options.lib = lib.mkOption {
        type = lib.types.attrsOf lib.types.anything;
        default = { };
      };
      config.lib.nixGL.wrap =
        pkg: if config.targets.genericLinux.nixGL.packages == null then pkg else fakeWrap pkg;
    };

  hmLegacyNixGLStub =
    { config, ... }:
    {
      options.nixGL.packages = lib.mkOption {
        type = lib.types.nullOr (lib.types.attrsOf lib.types.anything);
        default = null;
      };
      options.lib = lib.mkOption {
        type = lib.types.attrsOf lib.types.anything;
        default = { };
      };
      config.lib.nixGL.wrap = pkg: if config.nixGL.packages == null then pkg else fakeWrap pkg;
    };

  jsonFormat = pkgs.formats.json { };

  # Mirrors Home Manager 26.05+ typed programs.mcp.servers submodule.
  hmMcpStub = {
    options.programs.mcp = {
      enable = lib.mkEnableOption "MCP servers";
      servers = lib.mkOption {
        type = lib.types.attrsOf (
          lib.types.submodule {
            freeformType = jsonFormat.type;
            options = {
              command = lib.mkOption {
                type = lib.types.nullOr lib.types.str;
                default = null;
              };
              args = lib.mkOption {
                type = lib.types.listOf lib.types.str;
                default = [ ];
              };
              env = lib.mkOption {
                type = lib.types.attrsOf lib.types.anything;
                default = { };
              };
              url = lib.mkOption {
                type = lib.types.nullOr lib.types.str;
                default = null;
              };
              headers = lib.mkOption {
                type = lib.types.attrsOf lib.types.str;
                default = { };
              };
              enabled = lib.mkOption {
                type = lib.types.nullOr lib.types.bool;
                default = null;
              };
            };
          }
        );
        default = { };
      };
    };
  };

  # Mirrors Home Manager 25.11 freeform jsonFormat.type for programs.mcp.servers.
  hmMcp2511Stub = {
    options.programs.mcp = {
      enable = lib.mkEnableOption "MCP servers";
      servers = lib.mkOption {
        inherit (jsonFormat) type;
        default = { };
      };
    };
  };

  evalWith =
    extraModules: pkgs': module: cfg:
    (lib.evalModules {
      modules = [
        hmStub
        { _module.args.pkgs = pkgs'; }
        module
        cfg
      ]
      ++ extraModules;
    }).config;

  evalWithPkgs = evalWith [ ];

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
  evalFull = evalWith [ hmNixGLStub hmMcpStub ] pkgs (moduleFor set);
  evalMcp2511 = evalWith [ hmMcp2511Stub ] pkgs (moduleFor set);
  evalLegacyNixGL = evalWith [ hmLegacyNixGLStub ] pkgs (moduleFor set);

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
          p: !builtins.elem (lib.getName p) (names.all ++ [ "artcraft-nix" ])
        ) config.home.packages
      )
    );
  expectInstalled = ns: sorted (ns ++ [ "artcraft-nix" ]);

  fontWarnings =
    config: builtins.filter (w: lib.hasPrefix "programs.artcraft.fonts:" w) config.warnings;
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
  onFull = cfg: evalFull (lib.recursiveUpdate stableOpt cfg);
  onMcp2511 = cfg: evalMcp2511 (lib.recursiveUpdate stableOpt cfg);
  onLegacyNixGL = cfg: evalLegacyNixGL (lib.recursiveUpdate stableOpt cfg);
  onUnfree = cfg: evalUnfree (lib.recursiveUpdate stableOpt cfg);
  failedAssertions = config: builtins.filter (a: !a.assertion) config.assertions;
  pkgNamed = config: n: lib.findFirst (p: lib.getName p == n) null config.home.packages;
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

    # nixGL
    "nixGL: off by default even when targets.genericLinux.nixGL.packages is set" =
      let
        c = onFull {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [
            someApp
            "artcraft-studio"
            "pdfcraft-cli"
          ];
          targets.genericLinux.nixGL.packages = {
            nixGLIntel = pkgs.hello;
          };
        };
      in
      (pkgNamed c someApp).drvPath == ours.${someApp}.drvPath
      && (pkgNamed c "artcraft-studio").drvPath == ours.artcraft-studio.drvPath
      && (pkgNamed c "pdfcraft-cli").drvPath == ours.pdfcraft-cli.drvPath
      && (pkgNamed c "artcraft-nix").drvPath == ours.doctor.drvPath
      && !builtins.any (w: lib.hasInfix "nixGL" w) c.warnings;

    "nixGL: enabled with HM packages wraps desktop apps and Studio, leaves companions and doctor unwrapped" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              someApp
              "artcraft-studio"
              "pdfcraft-cli"
              "figcraft-server"
            ];
            nixGL.enable = true;
          };
          targets.genericLinux.nixGL.packages = {
            nixGLIntel = pkgs.hello;
          };
        };
        appPkg = pkgNamed c someApp;
        studioPkg = pkgNamed c "artcraft-studio";
        pdfCliPkg = pkgNamed c "pdfcraft-cli";
        serverPkg = pkgNamed c "figcraft-server";
        doctorPkg = pkgNamed c "artcraft-nix";
      in
      appPkg != null
      && appPkg.drvPath != ours.${someApp}.drvPath
      && (appPkg.passthru.wrappedByNixGL or false)
      && (appPkg.passthru.originalDrvPath or null) == ours.${someApp}.drvPath
      && studioPkg != null
      && studioPkg.drvPath != ours.artcraft-studio.drvPath
      && (studioPkg.passthru.wrappedByNixGL or false)
      && pdfCliPkg != null
      && pdfCliPkg.drvPath == ours.pdfcraft-cli.drvPath
      && serverPkg != null
      && serverPkg.drvPath == ours.figcraft-server.drvPath
      && doctorPkg != null
      && doctorPkg.drvPath == ours.doctor.drvPath
      && !builtins.any (w: lib.hasInfix "nixGL" w) c.warnings;

    "nixGL: enabled with null targets.genericLinux.nixGL.packages warns and installs unwrapped" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            nixGL.enable = true;
          };
        };
      in
      (pkgNamed c someApp).drvPath == ours.${someApp}.drvPath
      && builtins.any (
        w: lib.hasInfix "targets.genericLinux.nixGL.packages" w && lib.hasInfix "unwrapped" w
      ) c.warnings;

    "nixGL: legacy HM 25.05 nixGL.packages wraps when set and warns when null" =
      let
        wrapped = onLegacyNixGL {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            nixGL.enable = true;
          };
          nixGL.packages = {
            nixGLIntel = pkgs.hello;
          };
        };
        unconfigured = onLegacyNixGL {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            nixGL.enable = true;
          };
        };
      in
      (pkgNamed wrapped someApp).drvPath != ours.${someApp}.drvPath
      && !builtins.any (w: lib.hasInfix "nixGL" w) wrapped.warnings
      && (pkgNamed unconfigured someApp).drvPath == ours.${someApp}.drvPath
      && builtins.any (w: lib.hasInfix "`nixGL.packages` is null" w) unconfigured.warnings;

    "nixGL: enabled without config.lib.nixGL.wrap warns and installs unwrapped" =
      let
        c = on {
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            nixGL.enable = true;
          };
        };
      in
      (pkgNamed c someApp).drvPath == ours.${someApp}.drvPath
      && builtins.any (w: lib.hasInfix "config.lib.nixGL.wrap" w) c.warnings;

    # MCP
    "mcp: off by default leaves programs.mcp untouched even with invalid root" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            mcp.root = "relative/path";
          };
        };
      in
      !c.programs.mcp.enable
      && c.programs.mcp.servers == { }
      && c.assertions == [ ]
      && !builtins.any (w: lib.hasInfix "programs.artcraft.mcp" w) c.warnings;

    "mcp: enabled with root registers every available Craft App with verified flags and skips Studio" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            mcp = {
              enable = true;
              root = "/tmp/artcraft";
            };
          };
        };
        expectedApps = sorted (builtins.filter available names.appNames);
        s = c.programs.mcp.servers;
      in
      c.programs.mcp.enable
      && failedAssertions c == [ ]
      && sorted (builtins.attrNames s) == expectedApps
      && !(s ? artcraft-studio)
      && s.wordcraft.command == "${ours.wordcraft}/bin/wordcraft-cli"
      &&
        s.wordcraft.args == [
          "mcp"
          "--headless"
          "--automation-read-root"
          "/tmp/artcraft"
          "--automation-write-root"
          "/tmp/artcraft"
        ]
      && s.craft-anything.command == "${ours.craft-anything}/bin/craft-anything-cli"
      &&
        s.craft-anything.args == [
          "mcp"
          "--restricted"
          "--automation-read-root"
          "/tmp/artcraft"
          "--automation-write-root"
          "/tmp/artcraft"
        ]
      &&
        s.cadcraft.args == [
          "mcp"
          "--headless"
          "--automation-read-root"
          "/tmp/artcraft"
          "--automation-write-root"
          "/tmp/artcraft"
        ]
      &&
        s.pdfcraft.args == [
          "mcp"
          "--automation-read-root"
          "/tmp/artcraft"
          "--automation-write-root"
          "/tmp/artcraft"
        ]
      &&
        s.soundcraft.args == [
          "mcp"
          "--automation-read-root"
          "/tmp/artcraft"
          "--automation-write-root"
          "/tmp/artcraft"
        ]
      && s.filmcraft.args == [ "mcp" ]
      && s.gridcraft.args == [ "mcp" ]
      && s.stencilcraft.args == [ "mcp" ]
      &&
        s.lightcraft.args == [
          "mcp"
          "--headless"
        ]
      && builtins.any (
        w:
        lib.hasInfix "filmcraft, gridcraft, lightcraft, stencilcraft" w
        && lib.hasInfix "does not restrict" w
      ) c.warnings;

    "mcp: missing root fails assertion when a root-requiring app is selected" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              "photocraft"
              "wordcraft"
              "gridcraft"
            ];
            mcp.enable = true;
          };
        };
        bad = failedAssertions c;
      in
      builtins.length bad == 1
      && lib.hasInfix "photocraft, wordcraft" (builtins.head bad).message
      && c.programs.mcp.servers.photocraft.command == "${ours.photocraft}/bin/photocraft-cli";

    "mcp: non-absolute root fails assertion" =
      let
        rel = onFull {
          programs.artcraft = {
            enable = true;
            apps = [ "pdfcraft" ];
            mcp = {
              enable = true;
              root = "relative/dir";
            };
          };
        };
        tilde = onFull {
          programs.artcraft = {
            enable = true;
            apps = [ "pdfcraft" ];
            mcp = {
              enable = true;
              root = "~/artcraft";
            };
          };
        };
      in
      builtins.length (failedAssertions rel) == 1
      && lib.hasInfix "absolute path" (builtins.head (failedAssertions rel)).message
      && builtins.length (failedAssertions tilde) == 1
      && lib.hasInfix "absolute path" (builtins.head (failedAssertions tilde)).message;

    "mcp: root is optional when only root-optional or root-unsupported apps are selected" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              "pdfcraft"
              "gridcraft"
              "lightcraft"
              "effectcraft"
            ];
            mcp.enable = true;
          };
        };
        s = c.programs.mcp.servers;
      in
      failedAssertions c == [ ]
      && c.programs.mcp.enable
      && s.pdfcraft.args == [ "mcp" ]
      && s.gridcraft.args == [ "mcp" ]
      &&
        s.lightcraft.args == [
          "mcp"
          "--headless"
        ]
      &&
        s.effectcraft.args == [
          "mcp"
          "--headless"
        ]
      && !builtins.any (w: lib.hasInfix "programs.artcraft.mcp:" w) c.warnings;

    "mcp: pdfcraft-cli falls back to pdfcraft server, and desktop pdfcraft wins when both are selected" =
      let
        cliOnly = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              "pdfcraft-cli"
              "figcraft-server"
            ];
            mcp.enable = true;
          };
        };
        both = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              "pdfcraft"
              "pdfcraft-cli"
            ];
            mcp.enable = true;
          };
        };
      in
      failedAssertions cliOnly == [ ]
      && builtins.attrNames cliOnly.programs.mcp.servers == [ "pdfcraft" ]
      && cliOnly.programs.mcp.servers.pdfcraft.command == "${ours.pdfcraft-cli}/bin/pdfcraft-cli"
      && failedAssertions both == [ ]
      && builtins.attrNames both.programs.mcp.servers == [ "pdfcraft" ]
      && both.programs.mcp.servers.pdfcraft.command == "${ours.pdfcraft}/bin/pdfcraft-cli";

    "mcp: Studio and figcraft-server alone register nothing and leave programs.mcp.enable off" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [
              "artcraft-studio"
              "figcraft-server"
            ];
            mcp.enable = true;
          };
        };
      in
      failedAssertions c == [ ] && !c.programs.mcp.enable && c.programs.mcp.servers == { };

    "mcp: unavailable and excluded apps are omitted from programs.mcp.servers" =
      let
        c = evalWith [ hmMcpStub ] pkgs (moduleFor marked) (
          lib.recursiveUpdate stableOpt {
            programs.artcraft = {
              enable = true;
              apps = [
                "gridcraft"
                "photocraft"
                "pdfcraft"
              ];
              excludeApps = [ "photocraft" ];
              mcp.enable = true;
            };
          }
        );
      in
      failedAssertions c == [ ] && builtins.attrNames c.programs.mcp.servers == [ "pdfcraft" ];

    "mcp + nixGL: MCP server commands point to unwrapped packages even when home.packages is wrapped" =
      let
        c = onFull {
          programs.artcraft = {
            enable = true;
            apps = [ "photocraft" ];
            nixGL.enable = true;
            mcp = {
              enable = true;
              root = "/tmp/artcraft";
            };
          };
          targets.genericLinux.nixGL.packages = {
            nixGLIntel = pkgs.hello;
          };
        };
        homePhoto = pkgNamed c "photocraft";
      in
      failedAssertions c == [ ]
      && homePhoto.drvPath != ours.photocraft.drvPath
      && c.programs.mcp.servers.photocraft.command == "${ours.photocraft}/bin/photocraft-cli";

    "mcp: user can override server args without list concatenation and can force programs.mcp.enable = false (HM 26.05+ and 25.11)" =
      let
        checkOverride =
          runner:
          let
            c = runner {
              programs.artcraft = {
                enable = true;
                apps = [ "photocraft" ];
                mcp = {
                  enable = true;
                  root = "/tmp/artcraft";
                };
              };
              programs.mcp = {
                enable = false;
                servers.photocraft.args = [
                  "mcp"
                  "--bridge"
                  "9877"
                ];
              };
            };
          in
          failedAssertions c == [ ]
          && !c.programs.mcp.enable
          && c.programs.mcp.servers.photocraft.command == "${ours.photocraft}/bin/photocraft-cli"
          &&
            c.programs.mcp.servers.photocraft.args == [
              "mcp"
              "--bridge"
              "9877"
            ]
          && builtins.any (w: lib.hasInfix "`programs.mcp.enable` is false" w) c.warnings;
      in
      checkOverride onFull && checkOverride onMcp2511;

    "mcp: older Home Manager without programs.mcp evaluates cleanly when off and fails assertion when on" =
      let
        off = on {
          programs.artcraft.enable = true;
        };
        enabled = on {
          programs.artcraft = {
            enable = true;
            apps = [ "photocraft" ];
            mcp.enable = true;
          };
        };
        bad = failedAssertions enabled;
      in
      off.assertions == [ ]
      && builtins.length bad == 1
      && lib.hasInfix "25.11" (builtins.head bad).message;

    "disabled on Darwin with nixGL and mcp enabled still evaluates cleanly" =
      let
        c = evalWith [ hmNixGLStub hmMcpStub ] darwinPkgs self.homeManagerModules.default {
          programs.artcraft = {
            enable = false;
            nixGL.enable = true;
            mcp = {
              enable = true;
              root = "/tmp/artcraft";
            };
          };
        };
      in
      c.home.packages == [ ]
      && !c.programs.mcp.enable
      && c.programs.mcp.servers == { }
      && c.assertions == [ ]
      && c.warnings == [ ];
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
