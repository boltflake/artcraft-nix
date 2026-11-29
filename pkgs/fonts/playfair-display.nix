# Playfair Display, which DeckCraft's Paper theme and Editorial font scheme
# name: its two variable files from google/fonts, at the revision nixpkgs'
# google-fonts packages (nixpkgs packages it only inside the whole
# repository).
{
  lib,
  stdenvNoCC,
  fetchurl,
}:
let
  rev = "5bb28733cec313b63fbd415b574b5ae35c8aa8b8";
  file =
    name: hash:
    fetchurl {
      url = "https://raw.githubusercontent.com/google/fonts/${rev}/ofl/playfairdisplay/${
        builtins.replaceStrings [ "[" "]" ] [ "%5B" "%5D" ] name
      }";
      # Brackets aren't allowed in a store path's name.
      name = builtins.replaceStrings [ "[" "]" ] [ "-" "" ] name;
      inherit hash;
    };
  fonts = {
    "PlayfairDisplay[wght].ttf" =
      file "PlayfairDisplay[wght].ttf" "sha256-xA8ik3ZqUDvHDM6eUS74RKTMt8vN55L+LqMdGRkX2NY=";
    "PlayfairDisplay-Italic[wght].ttf" =
      file "PlayfairDisplay-Italic[wght].ttf" "sha256-peJtxeLnf7KAOgvwL9T4HuE27I3qhjzNsMWaJjshN4s=";
  };
  ofl = file "OFL.txt" "sha256-VmvoFPjpbpPfoWEBMxVX62tUZ+ngP2J8CRD+k8oSMA4=";
in
stdenvNoCC.mkDerivation {
  pname = "playfair-display";
  version = "0-unstable-2026-11-08";

  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/share/fonts/truetype $out/share/doc/playfair-display
    ${lib.concatStrings (
      lib.mapAttrsToList (n: f: "cp ${f} $out/share/fonts/truetype/${lib.escapeShellArg n}\n") fonts
    )}
    cp ${ofl} $out/share/doc/playfair-display/OFL.txt
    runHook postInstall
  '';

  meta = {
    description = "Playfair Display, a transitional serif for titles";
    homepage = "https://github.com/clauseggers/Playfair";
    license = lib.licenses.ofl;
    platforms = lib.platforms.all;
  };
}
