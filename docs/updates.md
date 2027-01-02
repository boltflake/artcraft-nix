# Updating, pinning, releases and packaging details

## Contents

- [How updates work](#how-updates-work)
- [Inside the apps](#inside-the-apps)
- [Updating by setup](#updating-by-setup)
- [Pinning and rolling back](#pinning-and-rolling-back)
- [Following new releases](#following-new-releases)
- [Signatures](#signatures)
- [Unavailable packages](#unavailable-packages)
- [Supported systems](#supported-systems)

## How updates work

Upstream publishes a release; within a minute the watcher sees it; the
update run checks its signature, builds and tests every package on x86_64
and aarch64, and moves `main` only if everything passes. Then it's yours
once you update your Nix sources and rebuild.

## Inside the apps

Each Craft App checks GitHub for a newer version (most at start; AniCraft
and Craft Anything when you open their update screen; PdfCraft and
PhotoCraft let you turn it off). The check is left on, as shipped. Because
the app is in the Nix store, its prompt offers only **Download** (which
opens the release page in your browser), **What's new** and **Later**: it
never installs anything. Don't download it: wait until the
[status page](https://boltflake.github.io/artcraft-nix/) shows the version,
then update as below.

Every package is upstream's own Linux build, installed as shipped. The only
changes are the ones NixOS needs, and each package file starts with a
comment listing them; the `as-shipped` check holds each package to its
comment.

Every program here is started through a wrapper that sets
`CRAFT_UPDATE_MANAGED_BY=Nix` and `CRAFT_UPDATE_MANAGED_HINT='Update your
Nix sources and rebuild to get the new version.'`, so the prompt can say
that instead. Those variables come from a proposed upstream change
([storytold/craft-libs#2975](https://github.com/storytold/craft-libs/pull/2975))
that isn't merged yet; until the apps ship it, they ignore them. The
wrapper also unsets `APPIMAGE`, which an app started from a program running
as an AppImage would otherwise inherit, and take that AppImage for its own.
Studio has no updater.

## Updating by setup

### A flake (the module, or packages from the flake)

```sh
cd /etc/nixos                      # or wherever your flake is
nix flake update artcraft-nix      # just this input
sudo nixos-rebuild switch
```

`nix flake update` with no name updates every input, nixpkgs included.

### Without flakes: `fetchTarball` of `main`

Nix caches a tarball URL for an hour (`tarball-ttl`), then fetches it again
at the next rebuild. To update now:

```sh
sudo nixos-rebuild switch --option tarball-ttl 0
```

### A pinned release, commit, or `npins`/`niv`

Point the pin at the newer release (`…/archive/2026.11.22.2.tar.gz`, or
`github:boltflake/artcraft-nix/2026.11.22.2`) and rebuild. With npins or
niv:

```sh
npins update artcraft-nix    # or: niv update artcraft-nix
sudo nixos-rebuild switch
```

### A channel

If you added artcraft-nix as a channel
(`nix-channel --add https://github.com/boltflake/artcraft-nix/archive/main.tar.gz artcraft-nix`):

```sh
sudo nix-channel --update artcraft-nix   # or without sudo, for a user channel
sudo nixos-rebuild switch
```

### A profile (`nix profile` or `nix-env`)

```sh
nix profile upgrade --all     # or the one entry: nix profile upgrade photocraft
# with nix-env, install it again from main:
nix-env -f https://github.com/boltflake/artcraft-nix/archive/main.tar.gz -iA photocraft
```

### Home Manager

Update the input as for a flake (`nix flake update artcraft-nix` in your
Home Manager flake), then `home-manager switch`.

## Pinning and rolling back

**Pinning.** `main` moves with every update. To stay on one set of
versions, point the input at a release or a commit:

```nix
inputs.artcraft-nix.url = "github:boltflake/artcraft-nix/2026.11.22.1";
# or any commit: "github:boltflake/artcraft-nix/<commit>"
```

**Rolling back.**

- **The whole system:** boot an older generation, or
  `sudo nixos-rebuild switch --rollback`.
- **Only artcraft-nix:**

  ```sh
  cd /etc/nixos
  sudo nix flake lock --override-input artcraft-nix 'github:boltflake/artcraft-nix/2026.11.22.1'
  sudo nixos-rebuild switch
  ```

  The lock keeps that until your next `nix flake update`.
- **Without flakes:** import an older release's or commit's tarball instead
  of `main`'s.

**An older set may not download any more.** Every package is upstream's own
file, fetched from its GitHub release when you build. There's no binary
cache, so rebuilding an old version needs upstream to still have that
release. Booting an older generation needs none of this: its packages are
still in your store.

## Following new releases

Every update that changes an app's version gets a release here, named
`YYYY.MM.DD.N` (the date in UTC, and the number of that day's release).

- It lists every package at that commit and how to pin it, and every version
  change since the previous release, with links to upstream's release notes.
  Hand fixes made in between are listed too.
- A nixpkgs update alone gets no release.
- GitHub's Latest marker is on the newest release, also after a release
  upstream pulled made `main` go back to an earlier version.

To hear about them, use Watch → Custom → Releases on the repository page, or
the feed at <https://github.com/boltflake/artcraft-nix/releases.atom>.

**This flake's pinned `nixpkgs`** (used by direct flake outputs such as
`nix run` / `packages.<system>.*`, `default.nix`, and explicit pinned
overrides via `programs.artcraft.packages` or
`services.figcraft-server.package`) moves to the newest `nixos-unstable`
after an app release (at most once a day), and at least once a week. A move
waits until everything those direct packages need is on cache.nixos.org, so
you never compile this flake's pinned nixpkgs yourself, and it's tested like
any release. The NixOS and Home Manager modules and `overlays.default` build
against your own `pkgs` by default (see
[Package provenance and graphics](../README.md#package-provenance-and-graphics)).

## Signatures

Every release packaged here carries `SHA256SUMS.txt` and its signature (apps
whose upstream releases aren't signed yet, such as FontCraft, stay out until
signing lands). A release
is pinned only if that signature is good and made by upstream's release key
(primary fingerprint `2B76741B414AAD6CD33E631213A005C0B9D7C3ED`, signing
subkey `568DC1F68F8FAECC797F3C7B006DAF6BB0EF334E`), and every tarball's
SHA-256 in it matches GitHub's checksum for that file; Nix then checks the
download against it.

The key is trusted on first use: it's the key attached to the releases on
GitHub, identical across the original 18 repositories on 2026-11-22 (and used
by newer signed apps since), and no source outside GitHub
publishes it. That protects you from a key that changes later (updates stop
until it's looked at), not from one that was already wrong on 2026-11-22.
A release that doesn't verify is held, and an issue opens.

## Unavailable packages

If upstream deletes a release's files, that package can't be built any more
(there's no binary cache to fall back on). The others carry on: the update
runs test and publish everything else, the package still evaluates but its
build fails with a message pointing at the issue, `default` and the module
leave it out (the module with a warning, even if `apps` names it), and the
status page shows it. It comes back when upstream publishes a new release
or restores the files.

## Supported systems

x86_64 and aarch64 Linux. Upstream also builds for riscv64, but there are no
GitHub runners to test it on. On macOS, `nix run` says Linux only.

Back to [README](../README.md#updating).
