# The fonts programs.artcraft.fonts installs (pkgs/fonts builds them): the
# families listed in the apps' font lists, document defaults, themes and
# substitution tables, read from their sources (the README's "Fonts" has
# the list, with where each name comes from).
#
#   group:    office (the real Office fonts, unfree), metric (free fonts with
#             the Office fonts' metrics), lookalikes (the free families the
#             apps' themes and substitution tables name), defaults (the apps'
#             own default document fonts) or extras (fallbacks the apps
#             already embed: only when asked for by name)
#   unfree:   installed only with programs.artcraft.fonts.unfree
#   package:  pkgs -> the package
#   keep:     when set, only these files of it (globs under the package),
#             copied into one artcraft-nix-fonts package, so the rest of it
#             (other formats of the same faces) isn't kept on disk
#   families: what the `font-catalogue` check (and ci.fontsUnfree) holds the
#             package to: each name is a family name of one of its faces
#
# Everything here is plain data and functions of pkgs, so the module's
# option types can list the names without evaluating a package.
rec {
  entries = {
    aptos = {
      group = "office";
      unfree = true;
      package = pkgs: pkgs.callPackage ../pkgs/fonts/aptos.nix { };
      families = [
        "Aptos"
        "Aptos Display"
        "Aptos Narrow"
        "Aptos Serif"
        "Aptos Mono"
      ];
    };
    corefonts = {
      group = "office";
      unfree = true;
      package = pkgs: pkgs.corefonts;
      families = [
        "Andale Mono"
        "Arial"
        "Arial Black"
        "Comic Sans MS"
        "Courier New"
        "Georgia"
        "Impact"
        "Tahoma"
        "Times New Roman"
        "Trebuchet MS"
        "Verdana"
        "Webdings"
      ];
    };
    vista-fonts = {
      group = "office";
      unfree = true;
      package = pkgs: pkgs.vista-fonts;
      families = [
        "Calibri"
        "Cambria"
        "Cambria Math"
        "Candara"
        "Consolas"
        "Constantia"
        "Corbel"
      ];
    };

    liberation = {
      group = "metric";
      package = pkgs: pkgs.liberation_ttf;
      families = [
        "Liberation Sans"
        "Liberation Serif"
        "Liberation Mono"
      ];
    };
    liberation-sans-narrow = {
      group = "metric";
      package = pkgs: pkgs.liberation-sans-narrow;
      families = [ "Liberation Sans Narrow" ];
    };
    carlito = {
      group = "metric";
      package = pkgs: pkgs.carlito;
      families = [ "Carlito" ];
    };
    caladea = {
      group = "metric";
      package = pkgs: pkgs.caladea;
      families = [ "Caladea" ];
    };

    inter = {
      group = "lookalikes";
      package = pkgs: pkgs.inter;
      # The static faces: the variable files are named "Inter Variable".
      keep = [ "share/fonts/truetype/Inter.ttc" ];
      families = [ "Inter" ];
    };
    lato = {
      group = "lookalikes";
      package = pkgs: pkgs.lato;
      families = [ "Lato" ];
    };
    merriweather = {
      group = "lookalikes";
      package = pkgs: pkgs.merriweather;
      keep = [ "share/fonts/opentype/Merriweather-*.otf" ];
      families = [ "Merriweather" ];
    };
    montserrat = {
      group = "lookalikes";
      package = pkgs: pkgs.montserrat;
      keep = [ "share/fonts/otf/Montserrat-*.otf" ];
      families = [ "Montserrat" ];
    };
    nunito-sans = {
      group = "lookalikes";
      package = pkgs: pkgs.nunito-sans;
      keep = [ "share/fonts/truetype/NunitoSans/static/NunitoSans-*.ttf" ];
      families = [ "Nunito Sans" ];
    };
    open-sans = {
      group = "lookalikes";
      package = pkgs: pkgs.open-sans;
      families = [ "Open Sans" ];
    };
    playfair-display = {
      group = "lookalikes";
      package = pkgs: pkgs.callPackage ../pkgs/fonts/playfair-display.nix { };
      families = [ "Playfair Display" ];
    };
    poppins = {
      group = "lookalikes";
      package = pkgs: pkgs.poppins;
      families = [ "Poppins" ];
    };
    roboto = {
      group = "lookalikes";
      package = pkgs: pkgs.roboto;
      families = [ "Roboto" ];
    };
    tex-gyre-pagella = {
      group = "lookalikes";
      package = pkgs: pkgs.tex-gyre.pagella;
      families = [ "TeX Gyre Pagella" ];
    };

    jetbrains-mono = {
      group = "defaults";
      package = pkgs: pkgs.jetbrains-mono;
      keep = [ "share/fonts/opentype/JetBrainsMono-*.otf" ];
      families = [ "JetBrains Mono" ];
    };
    source-sans = {
      group = "defaults";
      package = pkgs: pkgs.source-sans;
      keep = [ "share/fonts/opentype/SourceSans3-*.otf" ];
      families = [ "Source Sans 3" ];
    };
    source-serif = {
      group = "defaults";
      package = pkgs: pkgs.source-serif;
      # The text size only: the Caption, SmText, Subhead and Display sizes
      # are families of their own, which no app names.
      keep = [ "share/fonts/opentype/SourceSerif4-*.otf" ];
      families = [ "Source Serif 4" ];
    };

    biz-ud-gothic = {
      group = "extras";
      package = pkgs: pkgs.biz-ud-gothic;
      families = [
        "BIZ UDGothic"
        "BIZ UDPGothic"
      ];
    };
    dejavu = {
      group = "extras";
      package = pkgs: pkgs.dejavu_fonts;
      families = [
        "DejaVu Sans"
        "DejaVu Serif"
        "DejaVu Sans Mono"
      ];
    };
    ibm-plex-sans = {
      group = "extras";
      package = pkgs: pkgs.ibm-plex.override { families = [ "sans" ]; };
      keep = [ "share/fonts/opentype/IBMPlexSans-*.otf" ];
      families = [ "IBM Plex Sans" ];
    };
    lxgw-wenkai = {
      group = "extras";
      package = pkgs: pkgs.lxgw-wenkai;
      families = [ "LXGW WenKai" ];
    };
    nanum = {
      group = "extras";
      package = pkgs: pkgs.nanum;
      families = [ "NanumGothic" ];
    };
    noto = {
      group = "extras";
      package = pkgs: pkgs.noto-fonts;
      families = [
        "Noto Sans"
        "Noto Serif"
      ];
    };
    noto-cjk = {
      group = "extras";
      package = pkgs: pkgs.noto-fonts-cjk-sans;
      families = [ "Noto Sans CJK SC" ];
    };
  };

  # Each group's entries, by name.
  groups = builtins.foldl' (
    acc: n:
    let
      g = entries.${n}.group;
    in
    acc // { ${g} = (acc.${g} or [ ]) ++ [ n ]; }
  ) { } (builtins.attrNames entries);

  # What `include = null` installs.
  defaultGroups = [
    "office"
    "metric"
    "lookalikes"
    "defaults"
  ];

  # Every name `include` and `exclude` take: the entries and the groups.
  names = builtins.attrNames entries ++ builtins.attrNames groups;

  isUnfree = n: entries.${n}.unfree or false;

  # The entries to install, in name order, and the unfree ones an explicit
  # `include` asked for that `unfree = false` leaves out.
  select =
    {
      include ? null,
      exclude ? [ ],
      unfree ? false,
    }:
    let
      expand = n: groups.${n} or [ n ];
      asked = builtins.concatMap expand (if include == null then defaultGroups else include);
      removed = builtins.concatMap expand exclude;
      wanted = builtins.filter (n: builtins.elem n asked && !builtins.elem n removed) (
        builtins.attrNames entries
      );
    in
    {
      entries = builtins.filter (n: unfree || !isUnfree n) wanted;
      droppedUnfree = if include == null || unfree then [ ] else builtins.filter isUnfree wanted;
    };
}
