# The fonts lib/fonts.nix lists, for a selection (programs.artcraft.fonts's
# include, exclude and unfree): one environment of them (share/fonts), with
# passthru.packages, what the module puts in fonts.packages.
#
# An entry with `keep` is trimmed: only those files are copied, as real
# files, into one package (artcraft-nix-fonts), so its full package is only
# a build input and other formats of the same faces don't stay on disk.
# Every other entry is nixpkgs' own package (or ours), as is, sharing its
# store path with anything else that installs it.
{
  lib,
  pkgs,
  buildEnv,
  runCommand,
  include ? null,
  exclude ? [ ],
  unfree ? false,
}:
let
  catalogue = import ../../lib/fonts.nix;
  selection = catalogue.select { inherit include exclude unfree; };
  chosen = map (n: { inherit n; } // catalogue.entries.${n}) selection.entries;
  trimmed = builtins.filter (e: e ? keep) chosen;
  whole = builtins.filter (e: !(e ? keep)) chosen;

  artcraft-nix-fonts = runCommand "artcraft-nix-fonts" { } (
    lib.concatMapStrings (e: ''
      dir=$out/share/fonts/artcraft-nix/${e.n}
      mkdir -p $dir
      found=0
      for f in ${lib.concatMapStringsSep " " (g: "${e.package pkgs}/${g}") e.keep}; do
        [ -f "$f" ] || continue
        cp -L "$f" $dir/
        found=1
      done
      # A nixpkgs bump that moved the files: fail here, not quietly install
      # nothing.
      [ $found = 1 ] || { echo "${e.n}: no file matches ${toString e.keep}"; exit 1; }
    '') trimmed
  );

  packages = map (e: e.package pkgs) whole ++ lib.optional (trimmed != [ ]) artcraft-nix-fonts;
in
buildEnv {
  name = "artcraft-nix-font-set";
  paths = packages;
  pathsToLink = [ "/share/fonts" ];
  # Always there, also for an empty selection.
  postBuild = "mkdir -p $out/share/fonts";
  passthru = {
    inherit packages;
    inherit (selection) entries droppedUnfree;
    # The trimmed entries' copies, or null (for the font-catalogue check).
    trimmed = if trimmed != [ ] then artcraft-nix-fonts else null;
  };
  meta = {
    description = "The fonts listed in the ArtCraft apps";
    platforms = lib.platforms.all;
  };
}
