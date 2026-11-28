#!/usr/bin/env python3
"""Build the existing classic-script bundle, optionally with an installed Terser.
No npm install is performed. The default is a lossless concatenation.
"""
from pathlib import Path
import argparse, shutil, subprocess, tempfile
ROOT = Path(__file__).resolve().parent
SOURCES = ('geo.js', 'modes.js', 'cli.js', 'cli.startrek.js', 'cli.oregontrail.js', 'xkcd_cli.js', 'fs_expansion.js', 'xkcd_more.js', 'enderos.js')
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--minify', action='store_true', help='Use Terser if installed, otherwise conservative Acorn lexical minification.')
    opts = parser.parse_args()
    bundle = ROOT / 'xkcd_cli_all.min.js'
    combined = '\n;\n'.join((ROOT / f).read_text(encoding='utf-8-sig') for f in SOURCES) + '\n;\n'
    if opts.minify:
        terser = shutil.which('terser')
        if not terser and not shutil.which('node'): parser.error('Terser or Node with Acorn required for minification')
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / 'combined.js'
            dest = Path(tmp) / 'minified.js'
            src.write_text(combined, encoding='utf-8')
            if terser:
                subprocess.run([terser, str(src), '--compress', '--mangle', '--output', str(dest)], check=True)
            else:
                subprocess.run(['node', str(ROOT/'minify.cjs'), str(src), str(dest)], check=True)
            combined = dest.read_text(encoding='utf-8')
    bundle.write_text(combined, encoding='utf-8')
    print(f'{bundle.name}: {bundle.stat().st_size:,} bytes ({"minified" if opts.minify else "unminified concatenation"})')
if __name__ == '__main__': main()
