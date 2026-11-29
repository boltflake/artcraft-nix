# Microsoft's Aptos family (Aptos, Display, Narrow, Serif and Mono), the
# default Office font since 2023: the free download Microsoft publishes,
# as shipped. Unfree (its EULA travels with it, in share/doc).
{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:
stdenvNoCC.mkDerivation {
  pname = "microsoft-aptos-fonts";
  # The fonts' own date in the archive.
  version = "2024-05-29";

  src = fetchurl {
    url = "https://download.microsoft.com/download/8/6/0/860a94fa-7feb-44ef-ac79-c072d9113d69/Microsoft%20Aptos%20Fonts.zip";
    # `%20` isn't allowed in a store path's name.
    name = "microsoft-aptos-fonts.zip";
    hash = "sha256-ZSj9Eg5xmp+YXpQhTspoh9FlO4hFaRankqYwsC6VsCU=";
  };

  nativeBuildInputs = [ unzip ];
  sourceRoot = ".";

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    install -Dm444 -t $out/share/fonts/truetype *.ttf
    install -Dm444 -t $out/share/doc/microsoft-aptos-fonts *.rtf
    runHook postInstall
  '';

  meta = {
    description = "Microsoft's Aptos fonts (Aptos, Aptos Display, Narrow, Serif and Mono)";
    homepage = "https://www.microsoft.com/en-us/download/details.aspx?id=106087";
    license = lib.licenses.unfree;
    platforms = lib.platforms.all;
  };
}
