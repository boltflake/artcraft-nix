# services.figcraft-server, in a NixOS VM: verifies the hardened systemd
# unit starts under DynamicUser, creates its state directory, passes
# config/health checks, serves `ok` on /healthz, backs up cleanly across the
# DynamicUser symlink and restarts, and also works on a non-loopback address
# with openFirewall and a custom dataDir outside /var/lib. Too heavy for
# `checks` (it needs KVM); branch CI runs it on x86_64:
#
#   nix build .#legacyPackages.x86_64-linux.ci.vmTests.figcraftServer
{ self, pkgs }:
let
  inherit (pkgs.stdenv.hostPlatform) system;
  ours = import ../pkgs { inherit pkgs; };
  available = ours ? figcraft-server && !(ours.figcraft-server.meta.unavailable or false);
in
if !available then
  pkgs.runCommand "artcraft-figcraft-server-unavailable" { } ''
    echo "figcraft-server is unavailable on ${system}; skipping VM runtime test"
    touch $out
  ''
else
  pkgs.testers.runNixOSTest {
    name = "artcraft-figcraft-server";
    nodes = {
      defaultServer =
        { ... }:
        {
          imports = [ self.nixosModules.default ];
          services.figcraft-server = {
            enable = true;
            backup.enable = true;
          };
        };
      networkServer =
        { ... }:
        {
          imports = [ self.nixosModules.figcraft-server ];
          services.figcraft-server = {
            enable = true;
            listenAddress = "0.0.0.0";
            port = 47910;
            openFirewall = true;
            dataDir = "/srv/figcraft";
            publicUrl = "wss://figcraft.example.test/";
            settings.max_files = 50;
          };
        };
    };
    testScript = ''
      start_all()

      with subtest("default loopback server with DynamicUser and backup"):
          defaultServer.wait_for_unit("figcraft-server.service")
          defaultServer.wait_for_open_port(47900)
          defaultServer.wait_for_unit("figcraft-backup.timer")

          body = defaultServer.succeed("curl -fsS http://127.0.0.1:47900/healthz").strip()
          assert body == "ok", f"unexpected /healthz body: {body!r}"

          defaultServer.succeed("figcraft-server --config /etc/figcraft-server/server.toml check")
          hc = defaultServer.succeed("figcraft-server --config /etc/figcraft-server/server.toml healthcheck").strip()
          assert hc == "ok", f"unexpected healthcheck output: {hc!r}"

          key_out = defaultServer.succeed("figcraft-server --config /etc/figcraft-server/server.toml key")
          assert "ws://127.0.0.1:47900/?key=" in key_out, key_out

          # StateDirectory under DynamicUser creates /var/lib/figcraft-server -> private/figcraft-server.
          defaultServer.succeed("test -L /var/lib/figcraft-server")
          defaultServer.succeed("test -f /var/lib/figcraft-server/server.key")
          defaultServer.succeed("test -f /var/lib/figcraft-server/server.json")
          assert defaultServer.succeed("stat -Lc %a /var/lib/figcraft-server").strip() == "700"
          assert defaultServer.succeed("stat -Lc %a /var/lib/figcraft-server/server.key").strip() == "600"
          assert defaultServer.succeed("systemctl show -p DynamicUser --value figcraft-server.service").strip() == "yes"

          # Backup stops the service, archives the real state directory contents, and restarts it.
          defaultServer.succeed("systemctl start figcraft-backup.service")
          defaultServer.wait_for_unit("figcraft-server.service")
          defaultServer.wait_for_open_port(47900)
          archive = defaultServer.succeed("find /var/backups/figcraft-server -maxdepth 1 -name 'figcraft-*.tar.gz'").strip()
          assert archive, "no backup archive created"
          assert defaultServer.succeed(f"stat -c %a {archive}").strip() == "600"
          contents = defaultServer.succeed(f"tar -tzf {archive}")
          assert "./server.key" in contents.splitlines(), contents
          assert defaultServer.succeed("curl -fsS http://127.0.0.1:47900/healthz").strip() == "ok"

      with subtest("non-loopback server with openFirewall and custom dataDir outside /var/lib"):
          networkServer.wait_for_unit("figcraft-server.service")
          networkServer.wait_for_open_port(47910)

          networkServer.succeed("test -d /srv/figcraft && test ! -L /srv/figcraft")
          networkServer.succeed("test -f /srv/figcraft/server.key")
          assert networkServer.succeed("stat -c %a /srv/figcraft").strip() == "700"
          assert networkServer.succeed("systemctl show -p User --value figcraft-server.service").strip() == "figcraft-server"

          key_out = networkServer.succeed("figcraft-server --config /etc/figcraft-server/server.toml key")
          assert (
              "wss://figcraft.example.test/?key=" in key_out
              or "wss://figcraft.example.test:443/?key=" in key_out
          ), key_out

          # Reachable from another node over the network (IPAddressDeny not set and firewall opened).
          remote_body = defaultServer.succeed("curl -4 -fsS --max-time 10 http://networkServer:47910/healthz").strip()
          assert remote_body == "ok", f"unexpected remote /healthz body: {remote_body!r}"
    '';
  }
