# font-catalogue: every lib/fonts.nix entry in `groups` holds the families it
# says it does (fc-scan, every family name of every face: Aptos Display is a
# legacy name), and the set has no face twice (the same family and style
# from two files, as a TTF and an OTF copy would be). A trimmed entry is
# checked as installed: its copies. The default suite checks the free
# groups; ci.fontsUnfree (branch CI only, so the update runs never wait on
# sourceforge or Microsoft) the unfree one. The `extras` are only evaluated
# (they're hundreds of MB, and the apps embed them anyway).
{
  lib,
  pkgs,
  runCommand,
  fontconfig,
  makeFontsConf,
  name ? "font-catalogue",
  groups ? [
    "metric"
    "lookalikes"
    "defaults"
  ],
  unfree ? false,
}:
let
  catalogue = import ./fonts.nix;
  set = pkgs.callPackage ../pkgs/fonts {
    include = groups;
    inherit unfree;
  };
  dirOf =
    n:
    let
      e = catalogue.entries.${n};
    in
    if e ? keep then "${set.passthru.trimmed}/share/fonts/artcraft-nix/${n}" else "${e.package pkgs}";
  # Evaluated only: each extra is a package (its derivation evaluates).
  extrasEvaluate = lib.all (
    n: lib.hasSuffix ".drv" (catalogue.entries.${n}.package pkgs).drvPath
  ) catalogue.groups.extras;
in
assert extrasEvaluate;
assert set.passthru.entries != [ ];
runCommand name { nativeBuildInputs = [ fontconfig.bin ]; } ''
  set -u
  export XDG_CACHE_HOME=$TMPDIR FONTCONFIG_FILE=${makeFontsConf { fontDirectories = [ ]; }}
  failed=0
  faces() { find -L "$1" -type f \( -iname '*.ttf' -o -iname '*.otf' -o -iname '*.ttc' -o -iname '*.otc' \) -print0; }
  ${lib.concatMapStrings (n: ''
    names=$(faces ${dirOf n} | xargs -0 fc-scan --format '%{family}\n' | tr ',' '\n' | sort -u)
    for f in ${lib.escapeShellArgs catalogue.entries.${n}.families}; do
      if grep -qxF -- "$f" <<<"$names"; then
        echo "ok: ${n} has $f"
      else
        echo "FAILED: ${n} has no family $f (it has: $(tr '\n' ',' <<<"$names"))"
        failed=1
      fi
    done
  '') set.passthru.entries}
  # A variable font's whole-axes face (variable=True) isn't one of its
  # styles: its named instances are.
  dupes=$(faces ${set}/share/fonts | xargs -0 fc-scan --format '%{family[0]}|%{style[0]}|%{variable}\n' \
    | grep -v '|True$' | sort | uniq -d)
  if [ -n "$dupes" ]; then
    echo "FAILED: faces installed twice:"
    echo "$dupes"
    failed=1
  else
    echo "ok: no face twice"
  fi
  [ $failed = 0 ] && touch $out
''
