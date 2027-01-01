#!/usr/bin/env python3
"""Packs mcp/ into mcp/kringo.mcpb, the file that installs the link in the Claude app (a zip).

Run `python3 tools/pack_mcpb.py` after every change in mcp/; tools/check.py reports a package that is out of date.
"""
import io, json, os, re, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'mcp', 'kringo.mcpb')


def manifest():
    """The manifest with the list of tools taken from server/tools.js."""
    m = json.load(open(os.path.join(ROOT, 'mcp', 'manifest.json'), encoding='utf-8'))
    text = open(os.path.join(ROOT, 'mcp', 'server', 'tools.js'), encoding='utf-8').read()
    m['tools'] = [{'name': n, 'description': d} for n, d in re.findall(r"^  tool\('(\w+)', '([^']*)'", text, re.M)]
    return json.dumps(m, ensure_ascii=False, indent=2)


def package():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_STORED) as z:
        def add(name, data):
            z.writestr(zipfile.ZipInfo(name, (2027, 1, 1, 0, 0, 0)), data)  # fixed date: same input, same file
        add('manifest.json', manifest())
        add('icon.png', open(os.path.join(ROOT, 'icons', 'gebouw-512.png'), 'rb').read())
        for f in ('index.js', 'tools.js'):
            add('server/' + f, open(os.path.join(ROOT, 'mcp', 'server', f), 'rb').read())
    return buf.getvalue()


if __name__ == '__main__':
    with open(OUT, 'wb') as f:
        f.write(package())
    print(f'{os.path.relpath(OUT, ROOT)} ({os.path.getsize(OUT) // 1024} kB)')
