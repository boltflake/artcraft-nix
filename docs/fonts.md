# Fonts: `programs.artcraft.fonts`

Documents ask for fonts by name, mostly Office's: Aptos, Calibri, Arial,
Times New Roman. Without them, the apps draw the text in a substitute, with
different widths, so lines and pages break in other places. With `enable`,
the module installs the fonts listed in the apps' font menus, default
documents, themes and substitution tables, about 82 MB by default (65 MB
without the unfree ones). The lean choice, the Office fonts and their free
metric twins, is about 24 MB (7.5 MB free):

```nix
programs.artcraft.fonts.include = [ "office" "metric" ];
# or everything but a group or a font:
programs.artcraft.fonts.exclude = [ "lookalikes" ];
# or none at all (the folder below stays):
programs.artcraft.fonts.include = [ ];
# or nothing, folder included:
programs.artcraft.fonts.enable = false;
```

An entry or group name in `fonts.include` or `fonts.exclude` that isn't in
the catalogue below fails evaluation.

## Catalogue

| Group | Entry | Families | Licence | Size |
| --- | --- | --- | --- | --- |
| `office` | `aptos` | Aptos, Aptos Display, Aptos Narrow, Aptos Serif, Aptos Mono | unfree | 5.6 MB |
| | `corefonts` | Arial, Arial Black, Courier New, Georgia, Impact, Tahoma, Times New Roman, Trebuchet MS, Verdana, Comic Sans MS, Andale Mono, Webdings | unfree | 5.4 MB |
| | `vista-fonts` | Calibri, Cambria, Cambria Math, Candara, Consolas, Constantia, Corbel | unfree | 5.6 MB |
| `metric` | `liberation` | Liberation Sans, Serif and Mono (Arial's, Times New Roman's and Courier New's widths) | OFL | 4.2 MB |
| | `liberation-sans-narrow` | Liberation Sans Narrow (Arial Narrow's) | GPL 2.0 | 0.5 MB |
| | `carlito` | Carlito (Calibri's) | OFL | 2.6 MB |
| | `caladea` | Caladea (Cambria's) | Apache 2.0 | 0.2 MB |
| `lookalikes` | `inter` | Inter | OFL | 12.6 MB |
| | `lato` | Lato | OFL | 11.3 MB |
| | `merriweather` | Merriweather | OFL | 2.0 MB |
| | `montserrat` | Montserrat | OFL | 5.5 MB |
| | `nunito-sans` | Nunito Sans | OFL | 2.2 MB |
| | `open-sans` | Open Sans | Apache 2.0 | 2.7 MB |
| | `playfair-display` | Playfair Display | OFL | 0.6 MB |
| | `poppins` | Poppins | OFL | 3.5 MB |
| | `roboto` | Roboto | OFL | 7.8 MB |
| | `tex-gyre-pagella` | TeX Gyre Pagella (a Palatino) | LPPL 1.3c | 0.9 MB |
| `defaults` | `source-sans` | Source Sans 3 | OFL | 3.8 MB |
| | `source-serif` | Source Serif 4 | OFL | 2.4 MB |
| | `jetbrains-mono` | JetBrains Mono | OFL | 2.3 MB |
| `extras` (only by name) | `dejavu`, `noto`, `noto-cjk`, `nanum`, `lxgw-wenkai`, `biz-ud-gothic`, `ibm-plex-sans` | the fallbacks the apps embed already, and IBM Plex Sans (FigCraft's for Sketch files) | free | 408 MB together |

## Provenance and substitutions

Where they come from: GridCraft's font box lists the Office fonts;
WordCraft's default document is in Aptos; DeckCraft's themes use the
`lookalikes`, and its substitution table sends a missing Office font to one
(Segoe UI, Tahoma and Verdana to Inter, Century Gothic and Trebuchet MS to
Montserrat, Garamond and Palatino to Merriweather); WordCraft's sends
Calibri to Carlito, Cambria to Caladea, Arial to Liberation Sans and
Palatino to TeX Gyre Pagella; EffectCraft's sends Arial Narrow to
Liberation Sans Narrow. The `defaults` are WordCraft's, DesignCraft's and
VectorCraft's default text fonts, which DeckCraft otherwise swaps for
others. Where nixpkgs has a font in several formats, only one is kept (as
TTF or OTF, never both), so no face is installed twice.

## Unfree fonts

Unfree fonts (`aptos`, `corefonts`, `vista-fonts`) follow nixpkgs'
`allowUnfree`: without it you get the free ones, and no error. Then an
`include` that names one (or the `office` group) leaves it out with a
warning. `programs.artcraft.fonts.unfree = true` asks for them whatever
`allowUnfree` says: if nixpkgs doesn't allow them, the rebuild stops with
nixpkgs' own unfree error (with `allowUnfreePredicate`, allow
`microsoft-aptos-fonts`, `corefonts` and `vista-fonts`). Aptos comes from
Microsoft's own free download.

## Not packaged

Not packaged, because they can't be: Segoe UI, Helvetica and Helvetica
Neue, Garamond, Century Gothic, Gill Sans, Futura, Avenir, Franklin Gothic,
Palatino, Book Antiqua, Menlo, Monaco, SF Mono, Minion and Myriad, Yu
Gothic, MS Mincho, Microsoft YaHei, Malgun Gothic, PingFang and Hiragino.
The apps already substitute them by name with the fonts above; fontconfig
aliases wouldn't help, since the apps match names themselves.

## The font folder

Six of the apps (WordCraft, GridCraft, DesignCraft, FilmCraft, TextureCraft
and AniCraft) don't read fontconfig, so on NixOS they can't see
`fonts.packages`. They do look in `/usr/local/share/fonts` and
`~/.local/share/fonts`.

- **On NixOS**, the module links `/usr/local/share/fonts/artcraft-nix` to
  the system's fonts (plus flat `carlito`, `liberation` and `dejavu` links
  when those packages are in the folder's font set, so GridCraft's
  fixed-path role loader finds Carlito, Liberation and DejaVu with real
  bold and italic faces), and you no longer need copies of them in
  `~/.local/share/fonts`. `fonts.folder` picks what the link shows: `"all"`
  of `fonts.packages` (the default), only the `"artcraft"` fonts, or
  `"none"`. Nothing already in `/usr/local/share/fonts` is changed.
- **On Home Manager**, `fonts.folder` defaults to `"artcraft"` (or
  `"none"`) and links `~/.local/share/fonts/artcraft-nix` (plus flat
  `carlito`, `liberation` and `dejavu` links when present) via
  `xdg.dataFile`, requiring no root. Note that GridCraft's fixed-path role
  loader currently checks `/usr/local/share/fonts` rather than
  `~/.local/share/fonts` for its built-in cell roles, while the apps'
  installed-font scanner reads `~/.local/share/fonts`.
- **Limit:** GridCraft's Python cells run in a sandbox that can't follow
  the link, so their plots don't get these fonts.

## Without the module

`packages.<system>.fonts` (`pkgs.artcraft-nix.fonts` through the overlay)
is the default selection's free fonts;
`.override { include = [ … ]; exclude = [ … ]; unfree = true; }` changes it
(unfree needs `allowUnfree`). Put it in `fonts.packages`; the folder is the
module's.

Back to [README](../README.md#the-nixos-module).
