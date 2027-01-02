# module-eval: the NixOS modules (`default`, `artcraft`, `figcraft-server`),
# evaluated on this nixpkgs: caller-built defaults, pinned package overrides,
# apps, excludeApps, companions, unavailable packages, partial overrides,
# removed options, typos, synthetic Darwin behavior, analytics-hosts
# (`hostFileBlockAnalytics`), fonts (`programs.artcraft.fonts`), and
# `services.figcraft-server`. Every case is decided at evaluation; the
# derivation lists them and fails on any that don't hold.
{
  lib,
  runCommand,
  stdenv,
  pkgs,
  self,
  nixosPath,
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
  eval = evalWith self.nixosModules.default;
  # The same configuration without the module (its options' values unset).
  evalPlain = cfg: evalWith { } cfg;

  ours = import ../pkgs { inherit pkgs; };
  pinned = self.packages.${system};

  probeOverlay = _final: prev: {
    makeWrapper = prev.makeWrapper.overrideAttrs (_: {
      artcraftProbe = "1";
    });
    carlito = prev.carlito.overrideAttrs (_: {
      artcraftFontProbe = "1";
    });
  };
  probePkgs = import nixosPath {
    inherit system;
    overlays = [ probeOverlay ];
    config = { };
  };
  probeOurs = import ../pkgs { pkgs = probePkgs; };

  darwinPkgs = pkgs // {
    stdenv = pkgs.stdenv // {
      hostPlatform = pkgs.stdenv.hostPlatform // {
        system = "x86_64-darwin";
      };
    };
    # NixOS's nixpkgs module calls `pkgs.appendOverlays`, which would otherwise
    # rebuild the original Linux `pkgs` from its closure.
    appendOverlays = _: darwinPkgs;
  };
  evalDarwin =
    cfg:
    (import "${nixosPath}/nixos/lib/eval-config.nix" {
      system = null;
      modules = [
        self.nixosModules.default
        base
        { nixpkgs.pkgs = darwinPkgs; }
        cfg
      ];
    }).config;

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
  failedAssertions = config: map (a: a.message) (builtins.filter (a: !a.assertion) config.assertions);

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
    installedNames c == expectInstalled [ ] && !c.hardware.graphics.enable;
  userHosts = {
    networking.hosts."0.0.0.0" = [ "ads.example" ];
    networking.hosts."::" = [ "ads.example" ];
    networking.hosts."127.0.0.2" = [ "mine.example" ];
  };

  fakeServerPkg = pkgs.writeShellScriptBin "figcraft-server" "exit 0";
  serverOn =
    cfg:
    eval (
      lib.recursiveUpdate (lib.optionalAttrs (!available "figcraft-server") {
        services.figcraft-server.package = fakeServerPkg;
      }) cfg
    );
  serverWarnings =
    config: builtins.filter (w: lib.hasPrefix "services.figcraft-server:" w) config.warnings;
  serverToml =
    config:
    let
      v = config.environment.etc."figcraft-server/server.toml".source.value;
    in
    if builtins.isString v then builtins.fromJSON v else v;
  serverUnit = config: config.systemd.services.figcraft-server or null;
  serverGoneCfg = eval {
    services.figcraft-server = {
      enable = true;
      package = marked.figcraft-server;
      openFirewall = true;
      backup.enable = true;
    };
  };
  serverNullCfg = eval {
    services.figcraft-server = {
      enable = true;
      package = null;
      openFirewall = true;
      backup.enable = true;
    };
  };

  cases = {
    "defaults: every desktop app, Studio and the doctor" =
      installedNames (eval {
        programs.artcraft.enable = true;
      }) == expectInstalled desktop;
    "defaults: hardware.graphics on" =
      (eval { programs.artcraft.enable = true; }).hardware.graphics.enable;
    "only the headless companions: no hardware.graphics" =
      !(eval {
        programs.artcraft = {
          enable = true;
          apps = [
            "pdfcraft-cli"
            "figcraft-server"
          ];
        };
      }).hardware.graphics.enable;
    "apps: only those, companions included" =
      installedNames (eval {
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
      installedNames (eval {
        programs.artcraft.enable = true;
        programs.artcraft.excludeApps = [ "artcraft-studio" ];
      }) == expectInstalled (lib.remove "artcraft-studio" desktop);
    "empty apps: only the doctor, without graphics" = doctorOnly [ ] [ ];
    "excludeApps applies to an explicit selection" = doctorOnly [ someApp ] [ someApp ];
    "unavailable app alone: only the doctor, without graphics" = doctorOnly [ "gridcraft" ] [ ];
    "disabled: installs nothing" =
      installedNames (eval {
        programs.artcraft.apps = [ "photocraft" ];
      }) == [ ];
    "a typo in apps fails evaluation" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.apps = [ "photocraf" ];
        }).environment.systemPackages
    );
    "caller-built defaults follow system nixpkgs overlay; pinned override restores self.packages while fonts stay caller-built" =
      let
        defaultCfg = eval {
          nixpkgs.overlays = [ probeOverlay ];
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
          };
          services.figcraft-server.enable = true;
        };
        pinnedCfg = eval {
          nixpkgs.overlays = [ probeOverlay ];
          programs.artcraft = {
            enable = true;
            apps = [ someApp ];
            packages = pinned;
          };
          services.figcraft-server = {
            enable = true;
            package = pinned.figcraft-server;
          };
        };
        findPkg = name: list: lib.findFirst (x: lib.isDerivation x && lib.getName x == name) null list;
        defaultApp = findPkg someApp defaultCfg.environment.systemPackages;
        defaultDoctor = findPkg "artcraft-nix" defaultCfg.environment.systemPackages;
        defaultCarlito = findPkg "carlito" defaultCfg.fonts.packages;
        pinnedApp = findPkg someApp pinnedCfg.environment.systemPackages;
        pinnedDoctor = findPkg "artcraft-nix" pinnedCfg.environment.systemPackages;
        pinnedCarlito = findPkg "carlito" pinnedCfg.fonts.packages;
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
      && (
        !available "figcraft-server"
        || (
          probeOurs.figcraft-server.drvPath != pinned.figcraft-server.drvPath
          && defaultCfg.services.figcraft-server.package.drvPath == probeOurs.figcraft-server.drvPath
          && pinnedCfg.services.figcraft-server.package.drvPath == pinned.figcraft-server.drvPath
        )
      )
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
      fails (map (p: p.drvPath) c.environment.systemPackages) && fails c.warnings;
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
      && installedNames c == expectInstalled [ ]
      && !c.hardware.graphics.enable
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
    "removed services.figcraft-server.nixpkgs option triggers assertion even when disabled" =
      let
        disabled = eval { services.figcraft-server.nixpkgs = "stable"; };
        enabled = eval {
          services.figcraft-server = {
            enable = true;
            nixpkgs = "stable";
          };
        };
        hasMsg =
          c:
          builtins.any (
            m:
            lib.hasInfix "services.figcraft-server.nixpkgs" m
            && lib.hasInfix "services.figcraft-server.package" m
            && lib.hasInfix "artcraft-nix.packages." m
          ) (failedAssertions c);
      in
      hasMsg disabled && hasMsg enabled;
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
    "synthetic Darwin: programs.artcraft disabled succeeds; enabled fails even with custom packages" =
      let
        disabled = evalDarwin { programs.artcraft.enable = false; };
        enabledDefault = evalDarwin { programs.artcraft.enable = true; };
        enabledOverride = evalDarwin {
          programs.artcraft = {
            enable = true;
            packages = {
              inherit (ours) doctor;
            };
          };
        };
      in
      installedNames disabled == [ ]
      && disabled.warnings == [ ]
      && failedAssertions disabled == [ ]
      && fails (map (p: p.drvPath) enabledDefault.environment.systemPackages)
      && fails enabledDefault.warnings
      && fails (map (p: p.drvPath) enabledOverride.environment.systemPackages)
      && fails enabledOverride.warnings;

    # fonts
    "the free font set defaults to all three groups" =
      let
        inherit (import ./fonts.nix) groups;
      in
      ours.fonts.passthru.entries == sorted (groups.metric ++ groups.lookalikes ++ groups.defaults);
    "fonts: by default the free groups, no unfree font and no warning (without allowUnfree)" =
      let
        c = eval { programs.artcraft.enable = true; };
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
        c = eval (lib.recursiveUpdate allowUnfree { programs.artcraft.enable = true; });
      in
      lib.all (n: builtins.elem n (ourFonts c)) (unfreeFonts ++ [ "carlito" ]) && fontWarnings c == [ ];
    "fonts: include takes groups and entries, exclude removes them" =
      ourFonts (eval {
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
        c = eval (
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
        c = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ ];
        };
      in
      ourFonts c == [ ] && folderOf c != null;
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
      ourFonts c == [ "carlito" ]
      && lib.any (w: lib.hasInfix "aptos aren't installed" w) (fontWarnings c);
    "fonts: unfree = true without allowUnfree fails evaluation (nixpkgs' own error)" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.unfree = true;
        }).fonts.packages
    );
    "fonts: a typo in include fails evaluation" = fails (
      map (p: p.drvPath)
        (eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.include = [ "carlit" ];
        }).fonts.packages
    );
    "fonts.enable = false, or enable = false: no fonts and no folder" =
      lib.all
        (c: fontNames c == plainFonts && folderOf c == null && fontRules c == [ ] && fontWarnings c == [ ])
        [
          (eval {
            programs.artcraft.enable = true;
            programs.artcraft.fonts.enable = false;
          })
          (eval { programs.artcraft.fonts.include = [ "aptos" ]; })
        ];
    "fonts.folder: all (the default) links every font in fonts.packages and role font folders" =
      let
        c = eval { programs.artcraft.enable = true; };
        withDejavu = eval {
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
        c = eval {
          programs.artcraft.enable = true;
          fonts.packages = [ "${pkgs.caladea}" ];
        };
      in
      !fails (toString (folderOf c));
    "fonts.folder: artcraft links only the module's fonts; none, no folder" =
      let
        ours' = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "artcraft";
        };
        none = eval {
          programs.artcraft.enable = true;
          programs.artcraft.fonts.folder = "none";
        };
        excluded = eval {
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
      markerFor (eval {
        programs.artcraft.hostFileBlockAnalytics = true;
      }) == "${toString blocked}\n"
      &&
        markerFor (eval {
          programs.artcraft.enable = true;
        }) == null;
    "analytics-hosts: on adds exactly the blocked names at 0.0.0.0 and ::" =
      let
        h = hostsOf (eval {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
        plain = hostsOf (evalPlain { });
      in
      sorted (h."0.0.0.0" or [ ]) == sorted ((plain."0.0.0.0" or [ ]) ++ blocked)
      && sorted (h."::" or [ ]) == sorted ((plain."::" or [ ]) ++ blocked);
    "analytics-hosts: blocks nothing disclosed" =
      let
        h = hostsOf (eval {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
      in
      !builtins.any (n: builtins.any (addr: builtins.elem n addr) (builtins.attrValues h)) disclosed;
    "analytics-hosts: applies with enable = false and with Studio excluded" =
      let
        a = hostsOf (eval {
          programs.artcraft.hostFileBlockAnalytics = true;
        });
        b = hostsOf (eval {
          programs.artcraft.enable = true;
          programs.artcraft.excludeApps = [ "artcraft-studio" ];
          programs.artcraft.hostFileBlockAnalytics = true;
        });
      in
      a == b && lib.all (n: builtins.elem n (a."0.0.0.0" or [ ])) blocked;
    "analytics-hosts: the user's own entries survive" =
      let
        h = hostsOf (
          eval (lib.recursiveUpdate userHosts { programs.artcraft.hostFileBlockAnalytics = true; })
        );
      in
      builtins.elem "ads.example" h."0.0.0.0"
      && builtins.elem "ads.example" h."::"
      && builtins.elem "mine.example" h."127.0.0.2"
      && lib.all (n: builtins.elem n h."0.0.0.0" && builtins.elem n h."::") blocked;
    "analytics-hosts: off adds nothing" =
      hostsOf (eval {
        programs.artcraft.enable = true;
      }) == hostsOf (evalPlain { })
      && hostsOf (eval userHosts) == hostsOf (evalPlain userHosts);

    # services.figcraft-server
    "figcraft-server: disabled adds no unit, config, firewall port, package or backup" =
      let
        c = eval {
          services.figcraft-server = {
            openFirewall = true;
            backup.enable = true;
          };
        };
      in
      serverUnit c == null
      && !(c.environment.etc ? "figcraft-server/server.toml")
      && !(builtins.elem 47900 c.networking.firewall.allowedTCPPorts)
      && !(c.systemd.services ? figcraft-backup)
      && !(c.systemd.timers ? figcraft-backup)
      && installedNames c == [ ]
      && serverWarnings c == [ ];
    "figcraft-server: defaults (hardened DynamicUser, loopback IP restriction, TOML config, no graphics or firewall)" =
      let
        c = serverOn { services.figcraft-server.enable = true; };
        svc = (serverUnit c).serviceConfig;
        toml = serverToml c;
      in
      failedAssertions c == [ ]
      && serverWarnings c == [ ]
      && !c.hardware.graphics.enable
      && !(builtins.elem 47900 c.networking.firewall.allowedTCPPorts)
      && svc.DynamicUser == true
      && svc.StateDirectory == "figcraft-server"
      && svc.StateDirectoryMode == "0700"
      && svc.IPAddressAllow == "localhost"
      && svc.IPAddressDeny == "any"
      && svc.ProtectSystem == "strict"
      && svc.NoNewPrivileges == true
      && svc.MemoryDenyWriteExecute == true
      && svc.UMask == "0077"
      &&
        toml == {
          listen = "127.0.0.1:47900";
          data = "/var/lib/figcraft-server";
        }
      && !(c.users.users ? figcraft-server)
      && !(c.systemd.services ? figcraft-backup)
      && builtins.elem c.services.figcraft-server.package.drvPath (
        map (p: p.drvPath) c.environment.systemPackages
      );
    "figcraft-server: default package is built with caller nixpkgs (or warns cleanly if unavailable)" =
      let
        c = eval { services.figcraft-server.enable = true; };
      in
      if available "figcraft-server" then
        c.services.figcraft-server.package.drvPath == ours.figcraft-server.drvPath
        && serverUnit c != null
        && serverWarnings c == [ ]
      else
        serverUnit c == null && serverWarnings c != [ ];
    "figcraft-server: package override works" =
      let
        c = eval {
          services.figcraft-server = {
            enable = true;
            package = fakeServerPkg;
          };
        };
      in
      c.services.figcraft-server.package.drvPath == fakeServerPkg.drvPath
      && lib.hasInfix (builtins.unsafeDiscardStringContext "${fakeServerPkg}/bin/figcraft-server") (
        builtins.unsafeDiscardStringContext (serverUnit c).serviceConfig.ExecStart
      )
      && serverWarnings c == [ ];
    "figcraft-server: synthetic Darwin (disabled, enabled default, explicit package, explicit null)" =
      let
        disabled = evalDarwin { services.figcraft-server.enable = false; };
        enabledDefault = evalDarwin { services.figcraft-server.enable = true; };
        enabledExplicit = evalDarwin {
          services.figcraft-server = {
            enable = true;
            package = fakeServerPkg;
          };
        };
        enabledNull = evalDarwin {
          services.figcraft-server = {
            enable = true;
            package = null;
          };
        };
      in
      serverUnit disabled == null
      && serverWarnings disabled == [ ]
      && failedAssertions disabled == [ ]
      && fails (serverUnit enabledDefault == null)
      && fails (serverWarnings enabledDefault)
      && serverUnit enabledExplicit != null
      && serverWarnings enabledExplicit == [ ]
      && failedAssertions enabledExplicit == [ ]
      && serverUnit enabledNull == null
      && builtins.any (lib.hasInfix "services.figcraft-server.package is null") (
        serverWarnings enabledNull
      )
      && failedAssertions enabledNull == [ ];
    "figcraft-server: IPv6 loopback brackets listen and keeps loopback IP restriction" =
      let
        c = serverOn {
          services.figcraft-server = {
            enable = true;
            listenAddress = "::1";
            port = 48000;
          };
        };
        svc = (serverUnit c).serviceConfig;
      in
      failedAssertions c == [ ]
      && (serverToml c).listen == "[::1]:48000"
      && svc.IPAddressAllow == "localhost"
      && svc.IPAddressDeny == "any";
    "figcraft-server: non-loopback drops IPAddressAllow/Deny and openFirewall opens TCP port" =
      let
        c = serverOn {
          services.figcraft-server = {
            enable = true;
            listenAddress = "0.0.0.0";
            port = 47910;
            openFirewall = true;
            publicUrl = "wss://figcraft.example.com/";
            settings = {
              trusted_proxy = "127.0.0.1";
              max_files = 500;
            };
            extraArgs = [
              "--log"
              "100% ok"
            ];
          };
        };
        svc = (serverUnit c).serviceConfig;
        toml = serverToml c;
      in
      failedAssertions c == [ ]
      && !(svc ? IPAddressAllow)
      && !(svc ? IPAddressDeny)
      && builtins.elem 47910 c.networking.firewall.allowedTCPPorts
      &&
        toml == {
          listen = "0.0.0.0:47910";
          data = "/var/lib/figcraft-server";
          public_url = "wss://figcraft.example.com/";
          trusted_proxy = "127.0.0.1";
          max_files = 500;
        }
      && lib.hasInfix "100%% ok" svc.ExecStart;
    "figcraft-server: custom dataDir under /var/lib uses DynamicUser; outside /var/lib uses static user and tmpfiles" =
      let
        underVarLib = serverOn {
          services.figcraft-server = {
            enable = true;
            dataDir = "/var/lib/my-figcraft/";
          };
        };
        outside = serverOn {
          services.figcraft-server = {
            enable = true;
            dataDir = "/srv/figcraft";
          };
        };
      in
      failedAssertions underVarLib == [ ]
      && (serverUnit underVarLib).serviceConfig.DynamicUser == true
      && (serverUnit underVarLib).serviceConfig.StateDirectory == "my-figcraft"
      && (serverToml underVarLib).data == "/var/lib/my-figcraft"
      && failedAssertions outside == [ ]
      && !((serverUnit outside).serviceConfig ? DynamicUser)
      && (serverUnit outside).serviceConfig.User == "figcraft-server"
      && (serverUnit outside).serviceConfig.Group == "figcraft-server"
      && (serverUnit outside).serviceConfig.ReadWritePaths == [ "/srv/figcraft" ]
      && outside.users.users.figcraft-server.isSystemUser
      && outside.users.groups ? figcraft-server
      && outside.systemd.tmpfiles.settings."10-figcraft-server"."/srv/figcraft".d.mode == "0700";
    "figcraft-server: backup timer and service configured when enabled" =
      let
        c = serverOn {
          services.figcraft-server = {
            enable = true;
            backup = {
              enable = true;
              directory = "/var/backups/custom-figcraft";
              schedule = "daily";
              randomizedDelaySec = "15min";
              keepDays = 14;
            };
          };
        };
      in
      failedAssertions c == [ ]
      && c.systemd.services ? figcraft-backup
      && c.systemd.timers ? figcraft-backup
      && c.systemd.timers.figcraft-backup.timerConfig.OnCalendar == "daily"
      && c.systemd.timers.figcraft-backup.timerConfig.RandomizedDelaySec == "15min"
      && c.systemd.timers.figcraft-backup.timerConfig.Persistent == true
      && lib.hasInfix "/var/backups/custom-figcraft" c.systemd.services.figcraft-backup.script
      && lib.hasInfix "-mtime +14" c.systemd.services.figcraft-backup.script;
    "figcraft-server: unavailable (real marker) and null package warn and leave service off" =
      serverUnit serverGoneCfg == null
      && !(serverGoneCfg.environment.etc ? "figcraft-server/server.toml")
      && !(builtins.elem 47900 serverGoneCfg.networking.firewall.allowedTCPPorts)
      && !(serverGoneCfg.systemd.services ? figcraft-backup)
      && !(serverGoneCfg.systemd.timers ? figcraft-backup)
      && builtins.any (lib.hasInfix "upstream deleted its release files") (serverWarnings serverGoneCfg)
      && serverUnit serverNullCfg == null
      && !(serverNullCfg.environment.etc ? "figcraft-server/server.toml")
      && !(builtins.elem 47900 serverNullCfg.networking.firewall.allowedTCPPorts)
      && !(serverNullCfg.systemd.services ? figcraft-backup)
      && !(serverNullCfg.systemd.timers ? figcraft-backup)
      && builtins.any (lib.hasInfix "services.figcraft-server.package is null") (
        serverWarnings serverNullCfg
      );
    "figcraft-server: standalone nixosModules.figcraft-server works and dual imports deduplicate" =
      let
        standalone = evalWith self.nixosModules.figcraft-server {
          services.figcraft-server = {
            enable = true;
            package = fakeServerPkg;
          };
        };
        bothServer =
          (import "${nixosPath}/nixos/lib/eval-config.nix" {
            inherit system;
            modules = [
              self.nixosModules.default
              self.nixosModules.figcraft-server
              base
              {
                programs.artcraft.enable = true;
                services.figcraft-server = {
                  enable = true;
                  package = fakeServerPkg;
                };
              }
            ];
          }).config;
        bothArtcraft =
          (import "${nixosPath}/nixos/lib/eval-config.nix" {
            inherit system;
            modules = [
              self.nixosModules.default
              self.nixosModules.artcraft
              base
              {
                programs.artcraft.enable = true;
                services.figcraft-server = {
                  enable = true;
                  package = fakeServerPkg;
                };
              }
            ];
          }).config;
      in
      serverUnit standalone != null
      && serverUnit bothServer != null
      && bothServer.programs.artcraft.enable
      && failedAssertions bothServer == [ ]
      && serverUnit bothArtcraft != null
      && bothArtcraft.programs.artcraft.enable
      && failedAssertions bothArtcraft == [ ];
    "figcraft-server: invalid settings and paths trigger assertions" =
      let
        hasErr = cfg: needle: builtins.any (lib.hasInfix needle) (failedAssertions (serverOn cfg));
      in
      hasErr {
        services.figcraft-server = {
          enable = true;
          settings.listen = "0.0.0.0:1234";
        };
      } "settings.listen"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          settings.data = "/tmp/x";
        };
      } "settings.data"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          publicUrl = "wss://a.example/";
          settings.public_url = "wss://b.example/";
        };
      } "settings.public_url"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          listenAddress = "127.0.0.1:47900";
        };
      } "without a port"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          listenAddress = "[::1]:47900";
        };
      } "without a port"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "figcraft-data";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib/private";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib/private/figcraft-server";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib/figcraft server";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib/figcraft:prod";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/var/lib/figcraft-%H";
        };
      } "dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/home/figcraft";
        };
      } "ProtectHome"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          dataDir = "/root/figcraft";
        };
      } "ProtectHome"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          backup = {
            enable = true;
            directory = "relative/path";
          };
        };
      } "backup.directory"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          backup = {
            enable = true;
            directory = "/var/lib/figcraft-server/backups";
          };
        };
      } "inside services.figcraft-server.dataDir"
      && hasErr {
        services.figcraft-server = {
          enable = true;
          backup = {
            enable = true;
            directory = "/var/lib/figcraft-server";
          };
        };
      } "inside services.figcraft-server.dataDir";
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
