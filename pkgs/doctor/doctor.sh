# artcraft-nix doctor: why isn't an ArtCraft app working? Read-only: it
# never writes anywhere and never needs sudo. It runs no app. Exit status 1
# if there's a problem, 0 otherwise (notes don't count).
#
# What this build knows comes from its data file (sourced below): NIXPKGS
# (unstable or stable), PACKAGES (lines "name version storepath bin…"),
# BLOCKED (the analytics names hostFileBlockAnalytics puts in /etc/hosts),
# COMPANIONS (the headless packages, lib/packages.nix), and GHIDRA_HELPER
# (this build's craft-anything-ghidra store path, context dropped).
# ARTCRAFT_DOCTOR_ROOT (tests only) is prefixed to the system paths it
# reads; ARTCRAFT_DOCTOR_ARCH (tests only) overrides `uname -m` for the
# Ghidra native decompiler check; commands (flatpak, gsettings, dbus-send,
# zenity, rpm, dpkg-query) come from PATH, so tests stub them.
# Paths with a line break in a name (on PATH, links' targets) aren't
# handled: such a path may be split into several, or lose a line break at
# its end (init refuses such folders).
# shellcheck source=/dev/null
. @data@
root=${ARTCRAFT_DOCTOR_ROOT:-}
home=${HOME:-}
problems=0

ok() { printf '  ok: %s\n' "$1"; }
note() { printf '  note: %s\n' "$1"; }
problem() {
  problems=$((problems + 1))
  printf '  PROBLEM: %s\n' "$1"
  shift
  for fix in "$@"; do printf '    -> %s\n' "$fix"; done
}
section() { printf '\n%s\n' "$1"; }

nixos=0
[ -e "$root/etc/NIXOS" ] && nixos=1

echo "artcraft-nix doctor (this build: nixpkgs $NIXPKGS)"

# Every executable file called $1 on PATH, in order, symlinks resolved.
onPath() {
  local IFS=: dir seen=" "
  for dir in $PATH; do
    [ -n "$dir" ] || continue
    case $seen in *" $dir "*) continue ;; esac
    seen="$seen$dir "
    if [ -x "$dir/$1" ] && [ ! -d "$dir/$1" ]; then
      printf '%s\t%s\n' "$dir/$1" "$(readlink -f -- "$dir/$1" 2>/dev/null || printf '%s' "$dir/$1")"
    fi
  done
}
# Whether a resolved program is one of this flake's wrappers: in the store,
# and setting the managed-update variables that only artcraft-nix sets.
ours() {
  case $1 in /nix/store/*) ;; *) return 1 ;; esac
  grep -qs 'CRAFT_UPDATE_MANAGED_BY' "$1"
}
# Whether a resolved analyzeHeadless is artcraft-nix's craft-anything-ghidra
# companion wrapper.
oursGhidra() {
  case $1 in /nix/store/*) ;; *) return 1 ;; esac
  grep -qs '# artcraft-nix: craft-anything-ghidra' "$1"
}
ghidraPlatformDir() {
  case ${ARTCRAFT_DOCTOR_ARCH:-$(uname -m)} in
    x86_64 | amd64) printf 'linux_x86_64' ;;
    aarch64 | arm64) printf 'linux_arm_64' ;;
    *) ;;
  esac
}
# Read-only check of a JDK home directory against $minJava (sets jdkStatus,
# jdkVer, jdkMajor and jdkDetail). Never executes java.
inspectJdkDir() {
  local dir=$1 line val
  jdkStatus=
  jdkVer=
  jdkMajor=
  jdkDetail=
  if [ ! -d "$dir" ]; then
    jdkStatus=missing
    jdkDetail="$dir is not a readable directory"
    return 0
  fi
  if [ ! -x "$dir/bin/java" ] || [ -d "$dir/bin/java" ]; then
    jdkStatus=no_java
    jdkDetail="$dir/bin/java is missing or not executable"
    return 0
  fi
  if [ ! -x "$dir/bin/javac" ] || [ -d "$dir/bin/javac" ]; then
    jdkStatus=no_javac
    jdkDetail="$dir/bin/javac is missing or not executable (Ghidra requires a JDK, not a JRE)"
    return 0
  fi
  if [ ! -r "$dir/release" ]; then
    jdkStatus=no_release
    jdkDetail="$dir/release is missing or unreadable"
    return 0
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case $line in
      JAVA_VERSION=*)
        val=${line#JAVA_VERSION=}
        val=${val#\"}
        val=${val%\"}
        jdkVer=$val
        ;;
    esac
  done < "$dir/release"
  if [[ $jdkVer =~ ^([0-9]+) ]]; then
    jdkMajor=${BASH_REMATCH[1]}
  else
    jdkStatus=bad_release
    jdkDetail="could not read JAVA_VERSION from $dir/release"
    return 0
  fi
  if [ "$jdkMajor" -lt "$minJava" ]; then
    jdkStatus=too_old
    jdkDetail="Java $jdkVer in $dir is older than Java $minJava"
    return 0
  fi
  jdkStatus=ok
  jdkDetail="Java $jdkVer"
}

# A program can come from more than one package. Keep declaration order
# for both PATH and /usr/bin, and all possible providers for each program.
programs=()
declare -A providers=() stores=() versions=()
while read -r name version store bins; do
  [ -n "$name" ] || continue
  stores[$name]=$store
  versions[$name]=$version
  for b in $bins; do
    [[ -v providers[$b] ]] || programs+=("$b")
    providers[$b]+=" $name"
  done
done <<< "$PACKAGES"

section "The apps on PATH"
installed=0 desktop=0 hasCraftAnything=0
for b in "${programs[@]}"; do
  mapfile -t found < <(onPath "$b")
  [ ${#found[@]} -gt 0 ] || continue
  installed=$((installed + 1))
  case $b in
    craft-anything | craft-anything-cli) hasCraftAnything=1 ;;
  esac
  first=${found[0]#*$'\t'}
  shown=${found[0]%%$'\t'*}
  v=${first#/nix/store/*-}
  v=${v%%/*}
  # Match the resolved wrapper, or its package name for a different build.
  # For an unknown copy prefer the package named after the command.
  name="" fallback=""
  for candidate in ${providers[$b]}; do
    if [ "$first" = "${stores[$candidate]}/bin/$b" ]; then
      name=$candidate
      break
    fi
    [[ $v == "$candidate"-[0-9]* ]] && name=$candidate
    if [ -z "$fallback" ] || [ "$candidate" = "$b" ]; then fallback=$candidate; fi
  done
  name=${name:-$fallback}
  store=${stores[$name]}
  version=${versions[$name]}
  [[ " $COMPANIONS " == *" $name "* ]] || desktop=1
  if ours "$first"; then
    if [ "$first" = "$store/bin/$b" ]; then
      ok "$b: artcraft-nix's ($name $version)"
    else
      ok "$b: artcraft-nix's (${v}; this doctor knows $name $version)"
    fi
  else
    shadowed=
    for extra in "${found[@]:1}"; do ours "${extra#*$'\t'}" && shadowed=${extra%%$'\t'*}; done
    case $first in
      /nix/store/*) what="another Nix package's (nixpkgs packages some of the apps too)" ;;
      *) what="not from Nix (a deb, rpm, AppImage or manual install)" ;;
    esac
    if [ -n "$shadowed" ]; then
      problem "$b at $shown is $what, and it hides artcraft-nix's at $shadowed ($first)" \
        "remove that copy, or put artcraft-nix's first on PATH (the overlay replaces nixpkgs' for you)"
    else
      note "$b at $shown is $what, not artcraft-nix's ($first)"
    fi
  fi
  for extra in "${found[@]:1}"; do
    p=${extra#*$'\t'}
    ours "$p" || note "$b: another copy further down PATH, at ${extra%%$'\t'*} ($p)"
  done
done
[ "$installed" -gt 0 ] || note "no ArtCraft app is on PATH (install one with the module, or try one with nix run github:boltflake/artcraft-nix#photocraft)"

# Only the headless companions: no graphics or file dialogs
# needed, so their checks below are notes.
headless=0
[ "$installed" -gt 0 ] && [ "$desktop" = 0 ] && headless=1
needed() { if [ "$headless" = 1 ]; then note "$1 (only the headless companions are installed: they don't need it)"; else problem "$@"; fi; }

section "Copies outside Nix"
outside=0
if command -v flatpak >/dev/null 2>&1; then
  flatpaks=$(flatpak list --app --columns=application 2>/dev/null | grep -E '^(ai\.storyteller\.|ai\.artcraft\.)' || true)
  if [ -n "$flatpaks" ]; then
    outside=1
    while read -r f; do
      problem "Flatpak $f is installed beside artcraft-nix's" \
        "its menu entry may shadow the Nix one; remove it with: flatpak uninstall $f"
    done <<< "$flatpaks"
  fi
fi
# An AppImage of one of the apps: its name, less the version and
# architecture, is an app's (PhotoCraft-0.23.1-x86_64.AppImage), ignoring
# case, hyphens and underscores; Studio's is ArtCraft's. Nothing else
# (Minecraft-Launcher, CraftOS-PC) counts.
appimage_keys=" artcraft "
while read -r n _; do [ -n "$n" ] && appimage_keys="$appimage_keys${n//-/} "; done <<< "$PACKAGES"
for dir in "$home/Applications" "$home/AppImages" "$home/.local/bin"; do
  [ -d "$dir" ] || continue
  while IFS= read -r -d '' f; do
    key=$(basename "$f")
    key=${key,,}
    key=$(sed -E 's/\.appimage$//; s/[-_.]v?[0-9].*$//; s/[-_]//g' <<< "$key")
    [[ $appimage_keys == *" $key "* ]] || continue
    outside=1
    problem "AppImage $f" \
      "it updates itself and can shadow the Nix app; delete it if artcraft-nix's is the one you use"
  done < <(find "$dir" -maxdepth 1 -type f -iname '*.AppImage' -print0 2>/dev/null)
done
launcher=
for f in "$home/.local/share/applications/ai.storyteller.craft-launcher.desktop" \
  "$root/usr/share/applications/ai.storyteller.craft-launcher.desktop" \
  "$root/usr/bin/craft-launcher"; do
  [ -e "$f" ] && launcher=$f
done
if [ -n "$launcher" ]; then
  outside=1
  problem "the ArtCraft Launcher is installed ($launcher)" \
    "its Install button puts Flatpaks or AppImages beside the Nix apps; artcraft-nix updates them instead"
fi
if [ "$nixos" = 0 ]; then
  for b in "${programs[@]}"; do
    if [ -e "$root/usr/bin/$b" ]; then
      outside=1
      owner=
      if command -v dpkg-query >/dev/null 2>&1; then
        owner=$(dpkg-query -S "/usr/bin/$b" 2>/dev/null | head -1 | cut -d: -f1) || true
        [ -z "$owner" ] || owner="the deb package $owner"
      fi
      if [ -z "$owner" ] && command -v rpm >/dev/null 2>&1; then
        owner=$(rpm -qf "/usr/bin/$b" 2>/dev/null) || owner=
        [ -z "$owner" ] || owner="the rpm package $owner"
      fi
      if [ -n "$owner" ]; then
        problem "$root/usr/bin/$b is installed by $owner" \
          "remove that package, so menus and PATH find artcraft-nix's"
      else
        problem "$root/usr/bin/$b is installed outside Nix (no package manager here says it owns it)" \
          "remove that copy, so menus and PATH find artcraft-nix's"
      fi
    fi
  done
fi
[ "$outside" = 1 ] || ok "no Flatpak, AppImage, launcher or distribution package of the apps"

section "Graphics drivers"
icds=()
for d in "$root/run/opengl-driver/share/vulkan/icd.d" "$root/usr/share/vulkan/icd.d" "$root/etc/vulkan/icd.d"; do
  [ -d "$d" ] && for f in "$d"/*.json; do [ -e "$f" ] && icds+=("$f"); done
done
if [ "$nixos" = 1 ]; then
  if [ -d "$root/run/opengl-driver/lib" ]; then
    ok "GL drivers in /run/opengl-driver"
  else
    needed "no /run/opengl-driver: the apps can't find GL or Vulkan drivers" \
      "set hardware.graphics.enable = true (the module does it for you) and rebuild"
  fi
  if [ ${#icds[@]} -gt 0 ]; then ok "Vulkan drivers: ${#icds[@]} ICD file(s)"; else note "no Vulkan driver (ICD); the apps fall back to OpenGL"; fi
else
  # nixGL's wrappers point GL at a Mesa (or NVIDIA driver) in the store:
  # nixGLIntel sets LIBGL_DRIVERS_PATH and __EGL_VENDOR_LIBRARY_FILENAMES,
  # neither naming nixGL.
  if [ -n "${NIXGL:-}" ] || [[ ${LD_LIBRARY_PATH:-} == *nixGL* ]] || [[ ${__EGL_VENDOR_LIBRARY_FILENAMES:-} == *nixGL* ]] || [[ ${__EGL_VENDOR_LIBRARY_DIRS:-} == *nixGL* ]] \
    || [[ ${LIBGL_DRIVERS_PATH:-} == /nix/store/* ]] || [[ ${__EGL_VENDOR_LIBRARY_FILENAMES:-} == /nix/store/* ]]; then
    ok "this shell has GL drivers from the Nix store set, as nixGL sets them"
  else
    # The doctor itself runs from a plain shell: a reminder, not a problem.
    note "not NixOS: start the apps through nixGL, or they can't load your system's GL and Vulkan drivers (see the README, \"Nix on another distribution\")"
  fi
fi

section "File dialogs"
# A real call, bounded: a name that's only activatable may not start.
if dbus-send --session --print-reply --reply-timeout=3000 --dest=org.freedesktop.portal.Desktop \
  /org/freedesktop/portal/desktop org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1; then
  ok "a desktop portal answers on the session bus"
elif command -v zenity >/dev/null 2>&1; then
  ok "no desktop portal, but zenity is on PATH: file dialogs use it"
else
  needed "no desktop portal on the session bus and no zenity: Open and Save dialogs won't appear" \
    "enable your desktop's portal (xdg.portal.enable = true with its backend), or install zenity"
fi

section "The font folder (programs.artcraft.fonts.folder)"
# WordCraft, GridCraft, DesignCraft, FilmCraft, TextureCraft and AniCraft
# look for fonts only in /usr/share/fonts,
# /usr/local/share/fonts and the home folders. The NixOS module's folder
# (/etc/artcraft-nix/fonts, each generation's) reaches them through a link
# systemd-tmpfiles makes at boot and on each switch; the Home Manager module
# links ~/.local/share/fonts/artcraft-nix (under $XDG_DATA_HOME/fonts) instead.
fontsEtc=$root/etc/artcraft-nix/fonts
fontsLink=$root/usr/local/share/fonts/artcraft-nix
userFontsDir=
case ${XDG_DATA_HOME:-} in
  /*) userFontsDir=${XDG_DATA_HOME%/}/fonts ;;
  *) [ -n "$home" ] && userFontsDir=$home/.local/share/fonts ;;
esac
userFontsLink=${userFontsDir:+$userFontsDir/artcraft-nix}
if [ ! -e "$fontsEtc" ] && [ ! -L "$fontsEtc" ]; then
  if [ -n "$userFontsLink" ] && { [ -e "$userFontsLink" ] || [ -L "$userFontsLink" ]; }; then
    checkUserRoles=0
    if [ -L "$userFontsLink" ]; then
      if [ -d "$userFontsLink" ]; then
        userFontsTarget=$(readlink -f -- "$userFontsLink" 2>/dev/null || true)
        case $userFontsTarget in
          /nix/store/*)
            ok "$userFontsLink links the Home Manager font folder"
            checkUserRoles=1
            ;;
          *)
            note "$userFontsLink points to $(readlink -- "$userFontsLink" || echo '?'), not a Nix store path"
            ;;
        esac
      else
        problem "$userFontsLink isn't a folder that can be read (link to $(readlink -- "$userFontsLink" || echo '?'))" \
          "run: home-manager switch (or remove the broken link)"
        checkUserRoles=1
      fi
    elif [ -d "$userFontsLink" ]; then
      note "$userFontsLink is there, not a Nix link"
    else
      problem "$userFontsLink is there, but isn't a folder or link" \
        "move it away, then run: home-manager switch"
    fi
    if [ "$checkUserRoles" = 1 ]; then
      for rname in carlito liberation dejavu; do
        rlink=$userFontsDir/$rname
        [ -e "$rlink" ] || [ -L "$rlink" ] || continue
        if [ -L "$rlink" ]; then
          if [ -d "$rlink" ]; then
            rtarget=$(readlink -f -- "$rlink" 2>/dev/null || true)
            case $rtarget in
              /nix/store/*)
                ok "$rlink links the Home Manager $rname role fonts"
                ;;
              *)
                note "$rlink points to $(readlink -- "$rlink" || echo '?'), not a Nix store path"
                ;;
            esac
          else
            problem "$rlink isn't a folder that can be read (link to $(readlink -- "$rlink" || echo '?'))" \
              "run: home-manager switch (or remove the broken link)"
          fi
        elif [ -d "$rlink" ]; then
          note "$rlink is there, not a Nix link"
        else
          problem "$rlink is there, but isn't a folder or link" \
            "move it away, then run: home-manager switch"
        fi
      done
    fi
  elif [ "$nixos" = 1 ]; then
    note "no font folder from the module: those apps see only the fonts in /usr/share/fonts, /usr/local/share/fonts and your home's font folders, not fonts.packages"
  fi
elif [ ! -d "$fontsEtc" ]; then
  problem "/etc/artcraft-nix/fonts isn't a folder that can be read" \
    "rebuild the system (nixos-rebuild switch)"
elif [ ! -L "$fontsLink" ]; then
  if [ -e "$fontsLink" ]; then
    problem "/usr/local/share/fonts/artcraft-nix is there, but isn't the module's link" \
      "move it away, then run: sudo systemd-tmpfiles --create (or reboot)"
  else
    problem "/usr/local/share/fonts/artcraft-nix is missing: those apps don't see the system's fonts" \
      "run: sudo systemd-tmpfiles --create (or reboot)"
  fi
elif [ "$(readlink "$fontsLink")" != /etc/artcraft-nix/fonts ]; then
  problem "/usr/local/share/fonts/artcraft-nix points to $(readlink "$fontsLink"), not /etc/artcraft-nix/fonts" \
    "remove it, then run: sudo systemd-tmpfiles --create (or reboot)"
else
  ok "/usr/local/share/fonts/artcraft-nix links the module's font folder"
fi
roleEtc=$root/etc/artcraft-nix/role-fonts
if [ -d "$roleEtc" ]; then
  for rdir in "$roleEtc"/*; do
    [ -e "$rdir" ] || [ -L "$rdir" ] || continue
    rname=$(basename "$rdir")
    rlink=$root/usr/local/share/fonts/$rname
    if [ ! -d "$rdir" ]; then
      problem "/etc/artcraft-nix/role-fonts/$rname isn't a folder that can be read" \
        "rebuild the system (nixos-rebuild switch)"
    elif [ ! -L "$rlink" ]; then
      if [ -d "$rlink" ]; then
        note "/usr/local/share/fonts/$rname is there, not the module's link (GridCraft uses what's in it)"
      elif [ -e "$rlink" ]; then
        problem "/usr/local/share/fonts/$rname is there, but isn't a folder or the module's link" \
          "move it away, then run: sudo systemd-tmpfiles --create (or reboot)"
      else
        problem "/usr/local/share/fonts/$rname is missing: GridCraft's built-in role fonts won't load from it" \
          "run: sudo systemd-tmpfiles --create (or reboot)"
      fi
    elif [ "$(readlink "$rlink")" != "/etc/artcraft-nix/role-fonts/$rname" ]; then
      problem "/usr/local/share/fonts/$rname points to $(readlink "$rlink"), not /etc/artcraft-nix/role-fonts/$rname" \
        "remove it, then run: sudo systemd-tmpfiles --create (or reboot)"
    else
      ok "/usr/local/share/fonts/$rname links the module's $rname role fonts"
    fi
  done
fi

if [ "$hasCraftAnything" = 1 ]; then
  section "Craft Anything Deep mode (Ghidra)"
  ghHint="configured or managed installs in Craft Anything still take precedence — check with: craft-anything-cli --json engines-list"
  mapfile -t ghFound < <(onPath analyzeHeadless)
  if [ ${#ghFound[@]} -eq 0 ]; then
    mapfile -t ghPrefixed < <(onPath ghidra-analyzeHeadless)
    if [ ${#ghPrefixed[@]} -gt 0 ]; then
      prefixedShown=${ghPrefixed[0]%%$'\t'*}
      note "ghidra-analyzeHeadless is on PATH ($prefixedShown), but Craft Anything looks for analyzeHeadless; enable programs.artcraft.craftAnything.ghidra.enable = true (or install craft-anything-ghidra) for Deep mode; $ghHint"
    else
      note "no analyzeHeadless on PATH (Deep mode is optional; enable programs.artcraft.craftAnything.ghidra.enable = true or install craft-anything-ghidra); $ghHint"
    fi
  else
    ghFirst=${ghFound[0]#*$'\t'}
    ghShown=${ghFound[0]%%$'\t'*}
    supportDir=$(dirname -- "$ghFirst")
    installDir=$(dirname -- "$supportDir")
    installBase=$(basename -- "$installDir")
    ghVer=
    ghMajor=
    ghMinor=
    if [[ $installBase =~ ^ghidra_([0-9]+)\.([0-9]+(\.[0-9]+)?) ]]; then
      ghMajor=${BASH_REMATCH[1]}
      ghVer="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
      ghMinor=${BASH_REMATCH[2]%%.*}
    fi
    appProps=$installDir/Ghidra/application.properties
    appVer=
    appJavaMin=
    if [ -r "$appProps" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        line=${line%$'\r'}
        case $line in
          application.version=*)
            val=${line#application.version=}
            val=${val#"${val%%[![:space:]]*}"}
            val=${val%"${val##*[![:space:]]}"}
            appVer=$val
            ;;
          application.java.min=*)
            val=${line#application.java.min=}
            val=${val#"${val%%[![:space:]]*}"}
            val=${val%"${val##*[![:space:]]}"}
            if [[ $val =~ ^([0-9]+)$ ]]; then
              appJavaMin=${BASH_REMATCH[1]}
            fi
            ;;
        esac
      done < "$appProps"
    fi
    if [ -z "$ghVer" ] && [[ $appVer =~ ^([0-9]+)\.([0-9]+(\.[0-9]+)?) ]]; then
      ghMajor=${BASH_REMATCH[1]}
      ghVer="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
      ghMinor=${BASH_REMATCH[2]%%.*}
    fi
    minJava=21
    if [ -n "$ghMajor" ] && { [ "$ghMajor" -gt 12 ] || { [ "$ghMajor" -eq 12 ] && [ "$ghMinor" -ge 2 ]; }; }; then
      minJava=25
    fi
    if [ -n "$appJavaMin" ] && [ "$appJavaMin" -gt "$minJava" ]; then
      minJava=$appJavaMin
    fi
    launchProps=$supportDir/launch.properties
    javaOverride=
    if [ -r "$launchProps" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        line=${line%$'\r'}
        case $line in
          JAVA_HOME_OVERRIDE=*)
            val=${line#JAVA_HOME_OVERRIDE=}
            val=${val#"${val%%[![:space:]]*}"}
            val=${val%"${val##*[![:space:]]}"}
            javaOverride=$val
            ;;
        esac
      done < "$launchProps"
    fi
    decompilerBase=$installDir/Ghidra/Features/Decompiler
    archDir=$(ghidraPlatformDir)
    decompilerStatus=unknown
    decompilerPath=
    if [ ! -d "$decompilerBase/build/os" ] && [ ! -d "$decompilerBase/os" ]; then
      decompilerStatus=no_tree
    elif [ -n "$archDir" ]; then
      if [ -x "$decompilerBase/build/os/$archDir/decompile" ] && [ ! -d "$decompilerBase/build/os/$archDir/decompile" ]; then
        decompilerPath=$decompilerBase/build/os/$archDir/decompile
        decompilerStatus=ok
      elif [ -x "$decompilerBase/os/$archDir/decompile" ] && [ ! -d "$decompilerBase/os/$archDir/decompile" ]; then
        decompilerPath=$decompilerBase/os/$archDir/decompile
        decompilerStatus=ok
      else
        if [ -d "$decompilerBase/os" ]; then
          decompilerPath=$decompilerBase/os/$archDir/decompile
        else
          decompilerPath=$decompilerBase/build/os/$archDir/decompile
        fi
        decompilerStatus=missing
      fi
    fi

    if oursGhidra "$ghFirst"; then
      oursGhidraOk=1
      if [ -z "$javaOverride" ]; then
        oursGhidraOk=0
        problem "analyzeHeadless at $ghShown is missing JAVA_HOME_OVERRIDE in $launchProps" \
          "rebuild with programs.artcraft.craftAnything.ghidra.enable = true (or reinstall craft-anything-ghidra)"
      else
        inspectJdkDir "$javaOverride"
        if [ "$jdkStatus" != ok ]; then
          oursGhidraOk=0
          problem "analyzeHeadless at $ghShown has an unusable Java override ($jdkDetail; needs Java $minJava+ for Ghidra ${ghVer:-unknown})" \
            "rebuild with programs.artcraft.craftAnything.ghidra.enable = true (or reinstall craft-anything-ghidra)"
        fi
      fi
      if [ "$decompilerStatus" = missing ]; then
        oursGhidraOk=0
        problem "analyzeHeadless at $ghShown is missing the $archDir native decompiler ($decompilerPath)" \
          "use nixpkgs' ghidra via programs.artcraft.craftAnything.ghidra.enable = true (not ghidra-bin)"
      elif [ "$decompilerStatus" = no_tree ]; then
        oursGhidraOk=0
        problem "analyzeHeadless at $ghShown is missing the Ghidra decompiler tree ($decompilerBase)" \
          "rebuild with programs.artcraft.craftAnything.ghidra.enable = true (or reinstall craft-anything-ghidra)"
      fi
      if [ "$oursGhidraOk" = 1 ]; then
        ghLabel="Ghidra ${ghVer:-unknown}, Java $jdkVer via launch.properties${archDir:+, $archDir decompiler}"
        if [ -n "${GHIDRA_HELPER:-}" ] && [[ $ghFirst != "$GHIDRA_HELPER"/lib/*/support/analyzeHeadless ]]; then
          ok "analyzeHeadless: artcraft-nix's ($ghLabel; another build than this doctor's); $ghHint"
        else
          ok "analyzeHeadless: artcraft-nix's ($ghLabel); $ghHint"
        fi
      fi
    else
      ghShadowed=
      for extra in "${ghFound[@]:1}"; do
        if oursGhidra "${extra#*$'\t'}"; then
          ghShadowed=${extra%%$'\t'*}
          break
        fi
      done
      if [ -n "$ghShadowed" ]; then
        problem "analyzeHeadless at $ghShown hides artcraft-nix's at $ghShadowed ($ghFirst)" \
          "remove that copy, or put artcraft-nix's first on PATH"
      elif [ -n "$javaOverride" ]; then
        inspectJdkDir "$javaOverride"
        if [ "$jdkStatus" = ok ] && [ "$decompilerStatus" = ok ]; then
          hasBootstrapJava=0
          if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] && [ ! -d "$JAVA_HOME/bin/java" ]; then
            hasBootstrapJava=1
          else
            mapfile -t bootstrapJava < <(onPath java)
            [ ${#bootstrapJava[@]} -gt 0 ] && hasBootstrapJava=1
          fi
          if [ "$hasBootstrapJava" = 1 ]; then
            ok "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }Java $jdkVer via launch.properties, $archDir decompiler); $ghHint"
          else
            note "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }Java $jdkVer via launch.properties, $archDir decompiler); no ambient java/JAVA_HOME found for stock launch.sh bootstrap (a wrapper or Craft Anything may supply it) — $ghHint"
          fi
        elif [ "$jdkStatus" != ok ]; then
          note "analyzeHeadless at $ghShown (not artcraft-nix's) has an unusable JAVA_HOME_OVERRIDE ($jdkDetail; needs Java $minJava+); $ghHint"
        elif [ "$decompilerStatus" = missing ]; then
          note "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }Java $jdkVer via launch.properties) is missing the $archDir native decompiler ($decompilerPath); $ghHint"
        else
          note "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }Java $jdkVer via launch.properties); could not verify the Ghidra decompiler tree — $ghHint"
        fi
      elif [ "$decompilerStatus" = no_tree ]; then
        note "analyzeHeadless at $ghShown (not artcraft-nix's); could not inspect a Ghidra installation tree or private Java (a wrapper may supply them privately) — $ghHint"
      else
        ambientJdk=
        if [ -n "${JAVA_HOME:-}" ]; then
          ambientJdk=$JAVA_HOME
        else
          mapfile -t javaFound < <(onPath java)
          if [ ${#javaFound[@]} -gt 0 ]; then
            javaReal=${javaFound[0]#*$'\t'}
            ambientJdk=$(dirname -- "$(dirname -- "$javaReal")")
          fi
        fi
        if [ -n "$ambientJdk" ]; then
          inspectJdkDir "$ambientJdk"
          if [ "$jdkStatus" = ok ] && [ "$decompilerStatus" = ok ]; then
            ok "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }ambient Java $jdkVer, $archDir decompiler); $ghHint"
          elif [ "$decompilerStatus" = missing ]; then
            note "analyzeHeadless at $ghShown (not artcraft-nix's${ghVer:+, Ghidra $ghVer}) is missing the $archDir native decompiler ($decompilerPath); $ghHint"
          elif [ "$jdkStatus" != ok ]; then
            note "analyzeHeadless at $ghShown (not artcraft-nix's${ghVer:+, Ghidra $ghVer}); ambient Java check ($jdkDetail; needs Java $minJava+), though a wrapper may supply Java privately — $ghHint"
          else
            note "analyzeHeadless at $ghShown (not artcraft-nix's; ${ghVer:+Ghidra $ghVer, }ambient Java $jdkVer); could not verify the native decompiler — $ghHint"
          fi
        elif [ "$decompilerStatus" = missing ]; then
          note "analyzeHeadless at $ghShown (not artcraft-nix's${ghVer:+, Ghidra $ghVer}) is missing the $archDir native decompiler ($decompilerPath), and no ambient Java was found (a wrapper may supply Java privately) — $ghHint"
        else
          note "analyzeHeadless at $ghShown (not artcraft-nix's${ghVer:+, Ghidra $ghVer}); no JAVA_HOME_OVERRIDE or ambient Java found (a wrapper may supply Java privately) — $ghHint"
        fi
      fi
    fi
    for extra in "${ghFound[@]:1}"; do
      ep=${extra#*$'\t'}
      oursGhidra "$ep" || note "analyzeHeadless: another copy further down PATH, at ${extra%%$'\t'*} ($ep)"
    done
  fi
fi

section "Studio's analytics block (hostFileBlockAnalytics)"
hosts=$root/etc/hosts
# Whether this machine asked for the block: the module's option writes this
# marker. Without it, a hosts file that lists the names some other way (a
# blocklist such as networking.stevenblack) is only noted.
asked=0
[ -e "$root/etc/artcraft-nix/analytics-block" ] && asked=1
gap() { if [ "$asked" = 1 ]; then problem "$@"; else note "$1"; fi; }
complete=0 partial=0
# Read once: a file that can't be read (or a folder in its place), or a
# link that can't be followed (dangling, or through a folder this user
# can't enter), is that one finding only, since every name would read as
# missing. No /etc/hosts at all lists no names.
hostsText=
hostsOk=1
if [ ! -e "$hosts" ] && [ ! -L "$hosts" ]; then
  :
elif [ ! -e "$hosts" ]; then
  hostsOk="link"
elif [ ! -f "$hosts" ] || ! hostsText=$(cat -- "$hosts" 2> /dev/null); then
  hostsOk=0
fi
if [ "$hostsOk" = link ]; then
  gap "/etc/hosts is a link that can't be followed (to $(readlink -- "$hosts" || echo '?')), so the analytics block can't be checked" \
    "rebuild, and check that nothing replaces /etc/hosts; if the target exists, check its folders' permissions"
elif [ "$hostsOk" = 0 ]; then
  gap "/etc/hosts can't be read, so the analytics block can't be checked" "check its permissions"
else
  for name in $BLOCKED; do
    v4=0 v6=0 other=
    while read -r addr rest; do
      case $addr in '' | \#*) continue ;; esac
      for h in $rest; do
        case $h in \#*) break ;; esac
        [ "$h" = "$name" ] || continue
        case $addr in
          0.0.0.0) v4=1 ;;
          ::) v6=1 ;;
          *) other="$other $addr" ;;
        esac
      done
    done <<< "$hostsText"
    if [ -n "$other" ]; then
      partial=$((partial + 1))
      gap "$name is mapped elsewhere in /etc/hosts too (${other# }), which may win" \
        "remove that entry (networking.hosts, extraHosts or hostFiles)"
    elif [ "$v4" = 1 ] && [ "$v6" = 1 ]; then
      complete=$((complete + 1))
      ok "$name: listed at 0.0.0.0 and ::"
    elif [ "$v4" = 0 ] && [ "$v6" = 0 ]; then
      # Asked for, and not there at all.
      [ "$asked" = 1 ] && problem "$name isn't in /etc/hosts, though the module's option asked for the block" \
        "rebuild, and check that nothing replaces /etc/hosts (networking.hostFiles, a hand-written file)"
    elif [ "$v4" = 1 ] || [ "$v6" = 1 ]; then
      partial=$((partial + 1))
      gap "$name: listed at only $([ "$v4" = 1 ] && echo 0.0.0.0 || echo ::), so a lookup for the other address family goes to DNS" \
        "list it at both 0.0.0.0 and :: (the module does both)"
    fi
  done
  n=$(wc -w <<< "$BLOCKED")
  if [ "$complete" = "$n" ]; then
    ok "the block is complete ($n names); it doesn't apply to programs that resolve names themselves"
  elif [ "$complete" = 0 ] && [ "$partial" = 0 ] && [ "$asked" = 0 ]; then
    ok "no analytics block in /etc/hosts (off, as by default)"
  elif [ "$complete" = 0 ] && [ "$partial" = 0 ]; then
    note "the block the module's option asked for isn't in /etc/hosts at all"
  else
    note "the block is partial ($complete of $n names at both addresses)"
  fi
  if [ $((complete + partial)) -gt 0 ]; then
    proxy=
    for v in http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY; do
      [ -n "${!v:-}" ] && proxy="$proxy $v"
    done
    if command -v gsettings >/dev/null 2>&1; then
      mode=$(gsettings get org.gnome.system.proxy mode 2>/dev/null || true)
      case $mode in "'manual'" | "'auto'") proxy="$proxy GNOME's proxy setting ($mode)" ;; esac
    fi
    kio=$home/.config/kioslaverc
    if [ -r "$kio" ] && grep -qE '^ProxyType=[1-4]' "$kio"; then proxy="$proxy KDE's proxy setting"; fi
    if [ -n "$proxy" ]; then
      note "a proxy is configured (${proxy# }): a proxy resolves names itself, so the block may not apply through it"
    fi
  fi
fi

echo
if [ "$problems" -gt 0 ]; then
  echo "$problems problem(s) found."
  exit 1
fi
echo "No problems found."
