#!/usr/bin/env python3
"""Static verifier for the Windows-cross-built macOS arm64 zip.

Not a substitute for launching on a real Mac. Checks:
zip integrity, 14 Framework symlinks (Unix S_IFLNK entries), arm64 Mach-O,
LC_CODE_SIGNATURE, Info.plist branding/version, native deps, no win32 native
packages/exes in the app runtime, and the readme.
"""
import json
import plistlib
import posixpath
import struct
import sys
import zipfile

BUNDLE = '阅流.app'


def macho_arch(data: bytes) -> str:
    if data[:4] == b'\xcf\xfa\xed\xfe':
        cpu = struct.unpack('<I', data[4:8])[0]
        return {0x0100000C: 'arm64', 0x01000007: 'x86_64'}.get(cpu, hex(cpu))
    if data[:4] == b'\xca\xfe\xba\xbe':
        return 'fat'
    return data[:4].hex()


def has_code_signature(data: bytes) -> bool:
    if data[:4] != b'\xcf\xfa\xed\xfe':
        return False
    ncmds = struct.unpack('<I', data[16:20])[0]
    off = 32
    for _ in range(ncmds):
        cmd, size = struct.unpack('<II', data[off:off + 8])
        if cmd == 0x1D:
            return True
        off += size
    return False


def resolve_symlink(path: str, sym: dict, depth: int = 0) -> str:
    if depth > 12:
        return path
    parts = path.split('/')
    base = ''
    for idx, part in enumerate(parts):
        cur = (base + '/' + part).lstrip('/')
        if cur in sym:
            tgt = sym[cur]
            newp = posixpath.normpath(posixpath.join(posixpath.dirname(cur), tgt))
            rest = '/'.join(parts[idx + 1:])
            nxt = newp + (('/' + rest) if rest else '')
            return resolve_symlink(nxt.lstrip('/'), sym, depth + 1)
        base = cur
    return base


def main() -> int:
    if len(sys.argv) != 2:
        print('usage: verify_mac_zip.py <zip>')
        return 2
    path = sys.argv[1]
    z = zipfile.ZipFile(path)
    names = z.namelist()
    nameset = set(names)
    errors = []
    lines = []

    def p(*a):
        lines.append(' '.join(str(x) for x in a))

    p('entries', len(names), 'testzip', z.testzip())
    if z.testzip() is not None:
        errors.append('zip testzip failed')

    info = plistlib.loads(z.read(f'{BUNDLE}/Contents/Info.plist'))
    for k in (
        'CFBundleDisplayName', 'CFBundleName', 'CFBundleIdentifier',
        'CFBundleIconFile', 'CFBundleShortVersionString', 'CFBundleVersion',
        'LSMinimumSystemVersion', 'NSHighResolutionCapable',
    ):
        p('plist', k, '=', repr(info.get(k)))
    if info.get('CFBundleDisplayName') != '阅流' or info.get('CFBundleName') != '阅流':
        errors.append('Info.plist display name is not 阅流')
    if info.get('CFBundleIdentifier') != 'cn.bit-helper.gradeflow':
        errors.append('Info.plist bundle id mismatch')
    if info.get('CFBundleIconFile') != 'icon.icns':
        errors.append('Info.plist icon mismatch')

    sym = {}
    for i in z.infolist():
        mode = (i.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            sym[i.filename] = z.read(i).decode('utf-8')
    p('symlinks', len(sym))
    if len(sym) < 14:
        errors.append(f'expected 14 framework symlinks, got {len(sym)}')
    for a, b in sym.items():
        t = resolve_symlink(a, sym)
        if t not in nameset and not any(x.startswith(t + '/') for x in names):
            errors.append(f'unresolved symlink {a} -> {b} => {t}')

    native = [
        ('electron', f'{BUNDLE}/Contents/MacOS/Electron'),
        ('electron-framework', f'{BUNDLE}/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'),
        ('better-sqlite3', f'{BUNDLE}/Contents/Resources/app/node_modules/better-sqlite3/build/Release/better_sqlite3.node'),
        ('sharp', f'{BUNDLE}/Contents/Resources/app/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node'),
        ('canvas', f'{BUNDLE}/Contents/Resources/app/node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node'),
    ]
    for label, n in native:
        if n not in nameset:
            errors.append(f'missing native {label}: {n}')
            continue
        data = z.read(n)
        arch = macho_arch(data)
        sig = has_code_signature(data)
        p('native', label, 'arch=' + arch, 'LC_CODE_SIGNATURE=' + str(sig))
        if arch != 'arm64':
            errors.append(f'{label} is not arm64: {arch}')
        if not sig:
            errors.append(f'{label} has no LC_CODE_SIGNATURE')

    app_entries = [n for n in names if '/Contents/Resources/app/' in n]
    p('app entries', len(app_entries))
    if len(app_entries) < 30000:
        errors.append('app runtime looks incomplete')
    if any(n.lower().endswith('.exe') and '/Resources/app/' in n for n in names):
        errors.append('win32 .exe present in app runtime')
    if [n for n in names if 'sharp-win32' in n or 'canvas-win32' in n]:
        errors.append('win32 sharp/canvas package present')

    pkg = json.loads(z.read(f'{BUNDLE}/Contents/Resources/app/package.json'))
    p('app main', pkg.get('main'), 'version', pkg.get('version'))
    if pkg.get('main') != 'dist-electron/main/index.js':
        errors.append('app package main mismatch')

    for n in (
        f'{BUNDLE}/Contents/Resources/wenyan-core/index.cjs',
        f'{BUNDLE}/Contents/Resources/icon.icns',
        f'{BUNDLE}/Contents/Resources/app/dist/index.html',
        f'{BUNDLE}/Contents/Resources/app/node_modules/bindings/bindings.js',
        f'{BUNDLE}/Contents/Resources/app/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.17.3.dylib',
        f'{BUNDLE}/Contents/Resources/app/node_modules/@napi-rs/canvas/index.js',
        '使用说明.txt',
    ):
        p('resource', n, n in nameset)
        if n not in nameset:
            errors.append(f'missing {n}')

    ic = z.read(f'{BUNDLE}/Contents/Resources/icon.icns')
    types = []
    off = 8
    while off + 8 <= len(ic):
        t = ic[off:off + 4].decode('ascii', 'replace')
        ln = struct.unpack('>I', ic[off + 4:off + 8])[0]
        types.append(t)
        off += ln
    p('icns', len(ic), 'types', types)
    if not types or off != len(ic):
        errors.append('icon.icns structure invalid')

    print('\n'.join(lines))
    if errors:
        print('\nFAIL:')
        for e in errors:
            print(' -', e)
        return 1
    print('\nSTATIC VERIFY OK (not a real-mac launch test)')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
