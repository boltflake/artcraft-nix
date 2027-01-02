# doctor-scenarios: the doctor on fixture machines, from a clean NixOS to a
# confused one. Each scenario sets up a root (ARTCRAFT_DOCTOR_ROOT), a HOME,
# stub commands on PATH (flatpak, dbus-send, zenity, gsettings), and the
# copies of an app it needs; then checks the exit status and what's said.
{
  runCommand,
  stdenv,
  doctor,
}:
let
  # A program the doctor counts as artcraft-nix's (in the store, setting the
  # managed-update variables), and one from another Nix package.
  fakePackage =
    name: bins:
    runCommand "fake-artcraft-${name}"
      {
        version = "1.0";
        passthru = { inherit bins; };
      }
      ''
        mkdir -p $out/bin
        for b in ${toString bins}; do
          printf '#!${stdenv.shell}\nexport CRAFT_UPDATE_MANAGED_BY=Nix\n' > $out/bin/$b
          chmod +x $out/bin/$b
        done
      '';
  fakeOurs = fakePackage "photocraft" [
    "photocraft"
    "photocraft-cli"
  ];
  fakeSecond = fakePackage "gridcraft" [ "gridcraft" ];
  fakeOtherGrid = runCommand "fake-nixpkgs-gridcraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\necho gridcraft\n' > $out/bin/gridcraft
    chmod +x $out/bin/gridcraft
  '';
  fakeServer = fakePackage "figcraft-server" [ "figcraft-server" ];
  fakeNixGLCombined = runCommand "nixGLCombinedWrapper-Intel" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexec "$@"\n' > $out/bin/nixGLCombinedWrapper-Intel
    chmod +x $out/bin/nixGLCombinedWrapper-Intel
  '';
  # Home Manager's config.lib.nixGL.wrap produces a makeWrapper script in a
  # new store path (same package name) invoking nixGLCombinedWrapper and the
  # original bin/<prog> without repeating CRAFT_UPDATE_MANAGED_BY.
  fakeNixGLWrap =
    pkg: bins:
    runCommand pkg.name { } ''
      mkdir -p $out/bin
      for b in ${toString bins}; do
        printf '#!${stdenv.shell}\nexec -a "%s" "%s/bin/nixGLCombinedWrapper-Intel" "%s/bin/%s" "$@"\n' \
          "$b" "${fakeNixGLCombined}" "${pkg}" "$b" > $out/bin/$b
        chmod +x $out/bin/$b
      done
    '';
  fakeOursNixGL = fakeNixGLWrap fakeOurs [
    "photocraft"
    "photocraft-cli"
  ];
  fakeOtherNixGL = fakeNixGLWrap fakeOther [ "photocraft" ];
  # A wrapper invoking a nonexistent nixGL store executable must NOT match.
  fakeMissingNixGL = runCommand "fake-missing-nixgl-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexec -a "photocraft" "/nix/store/00000000000000000000000000000000-nixGLCombinedWrapper-Intel/bin/nixGLCombinedWrapper-Intel" "%s/bin/photocraft" "$@"\n' \
      "${fakeOurs}" > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  # An unconditional foreign exec followed by an unreachable nixGL exec must NOT match,
  # even when the foreign exec carries a leading redirection.
  fakeUnreachableNixGL = runCommand "fake-unreachable-nixgl-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexec "${fakeOther}/bin/photocraft" "$@"\nexec "%s/bin/nixGLCombinedWrapper-Intel" "%s/bin/photocraft" "$@"\n' \
      "${fakeNixGLCombined}" "${fakeOurs}" > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  fakeRedirectedUnreachableNixGL = runCommand "fake-redirected-unreachable-nixgl-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexec 2>/dev/null "${fakeOther}/bin/photocraft" "$@"\nexec "%s/bin/nixGLCombinedWrapper-Intel" "%s/bin/photocraft" "$@"\n' \
      "${fakeNixGLCombined}" "${fakeOurs}" > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  # A pure fd-redirection `exec 2>/dev/null` followed by a real nixGL exec still matches.
  fakeFdRedirectThenNixGL = runCommand "fake-fd-redirect-nixgl-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexec 2>/dev/null\nexec -a "photocraft" "%s/bin/nixGLCombinedWrapper-Intel" "%s/bin/photocraft" "$@"\n' \
      "${fakeNixGLCombined}" "${fakeOurs}" > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  # A foreign wrapper that mentions our path and nixGL only in comments:
  # must NOT be treated as artcraft-nix's or as nixGL-wrapped.
  fakeCommentSpoof = runCommand "fake-comment-spoof-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\n# nixGL ${fakeOurs}/bin/photocraft\nexec "${fakeOther}/bin/photocraft" "$@"\n' > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  # A non-nixGL wrapper that mentions nixGL only in a comment and directly
  # execs our binary: recognized as wrapped, NOT wrapped with nixGL.
  fakeCommentNonNixGL = runCommand "fake-comment-non-nixgl-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\n# not using nixGL\nexec "${fakeOurs}/bin/photocraft" "$@"\n' > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  # Give the doctor both wrappers' store paths, as for a matching build.
  pdfPackages = {
    pdfcraft = fakePackage "pdfcraft" [
      "pdfcraft"
      "pdfcraft-cli"
    ];
    pdfcraft-cli = fakePackage "pdfcraft-cli" [ "pdfcraft-cli" ];
  };
  pdfDoctor = doctor.override { packages = pdfPackages; };
  wrappedPdfDesktop = fakeNixGLWrap pdfPackages.pdfcraft [
    "pdfcraft"
    "pdfcraft-cli"
  ];
  # Another build of the desktop app, which only its store name identifies.
  oldPdf = runCommand "pdfcraft-0.9" { } ''
    mkdir -p $out
    cp -r ${pdfPackages.pdfcraft}/bin $out/bin
  '';
  fakeOther = runCommand "fake-nixpkgs-photocraft" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\necho photocraft\n' > $out/bin/photocraft
    chmod +x $out/bin/photocraft
  '';
  fakeHmFonts = runCommand "artcraft-nix-font-folder-artcraft" { } ''
    mkdir -p $out
  '';
  fakeHmRoleFonts = runCommand "fake-carlito-fonts" { } ''
    mkdir -p $out/share/fonts/truetype
  '';
  fakeHmFiles = runCommand "home-manager-files" { } ''
    mkdir -p $out/.local/share/fonts
    ln -s ${fakeHmFonts} $out/.local/share/fonts/artcraft-nix
    ln -s ${fakeHmRoleFonts}/share/fonts/truetype $out/.local/share/fonts/carlito
  '';
in
runCommand "doctor-scenarios" { } ''
  set -u
  doctor=${doctor}/bin/artcraft-nix
  w=$(mktemp -d)
  reset() {
    rm -rf $w/root $w/home $w/stubs $w/local
    mkdir -p $w/root/etc $w/root/run/opengl-driver/lib $w/root/run/opengl-driver/share/vulkan/icd.d \
      $w/home $w/stubs $w/local
    touch $w/root/etc/NIXOS
    echo '{}' > $w/root/run/opengl-driver/share/vulkan/icd.d/lvp.json
    printf '127.0.0.1 localhost\n::1 localhost\n' > $w/root/etc/hosts
    # A desktop portal answers its Ping.
    printf '#!${stdenv.shell}\ncase "$*" in *" --dest=org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop org.freedesktop.DBus.Peer.Ping") exit 0 ;; esac\nexit 1\n' > $w/stubs/dbus-send
    printf '#!${stdenv.shell}\nexit 0\n' > $w/stubs/flatpak
    chmod +x $w/stubs/*
    extra=()
    path="$w/stubs:${fakeOurs}/bin:/var/empty"
  }
  cmd=doctor
  run() { # name, expected status, [env assignments...]
    local name=$1 want=$2 got=0
    shift 2
    env -i HOME=$w/home PATH="$path" ARTCRAFT_DOCTOR_ROOT=$w/root "$@" $doctor $cmd > $w/out 2>&1 || got=$?
    echo "== $name (exit $got)"; cat $w/out
    [ "$got" = "$want" ] || { echo "$name: exit $got, expected $want"; exit 1; }
  }
  has() { grep -qF -- "$1" $w/out || { echo "missing: $1"; exit 1; }; }
  once() { [ "$(grep -cF -- "$1" $w/out)" = 1 ] || { echo "expected one line with: $1"; exit 1; }; }
  hasnt() { if grep -qF -- "$1" $w/out; then echo "unexpected: $1"; exit 1; fi; }

  # A clean NixOS with artcraft-nix's PhotoCraft.
  reset
  run clean 0
  has "ok: photocraft: artcraft-nix's"
  has "GL drivers in /run/opengl-driver"
  has "a desktop portal answers"
  has "no analytics block in /etc/hosts (off, as by default)"
  has "No problems found."
  # With no argument too (nix run .#doctor passes none).
  cmd=
  run clean-no-argument 0
  has "No problems found."
  cmd=doctor

  # Another Nix package's PhotoCraft first on PATH, hiding ours: a problem.
  reset
  path="$w/stubs:${fakeOther}/bin:${fakeOurs}/bin"
  run shadowed 1
  has "is another Nix package's"
  has "it hides artcraft-nix's"
  # The same with ours third, behind two other copies.
  cp ${fakeOther}/bin/photocraft $w/local/
  path="$w/stubs:${fakeOther}/bin:$w/local:${fakeOurs}/bin"
  run shadowed-twice 1
  has "it hides artcraft-nix's"
  # The same without ours anywhere: only a note.
  reset
  path="$w/stubs:${fakeOther}/bin"
  run other-only 0
  has "note: photocraft at ${fakeOther}/bin/photocraft is another Nix package's"

  # A Flatpak, an AppImage and the launcher.
  reset
  printf '#!${stdenv.shell}\necho ai.storyteller.photocraft\necho org.other.App\n' > $w/stubs/flatpak
  mkdir -p $w/home/Applications $w/home/.local/share/applications
  touch $w/home/Applications/PhotoCraft-0.23.1-x86_64.AppImage
  touch $w/home/.local/share/applications/ai.storyteller.craft-launcher.desktop
  run outside 1
  has "PROBLEM: Flatpak ai.storyteller.photocraft is installed"
  hasnt "org.other.App"
  has "AppImage $w/home/Applications/PhotoCraft-0.23.1-x86_64.AppImage"
  has "the ArtCraft Launcher is installed"
  has "3 problem(s) found."
  # Other programs' AppImages with "craft" in their names aren't the apps'.
  reset
  mkdir -p $w/home/Applications
  touch $w/home/Applications/Minecraft-Launcher-x86_64.AppImage $w/home/Applications/CraftOS-PC.AppImage
  mkdir -p $w/home/.local/bin
  touch $w/home/.local/bin/Craft_Anything-1.0.0-x86_64.AppImage
  run appimages-named 1
  has "Craft_Anything-1.0.0-x86_64.AppImage"
  hasnt "Minecraft"
  hasnt "CraftOS"

  # NixOS without graphics drivers.
  reset
  rm -rf $w/root/run/opengl-driver
  run no-drivers 1
  has "no /run/opengl-driver"
  has "hardware.graphics.enable = true"

  # Another distribution: nixGL, and a distribution package in /usr/bin.
  # The doctor runs from a plain shell: not under nixGL is a reminder.
  reset
  rm $w/root/etc/NIXOS
  run no-nixgl 0
  has "note: not NixOS: start the apps through nixGL"
  # nixGLIntel's own environment: a store Mesa, no "nixGL" in any name.
  reset
  rm $w/root/etc/NIXOS
  run nixgl-intel 0 LIBGL_DRIVERS_PATH=/nix/store/abc-mesa-26.3.1/lib/dri __EGL_VENDOR_LIBRARY_FILENAMES=/nix/store/abc-mesa-26.3.1/share/glvnd/egl_vendor.d/50_mesa.json
  has "GL drivers from the Nix store set, as nixGL sets them"
  reset
  rm $w/root/etc/NIXOS
  run nixgl 0 NIXGL=1
  has "GL drivers from the Nix store set, as nixGL sets them"
  # Home Manager's config.lib.nixGL.wrap outer wrapper (no CRAFT_UPDATE_MANAGED_BY
  # in the outer script): recognized as artcraft-nix's and satisfies the non-NixOS
  # graphics check without shell-wide NIXGL env vars.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeOursNixGL}/bin"
  run nixgl-wrapped-app 0
  has "ok: photocraft: artcraft-nix's ("
  has "wrapped with nixGL"
  has "ok: desktop apps on PATH are wrapped with nixGL"
  hasnt "is another Nix package's"
  # Mixed wrapped and unwrapped desktop apps on non-NixOS: remind about unwrapped ones.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeOursNixGL}/bin:${fakeSecond}/bin"
  run nixgl-mixed-apps 0
  has "wrapped with nixGL"
  has "note: not NixOS: some desktop apps on PATH are wrapped with nixGL and others aren't"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  # Wrapped artcraft-nix GUI alongside a foreign unwrapped GUI: must not claim all are wrapped.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeOursNixGL}/bin:${fakeOtherGrid}/bin"
  run nixgl-wrapped-with-foreign-gui 0
  has "note: not NixOS: some desktop apps on PATH are wrapped with nixGL and others aren't"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  # A foreign GUI shadowing our wrapped GUI while wrapped CLI stays unshadowed:
  # wrapped CLI alone must not satisfy the GUI nixGL check.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeOther}/bin:${fakeOursNixGL}/bin"
  run nixgl-shadowed-gui-wrapped-cli 1
  has "it hides artcraft-nix's"
  has "note: not NixOS: start the apps through nixGL"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  # A foreign package shadowing a nixGL-wrapped artcraft-nix app is still a problem.
  reset
  path="$w/stubs:${fakeOther}/bin:${fakeOursNixGL}/bin"
  run nixgl-wrapped-shadowed 1
  has "is another Nix package's"
  has "it hides artcraft-nix's"
  # A nixGL wrapper around a foreign Nix package is NOT misclassified as ours.
  reset
  path="$w/stubs:${fakeOtherNixGL}/bin"
  run nixgl-wrapped-foreign 0
  has "note: photocraft at ${fakeOtherNixGL}/bin/photocraft is another Nix package's"
  hasnt "ok: photocraft: artcraft-nix's"
  # Comments mentioning our store path or nixGL must not fool ownership or nixGL detection.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeCommentSpoof}/bin"
  run nixgl-comment-spoof 0
  has "note: photocraft at ${fakeCommentSpoof}/bin/photocraft is another Nix package's"
  hasnt "ok: photocraft: artcraft-nix's"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeCommentNonNixGL}/bin"
  run nixgl-comment-non-nixgl 0
  has "ok: photocraft: artcraft-nix's (fake-artcraft-photocraft, wrapped;"
  hasnt "wrapped with nixGL"
  has "note: not NixOS: start the apps through nixGL"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  # A wrapper invoking a nonexistent nixGL executable or an unreachable nixGL
  # line after a foreign exec must NOT be classified as artcraft-nix's.
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeMissingNixGL}/bin"
  run nixgl-missing-wrapper-exe 0
  has "note: photocraft at ${fakeMissingNixGL}/bin/photocraft is another Nix package's"
  hasnt "ok: photocraft: artcraft-nix's"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeUnreachableNixGL}/bin"
  run nixgl-unreachable-after-exec 0
  has "note: photocraft at ${fakeUnreachableNixGL}/bin/photocraft is another Nix package's"
  hasnt "ok: photocraft: artcraft-nix's"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeRedirectedUnreachableNixGL}/bin"
  run nixgl-redirected-unreachable-after-exec 0
  has "note: photocraft at ${fakeRedirectedUnreachableNixGL}/bin/photocraft is another Nix package's"
  hasnt "ok: photocraft: artcraft-nix's"
  hasnt "ok: desktop apps on PATH are wrapped with nixGL"
  reset
  rm $w/root/etc/NIXOS
  path="$w/stubs:${fakeFdRedirectThenNixGL}/bin"
  run nixgl-fd-redirect-then-nixgl 0
  has "ok: photocraft: artcraft-nix's (fake-artcraft-photocraft, wrapped with nixGL;"
  has "ok: desktop apps on PATH are wrapped with nixGL"
  reset
  rm $w/root/etc/NIXOS
  mkdir -p $w/root/usr/bin && touch $w/root/usr/bin/photocraft
  run usr-bin-unowned 1 NIXGL=1
  has "$w/root/usr/bin/photocraft is installed outside Nix (no package manager here says it owns it)"
  printf '#!${stdenv.shell}\necho "photocraft: /usr/bin/photocraft"\n' > $w/stubs/dpkg-query && chmod +x $w/stubs/dpkg-query
  run deb 1 NIXGL=1
  has "$w/root/usr/bin/photocraft is installed by the deb package photocraft"
  rm $w/stubs/dpkg-query
  printf '#!${stdenv.shell}\necho photocraft-1.0\n' > $w/stubs/rpm && chmod +x $w/stubs/rpm
  run rpm 1 NIXGL=1
  has "$w/root/usr/bin/photocraft is installed by the rpm package photocraft-1.0"

  # The font folder: none on NixOS is a note; the module's /etc folder with
  # the link is fine; without the link, or with a link elsewhere, a problem.
  reset
  run fonts-none 0
  has "note: no font folder from the module"
  mkdir -p $w/root/etc/artcraft-nix
  ln -s /nowhere $w/root/etc/artcraft-nix/fonts
  run fonts-dangling-etc 1
  has "/etc/artcraft-nix/fonts isn't a folder that can be read"
  reset
  mkdir -p $w/root/etc/artcraft-nix/fonts $w/root/usr/local/share/fonts
  ln -s /etc/artcraft-nix/fonts $w/root/usr/local/share/fonts/artcraft-nix
  run fonts-linked 0
  has "ok: /usr/local/share/fonts/artcraft-nix links the module's font folder"
  rm $w/root/usr/local/share/fonts/artcraft-nix
  run fonts-unlinked 1
  has "/usr/local/share/fonts/artcraft-nix is missing"
  has "sudo systemd-tmpfiles --create"
  ln -s /somewhere/else $w/root/usr/local/share/fonts/artcraft-nix
  run fonts-elsewhere 1
  has "points to /somewhere/else, not /etc/artcraft-nix/fonts"
  rm $w/root/usr/local/share/fonts/artcraft-nix
  mkdir $w/root/usr/local/share/fonts/artcraft-nix
  run fonts-folder-in-place 1
  has "is there, but isn't the module's link"
  # Role font links (/etc/artcraft-nix/role-fonts/<name> -> /usr/local/share/fonts/<name>).
  reset
  mkdir -p $w/root/etc/artcraft-nix/fonts $w/root/etc/artcraft-nix/role-fonts/carlito $w/root/usr/local/share/fonts
  ln -s /etc/artcraft-nix/fonts $w/root/usr/local/share/fonts/artcraft-nix
  ln -s /etc/artcraft-nix/role-fonts/carlito $w/root/usr/local/share/fonts/carlito
  run role-fonts-linked 0
  has "ok: /usr/local/share/fonts/carlito links the module's carlito role fonts"
  rm $w/root/usr/local/share/fonts/carlito
  run role-fonts-missing 1
  has "/usr/local/share/fonts/carlito is missing"
  ln -s /somewhere/else $w/root/usr/local/share/fonts/carlito
  run role-fonts-elsewhere 1
  has "points to /somewhere/else, not /etc/artcraft-nix/role-fonts/carlito"
  rm $w/root/usr/local/share/fonts/carlito
  mkdir $w/root/usr/local/share/fonts/carlito
  run role-fonts-folder-in-place 0
  has "note: /usr/local/share/fonts/carlito is there, not the module's link"
  rmdir $w/root/usr/local/share/fonts/carlito
  touch $w/root/usr/local/share/fonts/carlito
  run role-fonts-file-in-place 1
  has "PROBLEM: /usr/local/share/fonts/carlito is there, but isn't a folder or the module's link"
  rm -rf $w/root/etc/artcraft-nix/role-fonts/carlito $w/root/usr/local/share/fonts/carlito
  ln -s /nowhere $w/root/etc/artcraft-nix/role-fonts/carlito
  ln -s /etc/artcraft-nix/role-fonts/carlito $w/root/usr/local/share/fonts/carlito
  run role-fonts-dangling-etc 1
  has "/etc/artcraft-nix/role-fonts/carlito isn't a folder that can be read"
  # Not NixOS: no note about the module.
  reset
  rm $w/root/etc/NIXOS
  run fonts-not-nixos 0 NIXGL=1
  hasnt "no font folder from the module"

  # Home Manager font links (~/.local/share/fonts/artcraft-nix and role fonts)
  # when the NixOS /etc/artcraft-nix/fonts link isn't present.
  reset
  mkdir -p $w/home/.local/share/fonts
  ln -s ${fakeHmFiles}/.local/share/fonts/artcraft-nix $w/home/.local/share/fonts/artcraft-nix
  ln -s ${fakeHmFiles}/.local/share/fonts/carlito $w/home/.local/share/fonts/carlito
  run hm-fonts-linked-nixos 0
  has "ok: $w/home/.local/share/fonts/artcraft-nix links the Home Manager font folder"
  has "ok: $w/home/.local/share/fonts/carlito links the Home Manager carlito role fonts"
  hasnt "no font folder from the module"
  # Also on non-NixOS and with a custom XDG_DATA_HOME.
  rm $w/root/etc/NIXOS
  run hm-fonts-linked-non-nixos 0 NIXGL=1
  has "ok: $w/home/.local/share/fonts/artcraft-nix links the Home Manager font folder"
  mkdir -p $w/home/xdg-data/fonts
  ln -s ${fakeHmFonts} $w/home/xdg-data/fonts/artcraft-nix
  run hm-fonts-xdg-data-home 0 NIXGL=1 XDG_DATA_HOME=$w/home/xdg-data/
  has "ok: $w/home/xdg-data/fonts/artcraft-nix links the Home Manager font folder"
  hasnt "//fonts"
  run hm-fonts-relative-xdg 0 NIXGL=1 XDG_DATA_HOME=relative/xdg
  has "ok: $w/home/.local/share/fonts/artcraft-nix links the Home Manager font folder"
  # Non-Nix symlink target and real folder in place: notes, not problems.
  reset
  mkdir -p $w/home/.local/share/fonts $w/local/custom-fonts
  ln -s $w/local/custom-fonts $w/home/.local/share/fonts/artcraft-nix
  run hm-fonts-non-nix-link 0
  has "note: $w/home/.local/share/fonts/artcraft-nix points to $w/local/custom-fonts, not a Nix store path"
  rm $w/home/.local/share/fonts/artcraft-nix
  mkdir $w/home/.local/share/fonts/artcraft-nix
  run hm-fonts-real-dir 0
  has "note: $w/home/.local/share/fonts/artcraft-nix is there, not a Nix link"
  # Broken link, file in place, and role-font states.
  reset
  mkdir -p $w/home/.local/share/fonts
  ln -s /nowhere $w/home/.local/share/fonts/artcraft-nix
  run hm-fonts-broken-link 1
  has "PROBLEM: $w/home/.local/share/fonts/artcraft-nix isn't a folder that can be read"
  rm $w/home/.local/share/fonts/artcraft-nix
  touch $w/home/.local/share/fonts/artcraft-nix
  run hm-fonts-file-in-place 1
  has "PROBLEM: $w/home/.local/share/fonts/artcraft-nix is there, but isn't a folder or link"
  rm $w/home/.local/share/fonts/artcraft-nix
  ln -s ${fakeHmFonts} $w/home/.local/share/fonts/artcraft-nix
  ln -s /nowhere $w/home/.local/share/fonts/carlito
  run hm-role-fonts-broken 1
  has "PROBLEM: $w/home/.local/share/fonts/carlito isn't a folder that can be read"
  rm $w/home/.local/share/fonts/carlito
  mkdir $w/home/.local/share/fonts/carlito
  run hm-role-fonts-dir 0
  has "note: $w/home/.local/share/fonts/carlito is there, not a Nix link"
  rmdir $w/home/.local/share/fonts/carlito
  touch $w/home/.local/share/fonts/carlito
  run hm-role-fonts-file 1
  has "PROBLEM: $w/home/.local/share/fonts/carlito is there, but isn't a folder or link"

  # No portal (its name may be activatable, but the Ping doesn't answer):
  # zenity is enough; without it, a problem.
  reset
  printf '#!${stdenv.shell}\nexit 1\n' > $w/stubs/dbus-send
  run no-portal 1
  has "no desktop portal on the session bus and no zenity"
  printf '#!${stdenv.shell}\nexit 0\n' > $w/stubs/zenity && chmod +x $w/stubs/zenity
  run zenity 0
  has "zenity is on PATH"

  # Asked for, but /etc/hosts lacks it: a problem.
  reset
  mkdir -p $w/root/etc/artcraft-nix && touch $w/root/etc/artcraft-nix/analytics-block
  run block-asked-missing 1
  has "www.clarity.ms isn't in /etc/hosts, though the module's option asked for the block"
  hasnt "off, as by default"
  # Asked for, and /etc/hosts can't be read: that one problem, no list of
  # names missing.
  reset
  mkdir -p $w/root/etc/artcraft-nix && touch $w/root/etc/artcraft-nix/analytics-block
  chmod 000 $w/root/etc/hosts
  run block-asked-unreadable 1
  has "/etc/hosts can't be read, so the analytics block can't be checked"
  hasnt "isn't in /etc/hosts"
  hasnt "the block"
  has "1 problem(s) found."
  chmod 644 $w/root/etc/hosts
  # A folder where /etc/hosts should be: the same one problem.
  rm $w/root/etc/hosts && mkdir $w/root/etc/hosts
  run block-asked-folder 1
  has "/etc/hosts can't be read, so the analytics block can't be checked"
  has "1 problem(s) found."
  # Not asked for: only a note.
  rm $w/root/etc/artcraft-nix/analytics-block
  run block-unasked-folder 0
  has "note: /etc/hosts can't be read"
  # No /etc/hosts at all: no names listed. Asked for, each is missing;
  # not asked for, the block is off.
  rmdir $w/root/etc/hosts
  run unasked-no-hosts 0
  has "no analytics block in /etc/hosts (off, as by default)"
  touch $w/root/etc/artcraft-nix/analytics-block
  run block-asked-no-hosts 1
  has "www.clarity.ms isn't in /etc/hosts, though the module's option asked for the block"
  hasnt "can't be"
  # A dangling link, or one through a folder this user can't enter: one
  # finding, a problem when asked for and a note when not.
  ln -s $w/nowhere $w/root/etc/hosts
  run block-asked-dangling 1
  has "/etc/hosts is a link that can't be followed (to $w/nowhere)"
  has "1 problem(s) found."
  mkdir -p $w/locked && printf '0.0.0.0 www.clarity.ms\n' > $w/locked/hosts && chmod 000 $w/locked
  ln -sfn $w/locked/hosts $w/root/etc/hosts
  run block-asked-locked 1
  has "/etc/hosts is a link that can't be followed (to $w/locked/hosts)"
  has "1 problem(s) found."
  rm $w/root/etc/artcraft-nix/analytics-block
  run unasked-locked 0
  has "note: /etc/hosts is a link that can't be followed"
  hasnt "off, as by default"
  chmod 755 $w/locked

  # A server with only the headless companions: no GL drivers or portal
  # needed, so notes.
  reset
  rm -rf $w/root/run/opengl-driver
  printf '#!${stdenv.shell}\nexit 1\n' > $w/stubs/dbus-send
  path="$w/stubs:${fakeServer}/bin"
  run companions-only 0
  has "only the headless companions are installed"
  path="$w/stubs"
  run no-apps 1
  has "no ArtCraft app is on PATH"
  hasnt "only the headless companions are installed"

  # PdfCraft and its companion both ship pdfcraft-cli. Only the wrapper
  # first on PATH should be named, even when both are installed.
  (
    doctor=${pdfDoctor}/bin/artcraft-nix
    desktop=${pdfPackages.pdfcraft}/bin
    cli=${pdfPackages.pdfcraft-cli}/bin
    # No drivers and no portal: problems for the desktop app alone.
    bare() {
      reset
      rm -rf $w/root/run/opengl-driver
      printf '#!${stdenv.shell}\nexit 1\n' > $w/stubs/dbus-send
    }
    bare
    path="$w/stubs:$cli"
    run pdf-cli-only 0
    once "pdfcraft-cli"
    has "ok: pdfcraft-cli: artcraft-nix's (pdfcraft-cli 1.0)"
    has "note: no /run/opengl-driver"
    has "note: no desktop portal"

    pdfDesktop() {
      path="$w/stubs:$2"
      run "$1" 1
      once "ok: pdfcraft:"
      has "ok: pdfcraft: artcraft-nix's (pdfcraft 1.0)"
      once "pdfcraft-cli"
      has "ok: pdfcraft-cli: artcraft-nix's ($3 1.0)"
      has "PROBLEM: no /run/opengl-driver"
      has "PROBLEM: no desktop portal"
    }
    pdfDesktop pdf-desktop-only "$desktop" pdfcraft
    pdfDesktop pdf-desktop-first "$desktop:$cli" pdfcraft
    pdfDesktop pdf-cli-first "$cli:$desktop" pdfcraft-cli
    path="$w/stubs:${oldPdf}/bin"
    run pdf-other-build 1
    has "ok: pdfcraft-cli: artcraft-nix's (pdfcraft-0.9; this doctor knows pdfcraft 1.0)"
    # nixGL-wrapped desktop PdfCraft matches exact provider and version for both binaries.
    bare
    rm -f $w/root/etc/NIXOS
    path="$w/stubs:${wrappedPdfDesktop}/bin"
    run pdf-desktop-nixgl 1
    once "ok: pdfcraft:"
    has "ok: pdfcraft: artcraft-nix's (pdfcraft 1.0, wrapped with nixGL)"
    once "ok: pdfcraft-cli:"
    has "ok: pdfcraft-cli: artcraft-nix's (pdfcraft 1.0, wrapped with nixGL)"
    has "ok: desktop apps on PATH are wrapped with nixGL"

    # An unknown pdfcraft-cli alone counts as the headless companion.
    bare
    cp ${fakeOther}/bin/photocraft $w/local/pdfcraft-cli
    path="$w/stubs:$w/local"
    run pdf-foreign 0
    once "pdfcraft-cli"
    has "note: pdfcraft-cli at $w/local/pdfcraft-cli is not from Nix"
    has "note: no /run/opengl-driver"
    path="$path:$cli"
    run pdf-shadowed 1
    once "pdfcraft-cli"
    has "it hides artcraft-nix's at $cli/pdfcraft-cli"

    rm $w/root/etc/NIXOS
    mkdir -p $w/root/usr/bin
    touch $w/root/usr/bin/pdfcraft-cli
    path="$w/stubs"
    run pdf-usr-bin 1
    once "PROBLEM: $w/root/usr/bin/pdfcraft-cli is installed outside Nix"
  )

  # The analytics block: complete (the module's marker says it was asked for).
  reset
  mkdir -p $w/root/etc/artcraft-nix && touch $w/root/etc/artcraft-nix/analytics-block
  printf '0.0.0.0 www.googletagmanager.com www.clarity.ms\n:: www.googletagmanager.com www.clarity.ms\n' >> $w/root/etc/hosts
  run block-complete 0
  has "www.googletagmanager.com: listed at 0.0.0.0 and ::"
  has "the block is complete (2 names)"
  # With a proxy in the environment, in GNOME's settings and in KDE's.
  run block-proxy-env 0 https_proxy=http://proxy:3128
  has "a proxy is configured (https_proxy)"
  printf "#!${stdenv.shell}\necho \"'manual'\"\n" > $w/stubs/gsettings && chmod +x $w/stubs/gsettings
  run block-proxy-gnome 0
  has "GNOME's proxy setting ('manual')"
  rm $w/stubs/gsettings
  mkdir -p $w/home/.config && printf '[Proxy Settings]\nProxyType=1\n' > $w/home/.config/kioslaverc
  run block-proxy-kde 0
  has "KDE's proxy setting"

  # IPv4 only, asked for: partial is a problem.
  reset
  mkdir -p $w/root/etc/artcraft-nix && touch $w/root/etc/artcraft-nix/analytics-block
  printf '0.0.0.0 www.googletagmanager.com www.clarity.ms\n' >> $w/root/etc/hosts
  printf ':: localhost # www.googletagmanager.com www.clarity.ms\n' >> $w/root/etc/hosts
  run block-ipv4-only 1
  has "www.clarity.ms: listed at only 0.0.0.0"
  has "the block is partial (0 of 2 names at both addresses)"

  # The same from a blocklist (networking.stevenblack), not the option:
  # only a note.
  reset
  printf '0.0.0.0 www.googletagmanager.com\n0.0.0.0 www.clarity.ms\n' >> $w/root/etc/hosts
  run blocklist-ipv4 0
  has "note: www.clarity.ms: listed at only 0.0.0.0"
  # A name at a block address and a real one, asked for: mapped elsewhere.
  reset
  mkdir -p $w/root/etc/artcraft-nix && touch $w/root/etc/artcraft-nix/analytics-block
  printf '0.0.0.0 www.googletagmanager.com www.clarity.ms\n:: www.googletagmanager.com www.clarity.ms\n142.250.1.1 www.googletagmanager.com\n' >> $w/root/etc/hosts
  run block-elsewhere 1
  has "www.googletagmanager.com is mapped elsewhere in /etc/hosts too (142.250.1.1)"

  # A disclosed host blocked by hand changes nothing in the report, and no
  # proxy note when nothing is blocked.
  reset
  printf '0.0.0.0 www.google-analytics.com\n' >> $w/root/etc/hosts
  run disclosed-only 0 https_proxy=http://proxy:3128
  has "no analytics block in /etc/hosts"
  hasnt "www.google-analytics.com"
  hasnt "a proxy is configured"

  touch $out
''
