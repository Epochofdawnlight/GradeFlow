#!/usr/bin/env python3
"""Build an unsigned macOS arm64 (Apple Silicon) .app bundle zip from the
Electron darwin-arm64 distribution + staged app files, on Windows.

Why a custom builder: electron-builder refuses macOS builds on Windows and the
Electron zip contains 14 framework symlinks that Windows cannot create without
admin/developer privileges. This script writes the zip directly and emits those
symlinks as Unix symlink entries (S_IFLNK), preserving executable Unix modes.

Output: release/阅流-0.3.14-macos-arm64.zip
"""
import json
import os
import plistlib
import shutil
import struct
import sys
import zipfile
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()          # repo root
TOOLS = Path(sys.argv[2]).resolve()         # native-cache/mac-tools
BUILD = Path(sys.argv[3]).resolve()         # native-tmp/mac-build
VERSION = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
ELECTRON_VERSION = json.loads((ROOT / 'node_modules' / 'electron' / 'package.json').read_text(encoding='utf-8'))['version']
ELECTRON_ZIP = TOOLS / f'electron-v{ELECTRON_VERSION}-darwin-arm64.zip'
OUT = ROOT / 'release' / f'阅流-{VERSION}-macos-arm64.zip'
APP_NAME = '阅流'
BUNDLE = f'{APP_NAME}.app'
BUNDLE_ID = 'cn.bit-helper.gradeflow'

APP_DIR = BUILD / 'app'
ICON_DIR = ROOT / 'build' / 'icons'
ICNS = BUILD / 'icon.icns'


def make_icns() -> None:
    mapping = [
        ('icp4', '16x16.png'),
        ('icp5', '32x32.png'),
        ('icp6', '64x64.png'),
        ('ic07', '128x128.png'),
        ('ic08', '256x256.png'),
        ('ic09', '512x512.png'),
        ('ic10', '512x512@2x.png'),
        ('ic11', '16x16@2x.png'),
        ('ic12', '32x32@2x.png'),
        ('ic13', '128x128@2x.png'),
        ('ic14', '256x256@2x.png'),
    ]
    chunks = []
    for kind, fname in mapping:
        data = (ICON_DIR / fname).read_bytes()
        chunks.append(kind.encode('ascii') + struct.pack('>I', 8 + len(data)) + data)
    body = b''.join(chunks)
    ICNS.write_bytes(b'icns' + struct.pack('>I', 8 + len(body)) + body)
    print(f'[icon] {ICNS} ({ICNS.stat().st_size} bytes)')


def unix_mode(info: zipfile.ZipInfo) -> int:
    return (info.external_attr >> 16) & 0o7777


def zipinfo(name: str, mode: int, is_dir: bool = False) -> zipfile.ZipInfo:
    zi = zipfile.ZipInfo(name, date_time=(2026, 12, 17, 0, 0, 0))
    zi.create_system = 3  # Unix: external_attr carries mode + symlink type
    zi.external_attr = ((mode & 0o177777) << 16) | (0x10 if is_dir else 0)
    zi.compress_type = zipfile.ZIP_STORED if is_dir else zipfile.ZIP_DEFLATED
    return zi


def add_bytes(zout: zipfile.ZipFile, name: str, data: bytes, mode: int) -> None:
    zout.writestr(zipinfo(name, mode), data)


def add_file(zout: zipfile.ZipFile, name: str, path: Path, mode: int) -> None:
    zout.write(path, name, compress_type=zipfile.ZIP_DEFLATED)
    # zipfile.write uses its own ZipInfo; patch unix mode afterwards.
    info = zout.filelist[-1]
    info.create_system = 3
    info.external_attr = ((mode & 0o177777) << 16)
    info.compress_type = zipfile.ZIP_DEFLATED


def add_symlink(zout: zipfile.ZipFile, name: str, target: str) -> None:
    data = target.encode('utf-8')
    zi = zipinfo(name, 0o120777)
    zi.compress_type = zipfile.ZIP_STORED
    zout.writestr(zi, data)


def add_tree(zout: zipfile.ZipFile, src: Path, dest_prefix: str, skip_names=()) -> int:
    count = 0
    for dirpath, dirnames, filenames in os.walk(src):
        dirnames.sort()
        filenames.sort()
        rel_dir = Path(dirpath).relative_to(src)
        for d in list(dirnames):
            full = Path(dirpath) / d
            rel = (rel_dir / d).as_posix()
            zname = f'{dest_prefix}/{rel}'.rstrip('/') + '/'
            add_bytes(zout, zname, b'', 0o755)
        for f in filenames:
            if f in skip_names:
                continue
            full = Path(dirpath) / f
            rel = (rel_dir / f).as_posix()
            zname = f'{dest_prefix}/{rel}'
            mode = 0o755 if f.endswith(('.sh', '.node', '.dylib', '.so')) else 0o644
            add_file(zout, zname, full, mode)
            count += 1
    return count


def patch_plist(data: bytes, main: bool) -> bytes:
    info = plistlib.loads(data)
    if main:
        info['CFBundleDisplayName'] = APP_NAME
        info['CFBundleName'] = APP_NAME
        info['CFBundleIdentifier'] = BUNDLE_ID
        info['CFBundleShortVersionString'] = VERSION
        info['CFBundleVersion'] = VERSION
        info['CFBundleIconFile'] = 'icon.icns'
        info['LSApplicationCategoryType'] = 'public.app-category.education'
        info['NSHumanReadableCopyright'] = '阅流 GradeFlow · MIT License'
        info['LSMinimumSystemVersion'] = info.get('LSMinimumSystemVersion') or '12.0'
        info['NSHighResolutionCapable'] = True
        # 本地 Strata 网关 / 自建 OpenAI 兼容端点可能是 http://127.0.0.1；避免 ATS 误拦。
        info['NSAppTransportSecurity'] = {
            'NSAllowsArbitraryLoads': True,
            'NSAllowsLocalNetworking': True,
        }
    else:
        old = str(info.get('CFBundleIdentifier') or '')
        if old.startswith('com.github.Electron'):
            info['CFBundleIdentifier'] = old.replace('com.github.Electron', BUNDLE_ID, 1)
        for key in ('CFBundleDisplayName', 'CFBundleName'):
            val = info.get(key)
            if isinstance(val, str) and val.startswith('Electron Helper'):
                info[key] = val.replace('Electron Helper', f'{APP_NAME} Helper', 1)
    return plistlib.dumps(info, fmt=plistlib.FMT_XML, sort_keys=False)


def main() -> None:
    if not ELECTRON_ZIP.exists():
        raise SystemExit(f'missing {ELECTRON_ZIP}')
    if not APP_DIR.exists():
        raise SystemExit(f'missing staged app dir {APP_DIR}')
    make_icns()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = OUT.with_suffix('.zip.part')
    if tmp_out.exists():
        tmp_out.unlink()

    zin = zipfile.ZipFile(ELECTRON_ZIP)
    symlinks = {}
    regular = {}
    for info in zin.infolist():
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            symlinks[info.filename] = zin.read(info).decode('utf-8')
        else:
            regular[info.filename] = info

    app_file_count = 0
    with zipfile.ZipFile(tmp_out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zout:
        # 1) Electron.app → 阅流.app (keep helper binary/framework names; only main bundle renamed)
        for name, info in regular.items():
            if not name.startswith('Electron.app/'):
                continue
            if name == 'Electron.app/Contents/Resources/default_app.asar':
                continue
            new = BUNDLE + name[len('Electron.app'):]
            if name.endswith('/'):
                add_bytes(zout, new, b'', unix_mode(info) or 0o755)
                continue
            data = zin.read(info)
            if name.endswith('/Info.plist'):
                data = patch_plist(data, main=(name == 'Electron.app/Contents/Info.plist'))
            mode = unix_mode(info) or 0o644
            add_bytes(zout, new, data, mode)
        for name, target in symlinks.items():
            if not name.startswith('Electron.app/'):
                continue
            add_symlink(zout, BUNDLE + name[len('Electron.app'):], target)

        # 2) App runtime: dist + dist-electron + production node_modules + package.json
        res = f'{BUNDLE}/Contents/Resources'
        add_tree(zout, APP_DIR, f'{res}/app')
        app_file_count = sum(len(fs) for _, _, fs in os.walk(APP_DIR))

        # 3) Extra resources: wenyan core, icons (no Windows-only align/native/scan-model)
        add_tree(zout, ROOT / 'packages' / 'wenyan-core', f'{res}/wenyan-core')
        add_file(zout, f'{res}/icon.png', ICON_DIR / '512x512.png', 0o644)
        add_file(zout, f'{res}/icon.icns', ICNS, 0o644)

        # 4) 首次打开说明（未签名跨平台构建，macOS Gatekeeper 需要手动放行）
        mac_readme = f'''阅流 GradeFlow {VERSION} · macOS Apple Silicon (arm64) 构建
============================================================

本包为 Apple Silicon（M1/M2/M3/M4…）原生 arm64 构建，最低 macOS 12.0。
由 Windows 主机交叉组装，**未做 Apple Developer ID 签名与公证**（Windows 上无法 codesign/notarize）。

安装：
  1. 解压本 zip；
  2. 把「阅流.app」拖到「应用程序」(Applications)；
  3. 首次打开：右键「阅流.app」→ 打开 → 再点「打开」；
     若提示“已损坏/无法验证开发者”，在终端执行：
       xattr -cr "/Applications/阅流.app"
     或：
       codesign --force --deep --sign - "/Applications/阅流.app"
     然后再打开。
  4. 本项目数据目录：~/Library/Application Support/阅流/（旧 NeuroMark 数据目录存在时沿用）。

本构建已内置：
  - Electron 41.1.0 darwin-arm64（官方签名二进制）
  - better-sqlite3 12.8.0（Electron ABI 145，darwin-arm64）
  - sharp 0.34.5 + libvips（darwin-arm64）
  - @napi-rs/canvas 0.1.100（darwin-arm64）
  - 阅流应用代码（dist / dist-electron / 生产依赖）与 wenyan-core 内核

已知限制（Windows 主机无法交叉编译的 Windows-only 原生组件）：
  - 本地 PaddleOCR-VL-1.8 / llama-server：当前下载清单与引擎为 Windows 版，macOS 上本地 OCR 不可用；
    请使用云端/OpenAI 兼容模型。识别方式选“本地 PaddleOCR”时主观题区域会回退云端，
    但身份区本地识别会报不可用（建议 macOS 上保持“云端视觉模型”识别方式）。
  - 文档扫描（scancpp 原生插件）与模板对齐（align_engine.exe）为 Windows 原生组件，macOS 上不可用；
    对应功能在界面中会提示不可用/回退。
  - 本机 Strata 网关不随包分发；请连接可用的 OpenAI 兼容网关或云端供应商。

如需正式 DMG 与签名公证，请在 macOS 上用 Apple Developer ID 重新打包（见仓库 docs/MACOS-BUILD.md）。
'''
        add_bytes(zout, '使用说明.txt', mac_readme.replace('\n', '\r\n').encode('utf-8'), 0o644)

    zin.close()
    os.replace(tmp_out, OUT)
    print(f'[zip] {OUT} ({OUT.stat().st_size / 1024 / 1024:.1f} MB), app files={app_file_count}')


if __name__ == '__main__':
    main()
