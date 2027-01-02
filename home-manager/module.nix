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
  options,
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
    names
    ours
    chosen
    isUnavailable
    unavailableWarnings
    fontSet
    droppedUnfreeWarnings
    folderOf
    roleFontDirsOf
    ;

  availableNames = builtins.filter (n: !isUnavailable n) chosen;

  # Home Manager's nixGL integration: 25.11+ puts it under
  # `targets.genericLinux.nixGL.packages`; 25.05 used top-level `nixGL.packages`.
  # When `packages` is null, `config.lib.nixGL.wrap` is an identity function,
  # so check both the helper and the packages option before wrapping.
  nixGLWrap = config.lib.nixGL.wrap or null;
  nixGLPackagesOpt =
    if options ? targets.genericLinux.nixGL.packages then
      "targets.genericLinux.nixGL.packages"
    else if options ? nixGL.packages then
      "nixGL.packages"
    else
      null;
  nixGLPackages =
    if nixGLPackagesOpt == "targets.genericLinux.nixGL.packages" then
      config.targets.genericLinux.nixGL.packages
    else if nixGLPackagesOpt == "nixGL.packages" then
      config.nixGL.packages
    else
      null;
  nixGLConfigured = nixGLWrap != null && nixGLPackages != null;

  nixGLWarning = lib.optional (!nixGLConfigured) (
    if nixGLWrap == null || nixGLPackagesOpt == null then
      "programs.artcraft.nixGL.enable is true, but Home Manager's `config.lib.nixGL.wrap` isn't available; desktop apps and Studio are installed unwrapped. Use Home Manager 25.11+ and set `targets.genericLinux.nixGL.packages`."
    else
      "programs.artcraft.nixGL.enable is true, but `${nixGLPackagesOpt}` is null; desktop apps and Studio are installed unwrapped. Set `${nixGLPackagesOpt}` (for example `inputs.nixgl.packages`) to wrap them."
  );

  # Wrap only desktop apps and Studio; leave headless companions and doctor
  # unwrapped.
  maybeWrap =
    n: p:
    if cfg.nixGL.enable && nixGLConfigured && builtins.elem n names.desktop then nixGLWrap p else p;
  installedPackages = map (n: maybeWrap n ours.${n}) availableNames;

  # Verified `<app>-cli mcp` flag support for each Craft App:
  # - roots: "required" (refuses headless start without read/write roots),
  #          "optional" (accepts --automation-read-root / --automation-write-root),
  #          "unsupported" (rejects root flags).
  # - headless: whether the CLI accepts `--headless` alongside `mcp`.
  # - extraArgs: additional default flags (e.g. craft-anything's `--restricted`
  #              to block unprompted `engines_install` calls).
  mcpSpecs = {
    anicraft = {
      roots = "required";
      headless = true;
    };
    cadcraft = {
      roots = "optional";
      headless = true;
    };
    craft-anything = {
      roots = "required";
      headless = false;
      extraArgs = [ "--restricted" ];
    };
    deckcraft = {
      roots = "optional";
      headless = true;
    };
    designcraft = {
      roots = "required";
      headless = true;
    };
    effectcraft = {
      roots = "optional";
      headless = true;
    };
    figcraft = {
      roots = "required";
      headless = true;
    };
    filmcraft = {
      roots = "unsupported";
      headless = false;
    };
    gridcraft = {
      roots = "unsupported";
      headless = false;
    };
    lightcraft = {
      roots = "unsupported";
      headless = true;
    };
    materialcraft = {
      roots = "optional";
      headless = true;
    };
    pdfcraft = {
      roots = "optional";
      headless = false;
    };
    photocraft = {
      roots = "required";
      headless = true;
    };
    soundcraft = {
      roots = "optional";
      headless = false;
    };
    stencilcraft = {
      roots = "unsupported";
      headless = false;
    };
    texturecraft = {
      roots = "required";
      headless = true;
    };
    vectorcraft = {
      roots = "optional";
      headless = true;
    };
    wordcraft = {
      roots = "required";
      headless = true;
    };
  };

  # Use the original (unwrapped) packages for MCP servers so nixGL never wraps
  # MCP stdio. Skip packages without `<app>-cli mcp` (`artcraft-studio`,
  # `figcraft-server`). When desktop `pdfcraft` isn't selected, fall back to
  # standalone `pdfcraft-cli` under the single `pdfcraft` server name.
  mcpSources =
    builtins.listToAttrs (
      map (n: {
        name = n;
        value = {
          pkg = ours.${n};
          cli = "${n}-cli";
          spec = mcpSpecs.${n};
        };
      }) (builtins.filter (n: mcpSpecs ? ${n}) availableNames)
    )
    //
      lib.optionalAttrs
        (!(builtins.elem "pdfcraft" availableNames) && builtins.elem "pdfcraft-cli" availableNames)
        {
          pdfcraft = {
            pkg = ours.pdfcraft-cli;
            cli = "pdfcraft-cli";
            spec = mcpSpecs.pdfcraft;
          };
        };

  mcpArgsFor =
    spec:
    [ "mcp" ]
    ++ lib.optional spec.headless "--headless"
    ++ (spec.extraArgs or [ ])
    ++ lib.optionals (spec.roots != "unsupported" && cfg.mcp.root != null) [
      "--automation-read-root"
      cfg.mcp.root
      "--automation-write-root"
      cfg.mcp.root
    ];

  hasMcpModule = options ? programs.mcp.enable && options ? programs.mcp.servers;
  mcpRootRequired = builtins.sort (a: b: a < b) (
    builtins.attrNames (lib.filterAttrs (_: s: s.spec.roots == "required") mcpSources)
  );
  mcpUnscoped = builtins.sort (a: b: a < b) (
    builtins.attrNames (lib.filterAttrs (_: s: s.spec.roots == "unsupported") mcpSources)
  );

  mcpAssertions = [
    {
      assertion = hasMcpModule;
      message = "programs.artcraft.mcp.enable requires Home Manager's `programs.mcp` module (Home Manager 25.11 or newer).";
    }
  ]
  ++ lib.optionals hasMcpModule [
    {
      assertion = cfg.mcp.root == null || lib.hasPrefix "/" cfg.mcp.root;
      message = "programs.artcraft.mcp.root must be an absolute path starting with `/` (got ${builtins.toJSON cfg.mcp.root}); `~` is not expanded by MCP clients.";
    }
    {
      assertion = cfg.mcp.root != null || mcpRootRequired == [ ];
      message =
        "programs.artcraft.mcp.root must be set when registering MCP servers for "
        + "${lib.concatStringsSep ", " mcpRootRequired}: these servers refuse to start without "
        + "`--automation-read-root` and `--automation-write-root`. Set `programs.artcraft.mcp.root` "
        + "to an existing directory you want agents to access.";
    }
  ];

  mcpWarnings =
    lib.optional (cfg.mcp.root != null && mcpUnscoped != [ ]) (
      "programs.artcraft.mcp: ${lib.concatStringsSep ", " mcpUnscoped} "
      + "${if builtins.length mcpUnscoped == 1 then "does" else "do"} not support "
      + "`--automation-read-root` / `--automation-write-root`, so `programs.artcraft.mcp.root` "
      + "does not restrict ${if builtins.length mcpUnscoped == 1 then "its" else "their"} file access."
    )
    ++ lib.optional (hasMcpModule && mcpSources != { } && !config.programs.mcp.enable) (
      "programs.artcraft.mcp.enable is true, but `programs.mcp.enable` is false; "
      + "registered ArtCraft MCP servers in `programs.mcp.servers` will not be written or wired into clients."
    );

  folderPackages = fontSet.passthru.packages;
  folder = folderOf "artcraft-nix-font-folder-artcraft" folderPackages;
  roleFontDirs = roleFontDirsOf folderPackages;
in
{
  _file = ./module.nix;

  options.programs.artcraft =
    common.commonOptions {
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
    }
    // {
      nixGL = {
        enable = lib.mkEnableOption ''
          wrapping desktop apps and Studio with Home Manager's
          `config.lib.nixGL.wrap` for non-NixOS Linux (requires setting
          `targets.genericLinux.nixGL.packages`; headless companions and
          `artcraft-nix doctor` stay unwrapped)
        '';
      };

      mcp = {
        enable = lib.mkEnableOption ''
          registering each selected Craft App's `<app>-cli mcp` server in Home
          Manager's `programs.mcp.servers` (requires Home Manager 25.11+; skips
          `artcraft-studio` and `figcraft-server`, and falls back to
          `pdfcraft-cli` when desktop `pdfcraft` isn't selected)
        '';

        root = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          example = "/home/alice/artcraft";
          description = ''
            Absolute path passed to `--automation-read-root` and
            `--automation-write-root` for Craft App MCP servers that support
            filesystem roots (must exist at runtime; `~` is not expanded).
            Required when any root-requiring app (`anicraft`, `craft-anything`,
            `designcraft`, `figcraft`, `photocraft`, `texturecraft`, `wordcraft`)
            is selected. `filmcraft`, `gridcraft`, `lightcraft` and `stencilcraft`
            do not accept root flags and are not restricted by this path.
          '';
        };
      };
    };

  config = lib.mkMerge (
    [
      (lib.mkIf cfg.enable {
        home.packages = installedPackages ++ [ ours.doctor ];
        warnings = unavailableWarnings ++ lib.optionals cfg.nixGL.enable nixGLWarning;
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
    ]
    ++ lib.optional (options ? assertions) (
      lib.mkIf (cfg.enable && cfg.mcp.enable) {
        assertions = mcpAssertions;
      }
    )
    ++ lib.optional hasMcpModule (
      lib.mkIf (cfg.enable && cfg.mcp.enable) {
        programs.mcp = {
          enable = lib.mkIf (mcpSources != { }) (lib.mkDefault true);
          servers = lib.mapAttrs (_: src: {
            command = lib.mkDefault (lib.getExe' src.pkg src.cli);
            args = lib.mkDefault (mcpArgsFor src.spec);
          }) mcpSources;
        };
        warnings = mcpWarnings;
      }
    )
  );
}
