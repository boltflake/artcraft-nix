{
  description = "Every ArtCraft app for NixOS, updated minutes after each upstream release";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = lib.genAttrs systems;
      # Not supported: `nix run` there says so (lib/unsupported.nix).
      otherSystems = [
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      names = import ./lib/packages.nix;

      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          # Nothing from the user's nixpkgs config (default.nix is impure).
          overlays = [ ];
          config = { };
        };

      packageChecks =
        pkgs: packages:
        lib.filterAttrs (_: lib.isDerivation) (
          pkgs.callPackage ./lib/package-checks.nix { inherit packages; }
        );
    in
    {
      # Every package under pkgs.artcraft-nix; the apps also at the top level,
      # but never over a different nixpkgs program of the same name
      # (lib/overlay.nix). `default` is a flake-output convention, not a
      # package name.
      overlays.default =
        final: prev:
        let
          ours = removeAttrs (import ./pkgs { pkgs = final; }) [ "default" ];
          rules = import ./lib/overlay.nix;
          topLevel = builtins.filter (
            name: !(prev ? ${name}) || builtins.elem name rules.sameAsNixpkgs
          ) rules.candidates;
        in
        {
          artcraft-nix = ours;
        }
        # Names from the pin files alone: the final set's names can't depend
        # on evaluating it.
        // lib.genAttrs (builtins.filter (
          n: builtins.pathExists (./versions + "/${names.repoOf.${n}}.json")
        ) topLevel) (n: ours.${n});

      packages =
        forAllSystems (system: import ./pkgs { pkgs = pkgsFor system; })
        // lib.genAttrs otherSystems (system: {
          default = import ./lib/unsupported.nix system;
        });

      # Runnable apps per package (`nix run .#<app>`), every Craft App's `-cli`
      # (`nix run .#<app>-cli`), and `default` which lists them and exits 1.
      apps = forAllSystems (
        system:
        import ./lib/apps.nix {
          inherit lib;
          pkgs = pkgsFor system;
          packages = self.packages.${system};
        }
      );

      nixosModules = rec {
        figcraft-server = import ./nixos/figcraft-server.nix;
        artcraft = {
          key = "artcraft-nix.nixosModules.artcraft";
          imports = [
            {
              key = "artcraft-nix.nixosModules.programs-artcraft";
              imports = [
                (import ./nixos/module.nix)
              ];
            }
            figcraft-server
          ];
        };
        default = artcraft;
      };

      homeManagerModules = rec {
        artcraft = import ./home-manager/module.nix;
        default = artcraft;
      };

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        packageChecks pkgs self.packages.${system}
        // lib.filterAttrs (_: lib.isDerivation) (
          pkgs.callPackage ./lib/checks.nix {
            inherit self;
            packages = self.packages.${system};
          }
        )
      );

      # `nix flake init -t github:boltflake/artcraft-nix`: a NixOS flake with
      # the module (templates/default; checked by `template`).
      templates.default = {
        path = ./templates/default;
        description = "A NixOS system with the ArtCraft apps from artcraft-nix";
        welcomeText = ''
          Wrote flake.nix: a NixOS system with the ArtCraft apps. It imports
          your ./configuration.nix. Check its nixpkgs line (see the comment
          there), then run:

          ```
          sudo nixos-rebuild switch --flake /etc/nixos#nixos
          ```
        '';
      };

      legacyPackages = forAllSystems (system: {
        # Internal, for CI only, one level down so `nix search` ignores them.
        ci = {
          # Too heavy for `checks` (it needs KVM): the hosts file through
          # glibc and systemd-resolved (lib/vm-test.nix).
          vmTests.resolver = import ./lib/vm-test.nix {
            inherit self;
            pkgs = pkgsFor system;
          };
          # The unfree fonts' families (lib/font-catalogue.nix): apart from
          # `checks`, so no update run waits on sourceforge or Microsoft.
          fontsUnfree =
            (import nixpkgs {
              inherit system;
              overlays = [ ];
              config.allowUnfree = true;
            }).callPackage
              ./lib/font-catalogue.nix
              {
                name = "fonts-unfree";
                groups = [ "office" ];
                unfree = true;
              };
          # The font folder, in a VM: WordCraft finds a font through it
          # (lib/vm-fonts.nix). KVM, like the resolver.
          vmTests.fonts = import ./lib/vm-fonts.nix {
            inherit self;
            pkgs = pkgsFor system;
          };
          # services.figcraft-server, in a VM: starts under systemd hardening,
          # answers /healthz and backs up cleanly (lib/vm-figcraft-server.nix).
          vmTests.figcraftServer = import ./lib/vm-figcraft-server.nix {
            inherit self;
            pkgs = pkgsFor system;
          };
          # A one-off probe of the block's local-machine side effect
          # (lib/vm-studio-probe.nix); not in any suite.
          vmTests.studioLoopback = import ./lib/vm-studio-probe.nix {
            inherit self;
            pkgs = pkgsFor system;
          };
        };
      });

      # Keep local tools in step with the checks in lib/checks.nix.
      devShells = forAllSystems (system: {
        default = (pkgsFor system).mkShellNoCC {
          inputsFrom = with self.checks.${system}; [
            unit
            nix-format
            nix-lint
          ];
        };
      });

      # `nix fmt` formats every .nix file (the nix-format check's nixfmt).
      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-tree);
    };
}
