# Real non-mock integration test for `craft-anything-ghidra` + `craft-anything`
# (under `legacyPackages.<system>.ci.craftAnythingGhidra`):
#   1. Verifies `craft-anything-cli --json engines-list` and `doctor` recognize
#      the Nix-provided `analyzeHeadless` (source=PATH, state=ready, version,
#      java.kind=override, decompiler_missing=null).
#   2. Compiles a tiny unstripped C program and runs real Deep mode
#      decompilation (`--deep --json native-function-pseudocode`), proving
#      Ghidra itself starts, runs its native decompiler, and produces pseudo-C
#      without falling back to the built-in lifter — both on a bare PATH with
#      no ambient Java and with a hostile ambient JAVA_HOME pointing to a fake
#      JDK 21.
#   3. Verifies `artcraft-nix doctor` reports the Deep mode setup cleanly.
{
  lib,
  runCommand,
  stdenv,
  jq,
  craft-anything,
  craft-anything-ghidra,
  doctor,
}:
let
  ghidraVersion = craft-anything-ghidra.version;
  javaHome = craft-anything-ghidra.passthru.javaHome;
  fixture = runCommand "craft-anything-ghidra-fixture" { nativeBuildInputs = [ stdenv.cc ]; } ''
    cat > hello.c <<'EOF'
    #include <stdio.h>
    int compute_answer(int x) { return x * 6 + 7; }
    int main(void) {
      int v = compute_answer(6);
      printf("%d\n", v);
      return v - 43;
    }
    EOF
    $CC -O0 -g -o "$out" hello.c
  '';
in
runCommand "craft-anything-ghidra-test"
  {
    nativeBuildInputs = [ jq ];
    meta.platforms = craft-anything-ghidra.meta.platforms;
  }
  ''
    set -euo pipefail
    work=$(mktemp -d)

    # 1. Clean environment: only craft-anything-ghidra + craft-anything on PATH,
    #    no ambient Java or coreutils on PATH.
    h1="$work/home-clean"
    mkdir -p "$h1/config" "$h1/data" "$h1/cache" "$h1/tmp"
    env -i \
      HOME="$h1" \
      XDG_CONFIG_HOME="$h1/config" \
      XDG_DATA_HOME="$h1/data" \
      XDG_CACHE_HOME="$h1/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h1/ca-config" \
      TMPDIR="$h1/tmp" \
      PATH=${lib.escapeShellArg "${craft-anything-ghidra}/bin:${craft-anything}/bin"} \
      craft-anything-cli --json engines-list > "$work/engines.json"

    jq -e \
      --arg ver ${lib.escapeShellArg ghidraVersion} \
      --arg jhome ${lib.escapeShellArg javaHome} \
      '
        (.result.engines[] | select(.id == "ghidra")) as $g |
        ($g.found | type == "string") and
        $g.source == "PATH" and
        $g.state == "ready" and
        $g.version == $ver and
        $g.java.kind == "override" and
        $g.java.dir == $jhome and
        $g.decompiler_missing == null
      ' "$work/engines.json"

    env -i \
      HOME="$h1" \
      XDG_CONFIG_HOME="$h1/config" \
      XDG_DATA_HOME="$h1/data" \
      XDG_CACHE_HOME="$h1/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h1/ca-config" \
      TMPDIR="$h1/tmp" \
      PATH=${lib.escapeShellArg "${craft-anything-ghidra}/bin:${craft-anything}/bin"} \
      craft-anything-cli --json doctor > "$work/ca-doctor.json"

    jq -e '
      (.checks[] | select(.name == "engine:ghidra") | .status == "ok") and
      (.checks[] | select(.name == "engine:ghidra-java") | .status == "ok")
    ' "$work/ca-doctor.json"

    # 2. Real Deep mode decompilation on a bare PATH (no ambient Java).
    env -i \
      HOME="$h1" \
      XDG_CONFIG_HOME="$h1/config" \
      XDG_DATA_HOME="$h1/data" \
      XDG_CACHE_HOME="$h1/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h1/ca-config" \
      TMPDIR="$h1/tmp" \
      PATH=${lib.escapeShellArg "${craft-anything-ghidra}/bin:${craft-anything}/bin"} \
      craft-anything-cli --deep --json native-function-pseudocode ${fixture} --function main \
      > "$work/deep-clean.json"

    jq -e '
      .environment.engine == "ghidra"
      and (.result.deep_engine_unavailable == null)
      and (.result.pseudo_code | type == "string" and length > 0)
    ' "$work/deep-clean.json"

    # 3. Hostile ambient JAVA_HOME + PATH pointing at a broken JDK 21:
    #    companion override must still win for both discovery and execution.
    mkdir -p "$work/fake-jdk21/bin"
    echo 'JAVA_VERSION="21.0.5"' > "$work/fake-jdk21/release"
    printf '#!%s\necho "wrong java" >&2\nexit 1\n' ${lib.escapeShellArg stdenv.shell} > "$work/fake-jdk21/bin/java"
    chmod +x "$work/fake-jdk21/bin/java"

    h2="$work/home-jdk21"
    mkdir -p "$h2/config" "$h2/data" "$h2/cache" "$h2/tmp"
    env -i \
      HOME="$h2" \
      XDG_CONFIG_HOME="$h2/config" \
      XDG_DATA_HOME="$h2/data" \
      XDG_CACHE_HOME="$h2/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h2/ca-config" \
      TMPDIR="$h2/tmp" \
      JAVA_HOME="$work/fake-jdk21" \
      PATH="$work/fake-jdk21/bin:${craft-anything-ghidra}/bin:${craft-anything}/bin" \
      craft-anything-cli --json engines-list > "$work/engines-jdk21.json"

    jq -e '
      (.result.engines[] | select(.id == "ghidra")) as $g |
      $g.state == "ready" and $g.java.kind == "override"
    ' "$work/engines-jdk21.json"

    env -i \
      HOME="$h2" \
      XDG_CONFIG_HOME="$h2/config" \
      XDG_DATA_HOME="$h2/data" \
      XDG_CACHE_HOME="$h2/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h2/ca-config" \
      TMPDIR="$h2/tmp" \
      JAVA_HOME="$work/fake-jdk21" \
      PATH="$work/fake-jdk21/bin:${craft-anything-ghidra}/bin:${craft-anything}/bin" \
      craft-anything-cli --json doctor > "$work/ca-doctor-jdk21.json"

    jq -e '
      (.checks[] | select(.name == "engine:ghidra") | .status == "ok") and
      (.checks[] | select(.name == "engine:ghidra-java") | .status == "ok")
    ' "$work/ca-doctor-jdk21.json"

    env -i \
      HOME="$h2" \
      XDG_CONFIG_HOME="$h2/config" \
      XDG_DATA_HOME="$h2/data" \
      XDG_CACHE_HOME="$h2/cache" \
      CRAFT_ANYTHING_CONFIG_DIR="$h2/ca-config" \
      TMPDIR="$h2/tmp" \
      JAVA_HOME="$work/fake-jdk21" \
      PATH="$work/fake-jdk21/bin:${craft-anything-ghidra}/bin:${craft-anything}/bin" \
      craft-anything-cli --deep --json native-function-pseudocode ${fixture} --function main \
      > "$work/deep-jdk21.json"

    jq -e '
      .environment.engine == "ghidra"
      and (.result.deep_engine_unavailable == null)
      and (.result.pseudo_code | type == "string" and length > 0)
    ' "$work/deep-jdk21.json"

    # 4. artcraft-nix doctor recognizes the real packages cleanly.
    mkdir -p "$work/root/etc" "$work/root/run/opengl-driver/lib" \
      "$work/root/run/opengl-driver/share/vulkan/icd.d" "$work/stubs"
    touch "$work/root/etc/NIXOS"
    echo '{}' > "$work/root/run/opengl-driver/share/vulkan/icd.d/lvp.json"
    printf '127.0.0.1 localhost\n::1 localhost\n' > "$work/root/etc/hosts"
    printf '#!%s\nexit 0\n' ${lib.escapeShellArg stdenv.shell} > "$work/stubs/dbus-send"
    chmod +x "$work/stubs/dbus-send"

    env -i \
      HOME="$h1" \
      ARTCRAFT_DOCTOR_ROOT="$work/root" \
      PATH="$work/stubs:${craft-anything-ghidra}/bin:${craft-anything}/bin" \
      ${doctor}/bin/artcraft-nix doctor > "$work/doctor.out" 2>&1
    cat "$work/doctor.out"
    grep -qF "ok: analyzeHeadless: artcraft-nix's (Ghidra ${ghidraVersion}" "$work/doctor.out"
    grep -qF "No problems found." "$work/doctor.out"

    touch "$out"
  ''
