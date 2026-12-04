# The font folder, in a NixOS VM (programs.artcraft.fonts.folder): WordCraft
# looks only in /usr/share/fonts, /usr/local/share/fonts and the home font
# folders, so a font in fonts.packages reaches it only through
# /usr/local/share/fonts/artcraft-nix. Each machine converts a document
# whose text asks for Caladea (a `metric` font WordCraft doesn't embed) to
# PDF, and pdffonts says which font WordCraft drew it with. Comic Neue,
# installed by the machine itself in fonts.packages, shows what "all" and
# "artcraft" put in the folder. Too heavy for `checks` (it needs KVM):
#
#   nix build .#legacyPackages.x86_64-linux.ci.vmTests.fonts
{ self, pkgs }:
let
  doc =
    pkgs.runCommand "caladea.docx"
      { nativeBuildInputs = [ (pkgs.python3.withPackages (p: [ p.python-docx ])) ]; }
      ''
        python3 -c '
        import sys
        from docx import Document
        d = Document()
        d.add_paragraph().add_run("Set in Caladea, found by name").font.name = "Caladea"
        d.save(sys.argv[1])
        ' $out
      '';
  # A font outside share/fonts (fontconfig finds it: the folder must too),
  # and two packages with a file of the same name (both must stay).
  oddLayout = pkgs.runCommand "odd-layout-font" { } ''
    mkdir -p $out/fonts
    cp ${pkgs.comic-neue}/share/fonts/opentype/ComicNeueAngular-Bold.otf $out/fonts/OddLayout.otf
  '';
  same =
    n: f:
    pkgs.runCommand "same-name-font-${n}" { } ''
      mkdir -p $out/share/fonts
      cp ${pkgs.comic-neue}/share/fonts/opentype/${f} $out/share/fonts/Same.otf
    '';
  machine =
    folder:
    { ... }:
    {
      imports = [ self.nixosModules.default ];
      programs.artcraft = {
        enable = true;
        apps = [ "wordcraft" ];
        fonts = {
          include = [ "metric" ];
          inherit folder;
        };
      };
      fonts.packages = [
        pkgs.comic-neue
        pkgs.dejavu_fonts
        oddLayout
        (same "a" "ComicNeueAngular-BoldItalic.otf")
        (same "b" "ComicNeueAngular-Bold.otf")
      ];
      environment.systemPackages = [ pkgs.poppler-utils ];
      virtualisation.memorySize = 2048;
    };
in
pkgs.testers.runNixOSTest {
  name = "artcraft-fonts-folder";
  nodes = {
    everyfont = machine "all";
    ourfonts = machine "artcraft";
    nofolder = machine "none";
  };
  testScript = ''
    start_all()
    link = "/usr/local/share/fonts/artcraft-nix"

    def drawn_with(m):
        m.succeed("wordcraft-cli convert ${doc} /tmp/out.pdf")
        return m.succeed("pdffonts /tmp/out.pdf")

    for m in [everyfont, ourfonts, nofolder]:
        m.wait_for_unit("multi-user.target")

    with subtest("folder = all: the link, every font in fonts.packages, and WordCraft finds Caladea"):
        assert everyfont.succeed(f"readlink {link}").strip() == "/etc/artcraft-nix/fonts"
        everyfont.succeed("test -f /usr/local/share/fonts/carlito/Carlito-Bold.ttf")
        everyfont.succeed("test -f /usr/local/share/fonts/liberation/LiberationSans-Bold.ttf")
        everyfont.succeed("test -f /usr/local/share/fonts/dejavu/DejaVuSans-Bold.ttf")
        everyfont.succeed(f"find -L {link}/ -name 'Caladea-Regular.ttf' | grep -q .")
        everyfont.succeed(f"find -L {link}/ -iname 'ComicNeue*' | grep -q .")
        everyfont.succeed(f"find -L {link}/ -name OddLayout.otf | grep -q .")
        assert everyfont.succeed(f"find -L {link}/ -name Same.otf | wc -l").strip() == "2"
        fonts = drawn_with(everyfont)
        assert "Caladea" in fonts, fonts

    with subtest("folder = artcraft: only the module's fonts"):
        ourfonts.succeed("test -f /usr/local/share/fonts/carlito/Carlito-Bold.ttf")
        ourfonts.succeed("test -f /usr/local/share/fonts/liberation/LiberationSans-Bold.ttf")
        ourfonts.fail("test -e /usr/local/share/fonts/dejavu")
        ourfonts.succeed(f"find -L {link}/ -name 'Caladea-Regular.ttf' | grep -q .")
        ourfonts.fail(f"find -L {link}/ -iname 'ComicNeue*' | grep -q .")
        fonts = drawn_with(ourfonts)
        assert "Caladea" in fonts, fonts

    with subtest("tmpfiles leaves an admin's folder and its mode alone"):
        ourfonts.succeed(
            f"rm {link} && mkdir {link} && touch {link}/sentinel.ttf"
            " && chmod 700 /usr/local/share/fonts && systemd-tmpfiles --create"
        )
        ourfonts.succeed(f"test -f {link}/sentinel.ttf && test ! -L {link}")
        assert ourfonts.succeed("stat -c %a /usr/local/share/fonts").strip() == "700"

    with subtest("folder = none: no folder, and WordCraft can't find Caladea (the control)"):
        nofolder.fail(f"test -e {link}")
        nofolder.fail("test -e /etc/artcraft-nix/fonts")
        nofolder.fail("test -e /usr/local/share/fonts/carlito")
        nofolder.fail("test -e /etc/artcraft-nix/role-fonts")
        fonts = drawn_with(nofolder)
        assert "Caladea" not in fonts, fonts
  '';
}
