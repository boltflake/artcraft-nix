# Companion helper for Craft Anything's Deep mode (Ghidra) on NixOS.
#
# Craft Anything searches PATH for `analyzeHeadless` (whereas nixpkgs' ghidra
# exposes `ghidra-analyzeHeadless`), canonicalizes it and walks up two
# directories to:
#   - parse the Ghidra version from the directory name (`ghidra_<ver>_*`);
#   - read `JAVA_HOME_OVERRIDE` from the sibling `support/launch.properties`
#     (so Java 25 is found even without an ambient JDK or with an older JDK on
#     PATH / JAVA_HOME);
#   - check `Ghidra/Features/Decompiler/os/<platform>/decompile` (which
#     nixpkgs' source-built `ghidra` ships on both x86_64 and aarch64, unlike
#     `ghidra-bin`).
#
# Keeping this in a separate opt-in tool leaves `craft-anything` itself
# untouched (preserving its as-shipped contract) and exports only
# `bin/analyzeHeadless`, leaving the user's global `java` and `ghidra`
# installations alone.
{
  lib,
  runCommand,
  runtimeShell,
  ghidra,
  jdk25,
  coreutils,
}:
let
  javaHome = jdk25.home;
  installDir = "lib/ghidra_${ghidra.version}_NIX";
  launcher = "${ghidra}/lib/ghidra/support/analyzeHeadless";
  coreutilsBin = lib.makeBinPath [ coreutils ];
in
runCommand "craft-anything-ghidra-${ghidra.version}"
  {
    pname = "craft-anything-ghidra";
    inherit (ghidra) version;

    passthru = {
      inherit ghidra jdk25 javaHome;
    };

    meta = {
      description = "Exposes nixpkgs' Ghidra (with OpenJDK 25) as analyzeHeadless for Craft Anything's Deep mode";
      homepage = ghidra.meta.homepage or "https://github.com/boltflake/artcraft-nix";
      license = [
        lib.licenses.mit
        lib.licenses.asl20
      ];
      platforms = lib.intersectLists lib.platforms.linux (ghidra.meta.platforms or lib.platforms.linux);
      mainProgram = "analyzeHeadless";
    };
  }
  ''
    test -x ${lib.escapeShellArg launcher} \
      || { echo "missing Ghidra analyzeHeadless at ${launcher}" >&2; exit 1; }
    test -d ${lib.escapeShellArg "${ghidra}/lib/ghidra/Ghidra"} \
      || { echo "missing Ghidra tree at ${ghidra}/lib/ghidra/Ghidra" >&2; exit 1; }
    test -x ${lib.escapeShellArg "${javaHome}/bin/java"} \
      || { echo "missing JDK 25 java binary at ${javaHome}/bin/java" >&2; exit 1; }
    test -x ${lib.escapeShellArg "${javaHome}/bin/javac"} \
      || { echo "missing JDK 25 javac binary at ${javaHome}/bin/javac" >&2; exit 1; }
    test -r ${lib.escapeShellArg "${javaHome}/release"} \
      || { echo "missing JDK 25 release file at ${javaHome}/release" >&2; exit 1; }

    support="$out/${installDir}/support"
    mkdir -p "$out/bin" "$support"

    ln -s ${lib.escapeShellArg "${ghidra}/lib/ghidra/Ghidra"} "$out/${installDir}/Ghidra"

    cat > "$support/launch.properties" <<'EOF'
    JAVA_HOME_OVERRIDE=${javaHome}
    EOF

    cat > "$support/analyzeHeadless" <<'EOF'
    #!${runtimeShell}
    # artcraft-nix: craft-anything-ghidra
    export JAVA_HOME=${lib.escapeShellArg javaHome}
    export PATH="''${PATH:+$PATH:}${coreutilsBin}"
    exec ${lib.escapeShellArg launcher} "$@"
    EOF
    chmod +x "$support/analyzeHeadless"

    ln -s "../${installDir}/support/analyzeHeadless" "$out/bin/analyzeHeadless"
  ''
