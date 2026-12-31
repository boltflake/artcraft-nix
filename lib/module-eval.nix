# module-eval: the NixOS module, evaluated on this nixpkgs (or NixOS
# stable's, onStable): defaults, apps, excludeApps, the companions,
# nixpkgs = "stable", unavailable packages, a typo in apps (which must fail),
# and analytics-hosts (hostFileBlockAnalytics, read from the evaluated
# config.networking.hosts), and fonts (programs.artcraft.fonts: what goes
# in fonts.packages, the warning, and the font folder's /etc entry and
# tmpfiles rules). Every case is decided at evaluation; the
# derivation lists them and fails on any that don't hold.
{
  lib,
  runCommand,
  stdenv,
  pkgs,
  self,
  nixosPath,
  onStable ? false,
  # The package set under test: the flake's, or a NixOS-stable suite's (the
  # stable set, or stable-next's), which the module's nixpkgs = "stable"
  # then installs.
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
  hostsList = lib.importJSON ../shared/studio-hosts.json;
  blocked = map (h: h.host) (builtins.filter (h: h.status == "blocked") hostsList.hosts);
  disclosed = map (h: h.host) (builtins.filter (h: h.status == "disclosed") hostsList.hosts);

  base = {
    boot.loader.grub.enable = false;
    fileSystems."/" = {
      device = "none";
      fsType = "tmpfs";
    };
    system.stateVersion = "26.05";
  };
  evalWith =
    module: cfg:
    (import "${nixosPath}/nixos/lib/eval-config.nix" {
      inherit system;
      modules = [
        module
        base
        cfg
      ];
    }).config;
  # Exercise the flake's wiring too. Give the exported module this suite's
  # sets, so stable-next tests the proposed snapshot and the default suite
  # never fetches stable.
  moduleFor =
    ours':
    ((import ../flake.nix).outputs {
      nixpkgs = { inherit lib; };
      self = {
        packages.${system} = if onStable then self.packages.${system} else ours';
        legacyPackages.${system}.stable = if onStable then ours' else { };
      };
    }).nixosModules.default;
  eval = evalWith (moduleFor set);
  # The same configuration without the module (its options' values unset).
  evalPlain = cfg: evalWith { } cfg;

  setName = if onStable then "stable" else "unstable";
  stableOpt = lib.optionalAttrs onStable { programs.artcraft.nixpkgs = "stable"; };
  ours = set;
  # Today's availability: a package whose files upstream deleted is never
  # installed, so the expectations leave it out.
  availableIn = pkgSet: n: pkgSet ? ${n} && !(pkgSet.${n}.meta.unavailable or false);
  available = availableIn ours;
  desktop = builtins.filter available names.desktop;
  someApp = lib.findFirst available "gridcraft" names.appNames;
  installedNames =
    config:
    lib.sort (a: b: a < b) (
      map lib.getName (
        builtins.filter (
          p: builtins.elem (lib.getName p) (names.all ++ [ "artcraft-nix" ])
        ) config.environment.systemPackages
      )
    );
  sorted = lib.sort (a: b: a < b);
  expectInstalled = ns: sorted (ns ++ [ "artcraft-nix" ]);

  hostsOf = config: config.networking.hosts;

  # The font package names in fonts.packages, and the font folder.
  fontNames = config: sorted (map lib.getName config.fonts.packages);
  plainFonts = fontNames (evalPlain { });
  ourFonts = config: lib.subtractLists plainFonts (fontNames config);
  folderOf = config: config.environment.etc."artcraft-nix/fonts".source or null;
  fontRules =
    config: builtins.filter (r: lib.hasInfix "/usr/local/share/fonts" r) config.systemd.tmpfiles.rules;
  fontWarnings =
    config: builtins.filter (w: lib.hasPrefix "programs.artcraft.fonts:" w) config.warnings;
  unfreeFonts = [
    "corefonts"
    "microsoft-aptos-fonts"
    "vista-fonts"
  ];
  allowUnfree = {
    nixpkgs.config.allowUnfree = true;
  };
  fails = v: !(builtins.tryEval (builtins.deepSeq v v)).success;

  # The gate with real markers (pins merged by lib/versions.nix): a desktop
  # app, Studio and a companion, as the update run would publish them.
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
  goneCfg = evalWith (moduleFor marked) (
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
  doctorOnly =
    apps: excludeApps:
    let
      c = evalWith (moduleFor marked) (
        lib.recursiveUpdate stableOpt {
          programs.artcraft = {
            enable = true;
            inherit apps excludeApps;
          };
        }
      );
    in
    installedNames c == expectInstalled [ ] && !c.hardware.graphics.enable;
  userHosts = {
    networking.hosts."0.0.0.0" = [ "ads.example" ];
    networking.hosts."::" = [ "ads.example" ];
    networking.hosts."127.0.0.2" = [ "mine.example" ];
  };

  cases = {
    "defaults: every desktop app, Studio and the doctor (${setName})" =
      installedNames (on {
        programs.artcraft.enable = true;
      }) == expectInstalled desktop;
    "defaults: hardware.graphics on" =
      (on { programs.artcraft.enable = true; }).hardware.graphics.enable;
    "only the headless companions: no hardware.graphics" =
      !(on {
        programs.artcraft = {
          enable = true;
          apps = [
            "pdfcraft-cli"
            "figcraft-server"
          ];
        };
      }).hardware.graphics.enable;
    "apps: only those, companions included" =
      installedNames (on {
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
      installedNames (on {
        programs.artcraft.enable = true;
        programs.artcraft.excludeApps = [ "artcraft-studio" ];
      }) == expectInstalled (lib.remove "artcraft-studio" desktop);
    "empty apps: only the doctor, without graphics" = doctorOnly [ ] [ ];
    "excludeApps applies to an explicit selection" = doctorOnly [ someApp ] [ someApp ];
    "unavailable app alone: only the doctor, without graphics" = doctorOnly [ "gridcraft" ] [ ];
    "disabled: installs nothing" =
      installedNames (on {
        programs.artcraft.apps = [ "photocraft" ];
      }) == [ ];
    "a typo in apps fails evaluation" =
      fails
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ "photocraf" ];
        }).environment.systemPackages;
    "the packages come from the ${setName} set" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ someApp ];
        };
        p = lib.findFirst (x: lib.getName x == someApp) null c.environment.systemPackages;
      in
      p != null && p.drvPath == ours.${someApp}.drvPath;
    "the suite links exactly the available desktop packages" =
      sorted (map (p: p.drvPath) ours.default.paths) == sorted (map (n: ours.${n}.drvPath) desktop);
    "when both are installed, PdfCraft's CLI with OCR wins" =
      !(available "pdfcraft" && available "pdfcraft-cli")
      ||
        (ours.pdfcraft.meta.priority or lib.meta.defaultPriority)
        < (ours.pdfcraft-cli.meta.priority or lib.meta.defaultPriority);
    "unavailable (real markers): left out with a warning, also when apps names them; the rest install" =
      installedNames goneCfg == expectInstalled (
        # `marked` replaces any marker figcraft has today.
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
    "unavailable (real markers): `default` leaves them out, and the doctor and the stubs evaluate" =
      let
        inDefault = marked.default.passthru.packages;
      in
      !builtins.elem "gridcraft" inDefault
      && !builtins.elem "artcraft-studio" inDefault
      && lib.hasSuffix ".drv" marked.doctor.drvPath
      &&
        lib.all
          (
            n:
            marked.${n}.meta.unavailable
            && lib.hasSuffix ".drv" marked.${n}.drvPath
            && marked.${n}.version != ""
          )
          [
            "gridcraft"
            "artcraft-studio"
            "figcraft-server"
          ];

    # fonts
    "the free font set defaults to all three groups" =
      let
        inherit (import ./fonts.nix) groups;
      in
      ours.fonts.passthru.entries == sorted (groups.metric ++ groups.lookalikes ++ groups.defaults);
    "fonts: by default the free groups, no unfree font and no warning (without allowUnfree)" =
      let
        c = on { programs.artcraft.enable = true; };
      in
      lib.all (n: builtins.elem n (ourFonts c)) [
        "carlito"
        "caladea"
        "liberation-fonts"
        "lato"
        "playfair-display"
        "artcraft-nix-fonts"
      ]
      && !lib.any (n: builtins.elem n (ourFonts c)) unfreeFonts
      && fontWarnings c == [ ];
    "fonts: with allowUnfree, the Office fonts too" =
      let
        c = on (lib.recursiveUpdate allowUnfree { programs.artcraft.enable = true; });
      in
      lib.all (n: builtins.elem n (ourFonts c)) (unfreeFonts ++ [ "carlito" ]) && fontWarnings c == [ ];
    "fonts: include takes groups and entries, exclude removes them" =
      ourFonts (on {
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
    "fonts: exclude takes a group from the default" =
      let
        c = on (
          lib.recursiveUpdate allowUnfree {
            programs.artcraft.enable = true;
            programs.artcraft.fonts.exclude = [
              "office"
              "lookalikes"
              "defaults"
            ];
          }
        );
      in
      ourFonts c == sorted [
        "caladea"
        "carlito"
        "liberation-fonts"
        "liberation-sans-narrow"
      ];
    "fonts: include = [ ] installs none, and the folder stays" =
      let
        c = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ ];
        };
      in
      ourFonts c == [ ] && folderOf c != null;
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
      ourFonts c == [ "carlito" ]
      && lib.any (w: lib.hasInfix "aptos aren't installed" w) (fontWarnings c);
    "fonts: unfree = true without allowUnfree fails evaluation (nixpkgs' own error)" = fails (
      map (p: p.drvPath)
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.unfree = true;
        }).fonts.packages
    );
    "fonts: a typo in include fails evaluation" =
      fails
        (on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ "carlit" ];
        }).fonts.packages;
    "fonts.enable = false, or enable = false: no fonts and no folder" =
      lib.all
        (c: fontNames c == plainFonts && folderOf c == null && fontRules c == [ ] && fontWarnings c == [ ])
        [
          (on {
            programs.artcraft.enable = true;
            programs.artcraft.fonts.enable = false;
          })
          (on { programs.artcraft.fonts.include = [ "aptos" ]; })
        ];
    "fonts.folder: all (the default) links every font in fonts.packages and role font folders" =
      let
        c = on { programs.artcraft.enable = true; };
        withDejavu = on {
          programs.artcraft.enable = true;
          fonts.packages = [ pkgs.dejavu_fonts ];
        };
      in
      lib.hasSuffix "-artcraft-nix-font-folder-all" (toString (folderOf c))
      &&
        c.environment.etc."artcraft-nix/role-fonts/carlito".source == "${pkgs.carlito}/share/fonts/truetype"
      &&
        withDejavu.environment.etc."artcraft-nix/role-fonts/dejavu".source
        == "${pkgs.dejavu_fonts}/share/fonts/truetype"
      &&
        fontRules c == [
          "d /usr/local/share/fonts - - - - -"
          "L /usr/local/share/fonts/artcraft-nix - - - - /etc/artcraft-nix/fonts"
          "L /usr/local/share/fonts/carlito - - - - /etc/artcraft-nix/role-fonts/carlito"
          "L /usr/local/share/fonts/liberation - - - - /etc/artcraft-nix/role-fonts/liberation"
        ]
      &&
        fontRules withDejavu == [
          "d /usr/local/share/fonts - - - - -"
          "L /usr/local/share/fonts/artcraft-nix - - - - /etc/artcraft-nix/fonts"
          "L /usr/local/share/fonts/carlito - - - - /etc/artcraft-nix/role-fonts/carlito"
          "L /usr/local/share/fonts/dejavu - - - - /etc/artcraft-nix/role-fonts/dejavu"
          "L /usr/local/share/fonts/liberation - - - - /etc/artcraft-nix/role-fonts/liberation"
        ];
    "fonts.folder: all takes a plain path in fonts.packages too" =
      let
        c = on {
          programs.artcraft.enable = true;
          fonts.packages = [ "${pkgs.caladea}" ];
        };
      in
      !fails (toString (folderOf c));
    "fonts.folder: artcraft links only the module's fonts; none, no folder" =
      let
        ours' = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "artcraft";
        };
        none = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "none";
        };
        excluded = on {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "artcraft";
          programs.artcraft.fonts.exclude = [ "carlito" ];
        };
      in
      lib.hasSuffix "-artcraft-nix-font-folder-artcraft" (toString (folderOf ours'))
      &&
        fontRules ours' == [
          "d /usr/local/share/fonts - - - - -"
          "L /usr/local/share/fonts/artcraft-nix - - - - /etc/artcraft-nix/fonts"
          "L /usr/local/share/fonts/carlito - - - - /etc/artcraft-nix/role-fonts/carlito"
          "L /usr/local/share/fonts/liberation - - - - /etc/artcraft-nix/role-fonts/liberation"
        ]
      &&
        fontRules excluded == [
          "d /usr/local/share/fonts - - - - -"
          "L /usr/local/share/fonts/artcraft-nix - - - - /etc/artcraft-nix/fonts"
          "L /usr/local/share/fonts/liberation - - - - /etc/artcraft-nix/role-fonts/liberation"
        ]
      && folderOf none == null
      && fontRules none == [ ]
      && ourFonts none == ourFonts ours';

    # analytics-hosts
    "analytics-hosts: only the requested block sets the doctor's marker" =
      let
        markerFor = c: c.environment.etc."artcraft-nix/analytics-block".text or null;
      in
      markerFor (on {
        programs.artcraft.hostFileBlockAnalytics = true;
      }) == "${toString blocked}\n"
      &&
        markerFor (on {
          programs.artcraft.enable = true;
        }) == null;
    "analytics-hosts: on adds exactly the blocked names at 0.0.0.0 and ::" =
      let
        h = hostsOf (on {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
        plain = hostsOf (evalPlain { });
      in
      sorted (h."0.0.0.0" or [ ]) == sorted ((plain."0.0.0.0" or [ ]) ++ blocked)
      && sorted (h."::" or [ ]) == sorted ((plain."::" or [ ]) ++ blocked);
    "analytics-hosts: blocks nothing disclosed" =
      let
        h = hostsOf (on {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
      in
      !builtins.any (n: builtins.any (addr: builtins.elem n addr) (builtins.attrValues h)) disclosed;
    "analytics-hosts: applies with enable = false and with Studio excluded" =
      let
        a = hostsOf (on {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
        b = hostsOf (on {
          programs.artcraft.enable = true;
          programs.artcraft.excludeApps = [ "artcraft-studio" ];
          programs.artcraft.hostFileBlockAnalytics = true;
        });
      in
      a == b && lib.all (n: builtins.elem n (a."0.0.0.0" or [ ])) blocked;
    "analytics-hosts: the user's own entries survive" =
      let
        h = hostsOf (
          on (lib.recursiveUpdate userHosts { programs.artcraft.hostFileBlockAnalytics = true; })
        );
      in
      builtins.elem "ads.example" h."0.0.0.0"
      && builtins.elem "ads.example" h."::"
      && builtins.elem "mine.example" h."127.0.0.2"
      && lib.all (n: builtins.elem n h."0.0.0.0" && builtins.elem n h."::") blocked;
    "analytics-hosts: off adds nothing" =
      hostsOf (on {
        programs.artcraft.enable = true;
      }) == hostsOf (evalPlain { })
      && hostsOf (on userHosts) == hostsOf (evalPlain userHosts);
  };
  failed = builtins.attrNames (lib.filterAttrs (_: ok: !ok) cases);
in
runCommand "module-eval" { } (
  lib.concatMapStrings (n: "echo ${lib.escapeShellArg "ok: ${n}"}\n") (builtins.attrNames cases)
  + (
    if failed == [ ] then
      "touch $out\n"
    else
      lib.concatMapStrings (n: "echo ${lib.escapeShellArg "FAILED: ${n}"}\n") failed + "exit 1\n"
  )
)
