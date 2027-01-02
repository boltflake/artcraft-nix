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
  fakeOurs = fakePackage "photocraft" [ "photocraft" ];
  fakeServer = fakePackage "figcraft-server" [ "figcraft-server" ];
  # Give the doctor both wrappers' store paths, as for a matching build.
  pdfPackages = {
    pdfcraft = fakePackage "pdfcraft" [
      "pdfcraft"
      "pdfcraft-cli"
    ];
    pdfcraft-cli = fakePackage "pdfcraft-cli" [ "pdfcraft-cli" ];
  };
  pdfDoctor = doctor.override { packages = pdfPackages; };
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
  fakeCraftAnythingGui = fakePackage "craft-anything" [ "craft-anything" ];
  fakeCraftAnythingCli = fakePackage "craft-anything" [ "craft-anything-cli" ];
  fakeCraftAnythingBoth = fakePackage "craft-anything" [
    "craft-anything"
    "craft-anything-cli"
  ];
  fakeJdk25 = runCommand "fake-openjdk-25.0.5" { } ''
    mkdir -p $out/lib/openjdk/bin
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/openjdk/bin/java
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/openjdk/bin/javac
    chmod +x $out/lib/openjdk/bin/java $out/lib/openjdk/bin/javac
    echo 'JAVA_VERSION="25.0.5.1"' > $out/lib/openjdk/release
  '';
  fakeJre25 = runCommand "fake-jre-25.0.5" { } ''
    mkdir -p $out/lib/openjdk/bin
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/openjdk/bin/java
    chmod +x $out/lib/openjdk/bin/java
    echo 'JAVA_VERSION="25.0.5.1"' > $out/lib/openjdk/release
  '';
  fakeJdk21 = runCommand "fake-openjdk-21.0.5" { } ''
    mkdir -p $out/lib/openjdk/bin
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/openjdk/bin/java
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/openjdk/bin/javac
    chmod +x $out/lib/openjdk/bin/java $out/lib/openjdk/bin/javac
    echo 'JAVA_VERSION="21.0.5"' > $out/lib/openjdk/release
  '';
  fakeGhidraHelper = runCommand "craft-anything-ghidra-12.2" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_NIX/support \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64 \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64
    printf '#!${stdenv.shell}\n# artcraft-nix: craft-anything-ghidra\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    echo "JAVA_HOME_OVERRIDE=${fakeJdk25}/lib/openjdk" \
      > $out/lib/ghidra_12.2_NIX/support/launch.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64/decompile
    chmod +x $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/*/decompile
    ln -s ../lib/ghidra_12.2_NIX/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeGhidraHelperOldJava = runCommand "craft-anything-ghidra-12.2-oldjava" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_NIX/support \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64 \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64
    printf '#!${stdenv.shell}\n# artcraft-nix: craft-anything-ghidra\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    echo "JAVA_HOME_OVERRIDE=${fakeJdk21}/lib/openjdk" \
      > $out/lib/ghidra_12.2_NIX/support/launch.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64/decompile
    chmod +x $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/*/decompile
    ln -s ../lib/ghidra_12.2_NIX/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeGhidraHelperNoOverride = runCommand "craft-anything-ghidra-12.2-nooverride" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_NIX/support \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64 \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64
    printf '#!${stdenv.shell}\n# artcraft-nix: craft-anything-ghidra\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_arm_64/decompile
    chmod +x $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/*/decompile
    ln -s ../lib/ghidra_12.2_NIX/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeGhidraHelperNoArm = runCommand "craft-anything-ghidra-12.2-noarm" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_NIX/support \
      $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64
    printf '#!${stdenv.shell}\n# artcraft-nix: craft-anything-ghidra\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_NIX/support/analyzeHeadless
    echo "JAVA_HOME_OVERRIDE=${fakeJdk25}/lib/openjdk" \
      > $out/lib/ghidra_12.2_NIX/support/launch.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    chmod +x $out/lib/ghidra_12.2_NIX/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    ln -s ../lib/ghidra_12.2_NIX/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeGhidraPrefixed = runCommand "fake-nixpkgs-ghidra" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexit 0\n' > $out/bin/ghidra-analyzeHeadless
    chmod +x $out/bin/ghidra-analyzeHeadless
  '';
  fakeForeignWrapper = runCommand "fake-foreign-analyzeHeadless" { } ''
    mkdir -p $out/bin
    printf '#!${stdenv.shell}\nexit 0\n' > $out/bin/analyzeHeadless
    chmod +x $out/bin/analyzeHeadless
  '';
  fakeForeignTree = runCommand "fake-foreign-ghidra-tree" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_PUBLIC/support \
      $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/ghidra_12.2_PUBLIC/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_PUBLIC/support/analyzeHeadless
    echo "JAVA_HOME_OVERRIDE=${fakeJdk25}/lib/openjdk" \
      > $out/lib/ghidra_12.2_PUBLIC/support/launch.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    chmod +x $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    ln -s ../lib/ghidra_12.2_PUBLIC/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeForeignTreeBuildOsArm = runCommand "fake-foreign-ghidra-build-os-arm" { } ''
    mkdir -p $out/bin $out/lib/ghidra_12.2_PUBLIC/support \
      $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64 \
      $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/build/os/linux_arm_64
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/ghidra_12.2_PUBLIC/support/analyzeHeadless
    chmod +x $out/lib/ghidra_12.2_PUBLIC/support/analyzeHeadless
    echo "JAVA_HOME_OVERRIDE=${fakeJdk25}/lib/openjdk" \
      > $out/lib/ghidra_12.2_PUBLIC/support/launch.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/build/os/linux_arm_64/decompile
    chmod +x \
      $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/os/linux_x86_64/decompile \
      $out/lib/ghidra_12.2_PUBLIC/Ghidra/Features/Decompiler/build/os/linux_arm_64/decompile
    ln -s ../lib/ghidra_12.2_PUBLIC/support/analyzeHeadless $out/bin/analyzeHeadless
  '';
  fakeUnversionedTree = runCommand "fake-unversioned-ghidra-tree" { } ''
    mkdir -p $out/lib/ghidra/support \
      $out/lib/ghidra/Ghidra/Features/Decompiler/os/linux_x86_64
    printf '#!${stdenv.shell}\nexit 0\n' > $out/lib/ghidra/support/analyzeHeadless
    chmod +x $out/lib/ghidra/support/analyzeHeadless
    printf 'application.version=12.2\napplication.java.min=25\n' \
      > $out/lib/ghidra/Ghidra/application.properties
    printf '#!${stdenv.shell}\nexit 0\n' \
      > $out/lib/ghidra/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
    chmod +x $out/lib/ghidra/Ghidra/Features/Decompiler/os/linux_x86_64/decompile
  '';
  caDoctor = doctor.override { craftAnythingGhidra = fakeGhidraHelper; };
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

  # A clean NixOS with artcraft-nix's PhotoCraft (no Craft Anything -> no Deep mode section).
  reset
  run clean 0
  has "ok: photocraft: artcraft-nix's"
  has "GL drivers in /run/opengl-driver"
  has "a desktop portal answers"
  has "no analytics block in /etc/hosts (off, as by default)"
  hasnt "Craft Anything Deep mode (Ghidra)"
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

  # Craft Anything Deep mode (Ghidra) checks: only when craft-anything or
  # craft-anything-cli is on PATH, emitted once.
  (
    doctor=${caDoctor}/bin/artcraft-nix

    # GUI only, no Ghidra on PATH.
    reset
    path="$w/stubs:${fakeCraftAnythingGui}/bin"
    run ca-gui-only-no-ghidra 0
    once "Craft Anything Deep mode (Ghidra)"
    has "note: no analyzeHeadless on PATH"
    has "programs.artcraft.craftAnything.ghidra.enable = true"
    has "craft-anything-cli --json engines-list"

    # CLI only, no Ghidra on PATH.
    reset
    path="$w/stubs:${fakeCraftAnythingCli}/bin"
    run ca-cli-only-no-ghidra 0
    once "Craft Anything Deep mode (Ghidra)"
    has "note: no analyzeHeadless on PATH"

    # Both GUI and CLI, prefixed nixpkgs ghidra-analyzeHeadless only.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeGhidraPrefixed}/bin"
    run ca-prefixed-only 0
    once "Craft Anything Deep mode (Ghidra)"
    has "note: ghidra-analyzeHeadless is on PATH"
    has "Craft Anything looks for analyzeHeadless"

    # Healthy artcraft-nix craft-anything-ghidra, reached through a symlink chain.
    reset
    mkdir -p $w/local/profile/bin
    ln -s ${fakeGhidraHelper}/bin/analyzeHeadless $w/local/profile/bin/analyzeHeadless
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:$w/local/profile/bin"
    run ca-ghidra-healthy-chain 0 ARTCRAFT_DOCTOR_ARCH=x86_64
    once "Craft Anything Deep mode (Ghidra)"
    has "ok: analyzeHeadless: artcraft-nix's (Ghidra 12.2, Java 25.0.5.1 via launch.properties, linux_x86_64 decompiler)"
    has "configured or managed installs in Craft Anything still take precedence"
    hasnt "another build than this doctor's"

    # Healthy companion with another analyzeHeadless further down PATH: ok + note.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeGhidraHelper}/bin:${fakeForeignWrapper}/bin"
    run ca-ghidra-extra-later 0 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "ok: analyzeHeadless: artcraft-nix's (Ghidra 12.2"
    has "note: analyzeHeadless: another copy further down PATH, at ${fakeForeignWrapper}/bin/analyzeHeadless"

    # Broken companion: Java 21 override for Ghidra 12.2 -> PROBLEM.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeGhidraHelperOldJava}/bin"
    run ca-ghidra-old-java 1 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "PROBLEM: analyzeHeadless at ${fakeGhidraHelperOldJava}/bin/analyzeHeadless has an unusable Java override (Java 21.0.5"
    has "needs Java 25+"

    # Broken companion: missing JAVA_HOME_OVERRIDE -> PROBLEM.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeGhidraHelperNoOverride}/bin"
    run ca-ghidra-no-override 1 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "PROBLEM: analyzeHeadless at ${fakeGhidraHelperNoOverride}/bin/analyzeHeadless is missing JAVA_HOME_OVERRIDE"

    # Broken companion: missing ARM native decompiler on aarch64 -> PROBLEM.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeGhidraHelperNoArm}/bin"
    run ca-ghidra-missing-arm-decompiler 1 ARTCRAFT_DOCTOR_ARCH=aarch64
    has "PROBLEM: analyzeHeadless at ${fakeGhidraHelperNoArm}/bin/analyzeHeadless is missing the linux_arm_64 native decompiler"

    # Foreign analyzeHeadless shadowing artcraft-nix's -> PROBLEM.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeForeignWrapper}/bin:${fakeGhidraHelper}/bin"
    run ca-ghidra-shadowed 1 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "PROBLEM: analyzeHeadless at ${fakeForeignWrapper}/bin/analyzeHeadless hides artcraft-nix's at ${fakeGhidraHelper}/bin/analyzeHeadless"

    # Foreign wrapper alone, with or without ambient Java 25 -> note (exit 0, never ok without a Ghidra tree).
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeForeignWrapper}/bin"
    run ca-foreign-wrapper-only 0 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "note: analyzeHeadless at ${fakeForeignWrapper}/bin/analyzeHeadless (not artcraft-nix's); could not inspect a Ghidra installation tree or private Java"
    hasnt "ok: analyzeHeadless"
    run ca-foreign-wrapper-with-jdk25 0 ARTCRAFT_DOCTOR_ARCH=x86_64 JAVA_HOME=${fakeJdk25}/lib/openjdk
    has "note: analyzeHeadless at ${fakeForeignWrapper}/bin/analyzeHeadless (not artcraft-nix's); could not inspect a Ghidra installation tree or private Java"
    hasnt "ok: analyzeHeadless"

    # Unversioned Ghidra tree (like nixpkgs' lib/ghidra/support on PATH):
    # reads application.java.min=25 from application.properties, so JDK 21 and JRE-only are notes, JDK 25 is ok.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeUnversionedTree}/lib/ghidra/support"
    run ca-unversioned-tree-jdk21 0 ARTCRAFT_DOCTOR_ARCH=x86_64 JAVA_HOME=${fakeJdk21}/lib/openjdk
    has "note: analyzeHeadless at ${fakeUnversionedTree}/lib/ghidra/support/analyzeHeadless (not artcraft-nix's, Ghidra 12.2); ambient Java check (Java 21.0.5"
    has "needs Java 25+"
    hasnt "ok: analyzeHeadless"
    run ca-unversioned-tree-jre25 0 ARTCRAFT_DOCTOR_ARCH=x86_64 JAVA_HOME=${fakeJre25}/lib/openjdk
    has "note: analyzeHeadless at ${fakeUnversionedTree}/lib/ghidra/support/analyzeHeadless (not artcraft-nix's, Ghidra 12.2); ambient Java check (${fakeJre25}/lib/openjdk/bin/javac is missing or not executable"
    hasnt "ok: analyzeHeadless"
    run ca-unversioned-tree-jdk25 0 ARTCRAFT_DOCTOR_ARCH=x86_64 JAVA_HOME=${fakeJdk25}/lib/openjdk
    has "ok: analyzeHeadless at ${fakeUnversionedTree}/lib/ghidra/support/analyzeHeadless (not artcraft-nix's; Ghidra 12.2, ambient Java 25.0.5.1, linux_x86_64 decompiler)"

    # Foreign Ghidra tree with valid private Java on x86_64:
    # without ambient bootstrap java -> note; with ambient java/JAVA_HOME -> ok.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeForeignTree}/bin"
    run ca-foreign-tree-override-no-ambient 0 ARTCRAFT_DOCTOR_ARCH=x86_64
    has "note: analyzeHeadless at ${fakeForeignTree}/bin/analyzeHeadless (not artcraft-nix's; Ghidra 12.2, Java 25.0.5.1 via launch.properties, linux_x86_64 decompiler); no ambient java/JAVA_HOME found for stock launch.sh bootstrap"
    hasnt "ok: analyzeHeadless"
    run ca-foreign-tree-ok 0 ARTCRAFT_DOCTOR_ARCH=x86_64 JAVA_HOME=${fakeJdk25}/lib/openjdk
    has "ok: analyzeHeadless at ${fakeForeignTree}/bin/analyzeHeadless (not artcraft-nix's; Ghidra 12.2, Java 25.0.5.1 via launch.properties, linux_x86_64 decompiler)"

    # Foreign Ghidra tree with shipped x86_64 in os/ and locally built ARM64 in build/os/ -> ok on aarch64.
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeForeignTreeBuildOsArm}/bin"
    run ca-foreign-tree-build-os-arm 0 ARTCRAFT_DOCTOR_ARCH=aarch64 JAVA_HOME=${fakeJdk25}/lib/openjdk
    has "ok: analyzeHeadless at ${fakeForeignTreeBuildOsArm}/bin/analyzeHeadless (not artcraft-nix's; Ghidra 12.2, Java 25.0.5.1 via launch.properties, linux_arm_64 decompiler)"

    # Foreign Ghidra tree missing ARM decompiler on aarch64 -> note (exit 0, not PROBLEM).
    reset
    path="$w/stubs:${fakeCraftAnythingBoth}/bin:${fakeForeignTree}/bin"
    run ca-foreign-tree-missing-arm 0 ARTCRAFT_DOCTOR_ARCH=aarch64
    has "note: analyzeHeadless at ${fakeForeignTree}/bin/analyzeHeadless (not artcraft-nix's; Ghidra 12.2, Java 25.0.5.1 via launch.properties) is missing the linux_arm_64 native decompiler"
  )

  touch $out
''
