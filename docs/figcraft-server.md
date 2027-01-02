# FigCraft server: `services.figcraft-server`

`artcraft-nix.nixosModules.default` also provides `services.figcraft-server`
(or import `artcraft-nix.nixosModules.figcraft-server` on its own). It runs
`figcraft-server` as a hardened systemd service, writes
`/etc/figcraft-server/server.toml`, installs `figcraft-server` on `PATH` for
admin commands, and leaves `hardware.graphics` alone:

```nix
{
  imports = [ artcraft-nix.nixosModules.default ];

  services.figcraft-server = {
    enable = true;
    publicUrl = "wss://figcraft.example.com/";
    settings.trusted_proxy = "127.0.0.1";
    backup.enable = true;
  };
}
```

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `enable` | `false` | Run `figcraft-server.service` and write `/etc/figcraft-server/server.toml`. |
| `package` | caller's `pkgs` build of `figcraft-server` | Package to run (defaults to `figcraft-server` built against your `nixpkgs`; set to `artcraft-nix.packages.${pkgs.stdenv.hostPlatform.system}.figcraft-server` for the flake's pinned build, or `null` to leave the service inactive). |
| `listenAddress` | `"127.0.0.1"` | IP address to bind (without a port). Loopback addresses (`127.*`, `::1`) restrict the unit's network access to localhost (`IPAddressAllow=localhost`, `IPAddressDeny=any`). |
| `port` | `47900` | TCP port to listen on. |
| `openFirewall` | `false` | Open `port` (TCP) in the firewall. Leave `false` behind a local reverse proxy. |
| `publicUrl` | `null` | Public WebSocket URL (`public_url` in `server.toml`) for share links behind a reverse proxy. |
| `dataDir` | `"/var/lib/figcraft-server"` | Data directory (`0700`). Paths under `/var/lib/` use systemd `DynamicUser` and `StateDirectory`; paths elsewhere use a dedicated `figcraft-server` system user. |
| `settings` | `{ }` | Extra TOML keys for `/etc/figcraft-server/server.toml` (`trusted_proxy`, `open_publish`, `operator_contact`, `terms_url`, `team_files`, `web_url`, limits; see `figcraft-server --help`). |
| `extraArgs` | `[ ]` | Extra command-line flags passed to `figcraft-server`. |
| `backup.enable` | `false` | Run `figcraft-backup.timer` to stop the server briefly, archive `dataDir` (`0600` tarballs) and start it again. |
| `backup.directory` | `"/var/backups/figcraft-server"` | Folder for `figcraft-YYYY-MM-DD.tar.gz` archives (holds files and the server key: keep it private). |
| `backup.schedule` | `"*-*-* 04:00:00"` | systemd `OnCalendar` schedule for backups. |
| `backup.randomizedDelaySec` | `"30min"` | systemd `RandomizedDelaySec` jitter for backups. |
| `backup.keepDays` | `7` | Delete archives older than this many days (`0` keeps all). |

## Management, TLS and availability

To print the publish address and server key, or run the management commands
(`files`, `links`, `reports`, `block-ip`, `healthcheck`, `check`):

```sh
sudo figcraft-server --config /etc/figcraft-server/server.toml key
```

`figcraft-server` speaks plain `ws://`; put a reverse proxy (such as
`services.caddy` or `services.nginx`) with TLS in front of `127.0.0.1:47900`
for anything outside a trusted network, and set `publicUrl` and
`settings.trusted_proxy = "127.0.0.1"`.

If `figcraft-server`'s release files are marked unavailable upstream, the
module emits a warning and skips the service rather than failing the rebuild
(see [Unavailable packages](updates.md#unavailable-packages)).

When running `figcraft-server` by hand outside the module, it binds
`127.0.0.1:47900` by default and keeps its data in `./figcraft-data` under
the working directory, so pass `--data`.

Back to [README](../README.md#the-nixos-module).
