# services.figcraft-server for NixOS (exported as nixosModules.figcraft-server
# and included in nixosModules.default / nixosModules.artcraft).
#
#   packages: this flake's own packages, by system
#   stable:   the NixOS-stable set (legacyPackages.<system>.stable), by system
{
  packages,
  stable ? { },
}:
{
  _file = ./figcraft-server.nix;
  key = ./figcraft-server.nix;

  imports = [
    (
      {
        config,
        lib,
        pkgs,
        utils,
        ...
      }:
      let
        cfg = config.services.figcraft-server;
        inherit (pkgs.stdenv.hostPlatform) system;

        ours =
          (if cfg.nixpkgs == "stable" then stable else packages).${system}
            or (throw "services.figcraft-server: artcraft-nix supports Linux only (x86_64 and aarch64), not ${system}");

        isUnavailable = cfg.package == null || (cfg.package.meta.unavailable or false);
        active = cfg.enable && !isUnavailable;

        unavailableReason =
          if cfg.package == null then
            if !(ours ? figcraft-server) then
              "it isn't in the ${cfg.nixpkgs} set yet"
            else
              "services.figcraft-server.package is null"
          else
            "upstream deleted its release files (${
              cfg.package.passthru.unavailable.since or "recently"
            }); see the artcraft-nix status page";

        # Canonicalize duplicate/trailing slashes for path checks and StateDirectory.
        normalizePath =
          p:
          let
            parts = builtins.filter (s: s != "") (lib.splitString "/" p);
          in
          "/" + lib.concatStringsSep "/" parts;

        hasDotSegment =
          p:
          let
            segs = lib.splitString "/" p;
          in
          lib.elem ".." segs || lib.elem "." segs;

        hasNewline = s: lib.hasInfix "\n" s || lib.hasInfix "\r" s;
        hasWhitespace =
          s:
          lib.any (c: lib.hasInfix c s) [
            " "
            "\t"
            "\n"
            "\r"
          ];
        inProtectedHome =
          p:
          lib.any (base: p == base || lib.hasPrefix "${base}/" p) [
            "/home"
            "/root"
            "/run/user"
          ];

        dataDir = normalizePath cfg.dataDir;
        backupDir = normalizePath cfg.backup.directory;

        # Under /var/lib/ (excluding /var/lib/private itself), systemd manages
        # ownership automatically via DynamicUser + StateDirectory. Elsewhere,
        # use a dedicated static system user and tmpfiles so the directory stays
        # writable across restarts.
        relStateDir = lib.removePrefix "/var/lib/" dataDir;
        useDynamicUser =
          lib.hasPrefix "/var/lib/" dataDir
          && relStateDir != ""
          && relStateDir != "private"
          && !(lib.hasPrefix "private/" relStateDir);

        rawAddr = lib.removeSuffix "]" (lib.removePrefix "[" cfg.listenAddress);
        colonParts = lib.splitString ":" rawAddr;
        isIpv6 = lib.length colonParts >= 3;
        listenAddr =
          if isIpv6 then "[${rawAddr}]:${toString cfg.port}" else "${rawAddr}:${toString cfg.port}";
        isLoopback = rawAddr == "::1" || rawAddr == "0:0:0:0:0:0:0:1" || lib.hasPrefix "127." rawAddr;

        tomlFormat = pkgs.formats.toml { };
        finalSettings =
          cfg.settings
          // {
            listen = listenAddr;
            data = dataDir;
          }
          // lib.optionalAttrs (cfg.publicUrl != null) {
            public_url = cfg.publicUrl;
          };
        configFile = tomlFormat.generate "figcraft-server.toml" finalSettings;
      in
      {
        options.services.figcraft-server = {
          enable = lib.mkEnableOption "FigCraft's headless collaboration server (`figcraft-server`)";

          package = lib.mkOption {
            type = lib.types.nullOr lib.types.package;
            default = ours.figcraft-server or null;
            defaultText = lib.literalExpression "packages.<system>.figcraft-server";
            description = ''
              The `figcraft-server` package to run. Defaults to this flake's
              `figcraft-server` package from the selected `nixpkgs` set.
            '';
          };

          nixpkgs = lib.mkOption {
            type = lib.types.enum [
              "unstable"
              "stable"
            ];
            default = "unstable";
            description = ''
              Whose libraries `figcraft-server` loads when `package` is left at
              its default: `"unstable"` (this flake's nixos-unstable, the
              default) or `"stable"` (the NixOS release this flake tests).
              Ignored when `package` is set explicitly.
            '';
          };

          listenAddress = lib.mkOption {
            type = lib.types.str;
            default = "127.0.0.1";
            example = "0.0.0.0";
            description = ''
              IP address `figcraft-server` binds to (without a port; set `port`
              separately). Defaults to `"127.0.0.1"` for use behind a reverse
              proxy. When set to a loopback address (`127.*` or `::1`), systemd
              restricts the unit's network access to loopback
              (`IPAddressAllow=localhost`, `IPAddressDeny=any`).
            '';
          };

          port = lib.mkOption {
            type = lib.types.port;
            default = 47900;
            description = "TCP port `figcraft-server` listens on.";
          };

          openFirewall = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = ''
              Open `port` (TCP) in the NixOS firewall. Leave `false` when
              `figcraft-server` listens on loopback behind a reverse proxy.
            '';
          };

          publicUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            example = "wss://figcraft.example.com/";
            description = ''
              Public WebSocket URL written as `public_url` in `server.toml` so
              share links and publish addresses name your reverse proxy.
            '';
          };

          dataDir = lib.mkOption {
            type = lib.types.str;
            default = "/var/lib/figcraft-server";
            description = ''
              Directory where `figcraft-server` stores its server key, files,
              links, plugin directory and reports. Paths under `/var/lib/` use
              systemd `DynamicUser` and `StateDirectory`; paths elsewhere use a
              dedicated static `figcraft-server` system user.
            '';
          };

          settings = lib.mkOption {
            inherit (tomlFormat) type;
            default = { };
            example = lib.literalExpression ''
              {
                trusted_proxy = "127.0.0.1";
                max_files = 1000;
                max_file_mb = 64;
              }
            '';
            description = ''
              Additional TOML keys written to `/etc/figcraft-server/server.toml`
              (see `figcraft-server --help` for supported keys). Do not set
              `listen` or `data` here; use `listenAddress`, `port` and
              `dataDir` instead.
            '';
          };

          extraArgs = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [ ];
            example = [
              "--public-url"
              "wss://figcraft.example.com/"
            ];
            description = "Additional command-line arguments passed to `figcraft-server`.";
          };

          backup = {
            enable = lib.mkEnableOption "scheduled backups of `figcraft-server`'s data directory";

            directory = lib.mkOption {
              type = lib.types.str;
              default = "/var/backups/figcraft-server";
              description = ''
                Directory where root-only (`0600`) backup tarballs
                (`figcraft-YYYY-MM-DD.tar.gz`) are written. Archives contain
                every stored file and the server key: keep them private.
              '';
            };

            schedule = lib.mkOption {
              type = lib.types.str;
              default = "*-*-* 04:00:00";
              description = "systemd `OnCalendar` schedule for `figcraft-backup.timer`.";
            };

            randomizedDelaySec = lib.mkOption {
              type = lib.types.str;
              default = "30min";
              description = "systemd `RandomizedDelaySec` jitter for `figcraft-backup.timer`.";
            };

            keepDays = lib.mkOption {
              type = lib.types.ints.unsigned;
              default = 7;
              description = ''
                Delete backup archives older than this many days (`find -mtime +N`).
                Set to `0` to keep all archives.
              '';
            };
          };
        };

        config = lib.mkMerge [
          (lib.mkIf cfg.enable {
            assertions = [
              {
                assertion = cfg.listenAddress != "";
                message = "services.figcraft-server.listenAddress must not be empty.";
              }
              {
                assertion = !(hasWhitespace cfg.listenAddress);
                message = "services.figcraft-server.listenAddress must not contain whitespace.";
              }
              {
                assertion =
                  lib.length colonParts != 2
                  && !(lib.hasInfix "[" rawAddr)
                  && !(lib.hasInfix "]" rawAddr)
                  && (lib.hasPrefix "[" cfg.listenAddress == lib.hasSuffix "]" cfg.listenAddress);
                message = "services.figcraft-server.listenAddress must be an IP address without a port; set services.figcraft-server.port instead.";
              }
              {
                assertion =
                  lib.hasPrefix "/" cfg.dataDir
                  && dataDir != "/"
                  && dataDir != "/var/lib"
                  && dataDir != "/var/lib/private"
                  && !(lib.hasPrefix "/var/lib/private/" dataDir)
                  && !(hasDotSegment cfg.dataDir)
                  && !(hasWhitespace cfg.dataDir)
                  && !(lib.hasInfix ":" cfg.dataDir)
                  && !(lib.hasInfix "%" cfg.dataDir);
                message = "services.figcraft-server.dataDir must be an absolute path (not '/', '/var/lib', or under '/var/lib/private') without '.', '..', whitespace, ':' or '%'.";
              }
              {
                assertion = !(inProtectedHome dataDir);
                message = "services.figcraft-server.dataDir must not be under /home, /root, or /run/user (inaccessible with ProtectHome=true).";
              }
              {
                assertion = !(cfg.settings ? listen);
                message = "Set services.figcraft-server.listenAddress and services.figcraft-server.port instead of services.figcraft-server.settings.listen.";
              }
              {
                assertion = !(cfg.settings ? data);
                message = "Set services.figcraft-server.dataDir instead of services.figcraft-server.settings.data.";
              }
              {
                assertion = !(cfg.publicUrl != null && cfg.settings ? public_url);
                message = "Set either services.figcraft-server.publicUrl or services.figcraft-server.settings.public_url, not both.";
              }
              {
                assertion =
                  !cfg.backup.enable
                  || (
                    lib.hasPrefix "/" cfg.backup.directory
                    && backupDir != "/"
                    && !(hasDotSegment cfg.backup.directory)
                    && !(hasNewline cfg.backup.directory)
                  );
                message = "services.figcraft-server.backup.directory must be an absolute path (not '/') without '.' or '..' segments or newlines.";
              }
              {
                assertion =
                  !cfg.backup.enable || (backupDir != dataDir && !(lib.hasPrefix "${dataDir}/" backupDir));
                message = "services.figcraft-server.backup.directory must not be equal to or inside services.figcraft-server.dataDir.";
              }
            ];

            warnings = lib.optional isUnavailable "services.figcraft-server: figcraft-server isn't installed: ${unavailableReason}.";
          })

          (lib.mkIf active (
            lib.mkMerge [
              {
                environment.systemPackages = [ cfg.package ];
                environment.etc."figcraft-server/server.toml".source = configFile;

                networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];

                systemd.services.figcraft-server = {
                  description = "FigCraft collaboration server";
                  documentation = [ "https://github.com/storytold/figcraft/blob/main/docs/server.md" ];
                  wants = [ "network-online.target" ];
                  after = [ "network-online.target" ];
                  wantedBy = [ "multi-user.target" ];
                  restartTriggers = [ configFile ];

                  serviceConfig = {
                    Type = "simple";
                    ExecStart = utils.escapeSystemdExecArgs (
                      [
                        (lib.getExe cfg.package)
                        "--config"
                        "/etc/figcraft-server/server.toml"
                      ]
                      ++ cfg.extraArgs
                    );
                    KillSignal = "SIGTERM";
                    TimeoutStopSec = 30;
                    Restart = "on-failure";
                    RestartSec = 2;
                    LimitNOFILE = lib.mkDefault 4096;
                    UMask = "0077";
                    MemoryHigh = lib.mkDefault "60%";
                    MemoryMax = lib.mkDefault "75%";

                    # Only restrict to loopback when listening on loopback.
                    IPAddressAllow = lib.mkIf isLoopback (lib.mkDefault "localhost");
                    IPAddressDeny = lib.mkIf isLoopback (lib.mkDefault "any");

                    # Hardening matching upstream's figcraft-server.service.
                    NoNewPrivileges = true;
                    ProtectSystem = "strict";
                    ProtectHome = true;
                    PrivateTmp = true;
                    PrivateDevices = true;
                    ProtectKernelTunables = true;
                    ProtectKernelModules = true;
                    ProtectKernelLogs = true;
                    ProtectControlGroups = true;
                    ProtectClock = true;
                    ProtectHostname = true;
                    ProtectProc = "invisible";
                    ProcSubset = "pid";
                    CapabilityBoundingSet = "";
                    AmbientCapabilities = "";
                    RestrictAddressFamilies = [
                      "AF_INET"
                      "AF_INET6"
                      "AF_UNIX"
                    ];
                    RestrictNamespaces = true;
                    RestrictRealtime = true;
                    RestrictSUIDSGID = true;
                    LockPersonality = true;
                    MemoryDenyWriteExecute = true;
                    RemoveIPC = true;
                    SystemCallArchitectures = "native";
                    SystemCallFilter = [
                      "@system-service"
                      "~@privileged"
                    ];
                    SystemCallErrorNumber = "EPERM";
                  }
                  // (
                    if useDynamicUser then
                      {
                        DynamicUser = true;
                        StateDirectory = relStateDir;
                        StateDirectoryMode = "0700";
                      }
                    else
                      {
                        User = "figcraft-server";
                        Group = "figcraft-server";
                        ReadWritePaths = [ dataDir ];
                      }
                  );
                };
              }

              (lib.mkIf (!useDynamicUser) {
                users.users.figcraft-server = {
                  isSystemUser = true;
                  group = "figcraft-server";
                  home = dataDir;
                };
                users.groups.figcraft-server = { };
                systemd.tmpfiles.settings."10-figcraft-server".${dataDir}.d = {
                  user = "figcraft-server";
                  group = "figcraft-server";
                  mode = "0700";
                };
              })

              (lib.mkIf cfg.backup.enable {
                systemd.services.figcraft-backup = {
                  description = "Back up figcraft-server's data directory";
                  after = [ "figcraft-server.service" ];
                  path = [
                    pkgs.coreutils
                    pkgs.gnutar
                    pkgs.gzip
                    pkgs.findutils
                    pkgs.gawk
                    config.systemd.package
                  ];
                  serviceConfig = {
                    Type = "oneshot";
                    Nice = 10;
                    IOSchedulingClass = "idle";
                    UMask = "0077";
                  };
                  script = ''
                    set -euo pipefail
                    dir=${lib.escapeShellArg backupDir}
                    data_dir=${lib.escapeShellArg dataDir}
                    if [ ! -e "$data_dir" ]; then
                      echo "figcraft-backup: data directory $data_dir does not exist" >&2
                      exit 1
                    fi
                    src=$(readlink -f -- "$data_dir")
                    if [ ! -d "$src" ]; then
                      echo "figcraft-backup: $data_dir ($src) is not a directory" >&2
                      exit 1
                    fi
                    real_dir=$(readlink -m -- "$dir")
                    case "$real_dir" in
                      "$src"|"$src"/*)
                        echo "figcraft-backup: backup directory $dir ($real_dir) must not be inside data directory $data_dir ($src)" >&2
                        exit 1
                        ;;
                    esac
                    install -d -m 700 -- "$dir"
                    need=$(du -sk -- "$src" | cut -f1)
                    free=$(df -Pk -- "$dir" | awk 'NR==2 {print $4}')
                    ${lib.optionalString (cfg.backup.keepDays > 0) ''
                      if [ "$free" -lt $((need * 2)) ]; then
                        find "$dir" -maxdepth 1 -type f -name 'figcraft-*.tar.gz' -mtime +${toString cfg.backup.keepDays} -delete
                        free=$(df -Pk -- "$dir" | awk 'NR==2 {print $4}')
                      fi
                    ''}
                    if [ "$free" -lt $((need * 2)) ]; then
                      echo "figcraft-backup: not enough free space ($free KiB free, $need KiB of data)" >&2
                      exit 1
                    fi
                    tmp=$(mktemp "$dir/.figcraft-backup.XXXXXX.tar.gz")
                    was_active=0
                    cleanup() {
                      rm -f -- "$tmp" || true
                      if [ "$was_active" -eq 1 ]; then
                        systemctl start figcraft-server.service
                      fi
                    }
                    trap cleanup EXIT
                    state=$(systemctl show -p ActiveState --value figcraft-server.service || true)
                    case "$state" in
                      active|reloading|activating)
                        was_active=1
                        systemctl stop figcraft-server.service
                        ;;
                      deactivating)
                        systemctl stop figcraft-server.service
                        ;;
                    esac
                    out="$dir/figcraft-$(date +%F).tar.gz"
                    tar -C "$src" -czf "$tmp" .
                    chmod 600 -- "$tmp"
                    mv -f -- "$tmp" "$out"
                    if [ "$was_active" -eq 1 ]; then
                      was_active=0
                      systemctl start figcraft-server.service
                    fi
                    ${lib.optionalString (cfg.backup.keepDays > 0) ''
                      find "$dir" -maxdepth 1 -type f -name 'figcraft-*.tar.gz' -mtime +${toString cfg.backup.keepDays} -delete
                    ''}
                  '';
                };

                systemd.timers.figcraft-backup = {
                  description = "Scheduled backup of figcraft-server's data directory";
                  wantedBy = [ "timers.target" ];
                  timerConfig = {
                    OnCalendar = cfg.backup.schedule;
                    RandomizedDelaySec = cfg.backup.randomizedDelaySec;
                    Persistent = true;
                  };
                };
              })
            ]
          ))
        ];
      }
    )
  ];
}
