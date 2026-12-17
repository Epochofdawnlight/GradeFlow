# macOS arm64 跨平台组装脚本（Windows 主机）

> 背景：`electron-builder` 在 Windows 上直接拒绝 macOS 目标；Electron zip 含 14 个 Framework
> symlink，而 Windows 普通解压会丢失 symlink（需要管理员/开发者权限才能创建）。
> 本脚本直接按 `.app` 目录规范组装，并在 zip 里写入 Unix symlink 条目（`S_IFLNK`）。
> 详细限制、Gatekeeper 说明、正式 DMG/签名步骤见 [docs/MACOS-BUILD.md](../../docs/MACOS-BUILD.md)。

## 产物

- `release/阅流-<version>-macos-arm64.zip`（当前 0.3.14：235.1 MB，SHA256 `2AF621AF…25CFE3`）
- 未签名、未公证；只做结构/架构/依赖静态校验，**未在真实 macOS 上启动验证**。

## 前置资产（放在 `native-cache/mac-tools/`）

| 文件 | 来源 |
| --- | --- |
| `electron-v<electronVersion>-darwin-arm64.zip` | `https://github.com/electron/electron/releases/download/v<electronVersion>/electron-v<electronVersion>-darwin-arm64.zip` |
| `better-sqlite3-v<ver>-electron-v<ABI>-darwin-arm64.tar.gz` | `https://github.com/WiseLibs/better-sqlite3/releases`（Electron 41 ABI = 145） |
| `sharp-darwin-arm64-<ver>.tgz` | npm `@img/sharp-darwin-arm64` |
| `sharp-libvips-darwin-arm64-<ver>.tgz` | npm `@img/sharp-libvips-darwin-arm64` |
| `canvas-darwin-arm64-<ver>.tgz` | npm `@napi-rs/canvas-darwin-arm64` |

## 准备 `native-tmp/mac-build/app/`

1. 仓库先构建：`node ./node_modules/electron-vite/bin/electron-vite.js build`（`dist/`、`dist-electron/`）。
2. 复制 `dist/`、`dist-electron/`、`package.json` 到 `native-tmp/mac-build/app/`。
3. 复制生产依赖闭包（332 包，约 490 MB）到 `app/node_modules/`：
   ```powershell
   npm ls --omit=dev --parseable --all   # 每行一个包目录；复制到 app/<相对路径>
   ```
4. 替换原生模块：
   - `better-sqlite3/build/Release/better_sqlite3.node` ← 从 Electron ABI 145 darwin-arm64 tarball 解出；
   - 解压 `@img/sharp-darwin-arm64`、`@img/sharp-libvips-darwin-arm64`、`@napi-rs/canvas-darwin-arm64`
     到 `node_modules/@img/…`、`node_modules/@napi-rs/…`；
   - 删除 `@img/sharp-win32-x64`、`@napi-rs/canvas-win32-x64-msvc`。
5. 生成 `native-tmp/mac-build/icon.icns`（脚本会用 `build/icons/*.png` 自动生成）。

## 运行

```powershell
<python> scripts/mac-cross/build_mac.py <repo> <native-cache/mac-tools> <native-tmp/mac-build>
```

脚本会：
- 读取 Electron zip（含 symlink 条目），重命名 `Electron.app → 阅流.app`；
- 改写主/Helper Info.plist（品牌名、Bundle ID、版本、icon、ATS、`LSMinimumSystemVersion`）；
- 写入 `Resources/app/`、`Resources/wenyan-core/`、`icon.png`、`icon.icns`、`使用说明.txt`；
- 输出 zip 到 `release/`。

## 校验

```powershell
<python> scripts/mac-cross/verify_mac_zip.py release/阅流-<version>-macos-arm64.zip
```

（`verify_mac_zip.py` 见同目录；检查 zip 完整性、14 个 symlink、arm64 Mach-O、LC_CODE_SIGNATURE、
Info.plist、关键依赖与 Windows 遗留包等。）

## 不包含（Windows-only 原生组件）

- `scancpp_node.node`（文档扫描）→ 需要 macOS 原生编译；
- `align_engine.exe`（模板对齐）→ 需要 macOS 版 align 引擎；
- `llama-server.exe` 本地 PaddleOCR（0.3.13 下载清单为 Windows zip）→ 需要 macOS 版 llama.cpp + 下载清单；
- 本地 Strata 网关不随包分发。

正式签名 DMG 请在 macOS 上执行（见 `docs/MACOS-BUILD.md`）。
