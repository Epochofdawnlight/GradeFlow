# macOS Apple Silicon（M 系列 / arm64）构建说明

> 构建日期：2026-12-17
> 产物：`release/阅流-0.3.14-macos-arm64.zip`（235.1 MB，SHA256 `2AF621AF2D78DBA364B91BCBD24A42F07894C75C123FAB8D04884C3A0525CFE3`）
> 形态：`阅流.app`（arm64）+ `使用说明.txt`；**未签名、未公证**。

## 为什么不是 DMG / 签名安装包

当前构建主机是 **Windows x64**：

- `electron-builder` 明确拒绝在非 macOS 上构建 macOS 目标：
  `Build for macOS is supported only on macOS, please see https://electron.build/multi-platform-build`。
- DMG 依赖 macOS 的 `hdiutil`；Apple Developer ID 签名/公证依赖 macOS `codesign`/`notarytool` 与 Apple 证书。Windows 上均不可用。
- 本机没有 WSL / macOS 构建机 / Apple 证书。

因此本次交付的是 **Apple Silicon 原生 arm64 的 `.app` 压缩包**：解压后把 `阅流.app` 拖入「应用程序」即可使用，效果等价于安装；首次打开需绕过 Gatekeeper（见下）。若需要正式 `.dmg`、Developer ID 签名与公证，必须在 macOS 上重新打包（见文末）。

## 本包是怎么在 Windows 上组装出来的

`electron-builder` 的 macOS 目标不可用，因此用脚本直接按 `.app` 目录规范组装，并**在 zip 中以 Unix symlink 条目（`S_IFLNK`）写入 Electron Framework 的 14 个符号链接**（Windows 无管理员/开发者权限，无法在磁盘上创建 symlink；普通解压会丢失它们，导致 Electron.app 无法启动）。

产物结构：

```text
阅流.app/
├── Contents/
│   ├── Info.plist                    # 名称/版本/Bundle ID/icon/ATS 已改为阅流
│   ├── MacOS/Electron                # Electron 41.1.0 darwin-arm64（保留官方可执行名）
│   ├── Frameworks/                   # Electron Framework/Helpers/…（14 个 symlink 完整保留）
│   └── Resources/
│       ├── icon.icns / icon.png
│       ├── app/                      # dist + dist-electron + 生产 node_modules + package.json
│       ├── wenyan-core/              # 文砚判内核（index.cjs + src + public）
│       └── …
```

关键依赖（均为 darwin-arm64，已核对 Mach-O 架构与 `LC_CODE_SIGNATURE`）：

| 组件 | 版本 | 来源 |
| --- | --- | --- |
| Electron | 41.1.0 | 官方 `electron-v41.1.0-darwin-arm64.zip` |
| better-sqlite3 | 12.8.0 | 官方 release `better-sqlite3-v12.8.0-electron-v145-darwin-arm64.tar.gz`（Electron 41 ABI = 145） |
| sharp | 0.34.5 | npm `@img/sharp-darwin-arm64` + `@img/sharp-libvips-darwin-arm64@1.2.4`（移除了 win32 包） |
| @napi-rs/canvas | 0.1.100 | npm `@napi-rs/canvas-darwin-arm64`（移除了 win32 包） |
| 应用代码 | 0.3.14 | 仓库 `dist/`、`dist-electron/`、生产依赖闭包（`npm ls --omit=dev --parseable --all` 332 个包） |

重现脚本：`scripts/mac-cross/build_mac.py`（输入：Electron zip、下载好的 native 包、已暂存的 `app/` 目录；说明见 `scripts/mac-cross/README.md`）。

校验记录：

- zip 39258 个条目，`zipfile.testzip() = None`；
- 14 个 symlink 条目（`external_attr` 模式 `120777`，目标为相对路径），Framework 链目标存在；
- 主可执行 `Contents/MacOS/Electron` 模式 `755`、arm64、带 `LC_CODE_SIGNATURE`；
- `better_sqlite3.node`、`sharp-darwin-arm64.node`、`skia.darwin-arm64.node` 均 arm64 且带 `LC_CODE_SIGNATURE`；
- `Info.plist`：`CFBundleIdentifier=cn.bit-helper.gradeflow`、`CFBundleName/DisplayName=阅流`、`CFBundleShortVersionString=0.3.14`、`CFBundleIconFile=icon.icns`、`LSMinimumSystemVersion=12.0`、`NSHighResolutionCapable=true`、`NSAppTransportSecurity.NSAllowsArbitraryLoads=true`；
- `icon.icns`：627,900 字节，含 `icp4/icp5/icp6/ic07/ic08/ic09/ic10/ic11/ic12/ic13/ic14`。

**未验证**：没有 macOS 机器，未实际启动/操作过该 `.app`（无法验证 Gatekeeper、窗口、SQLite/图片链路、打印/导出等真机行为）。结构、架构、符号链接与依赖是按 macOS bundle 规范静态核对的；请以真机首次运行为准。

## 首次打开（Gatekeeper）

本包没有 Apple Developer ID 签名/公证，从网络下载的 zip 解压后 macOS 会拦截。任选其一：

1. 右键 `阅流.app` → **打开** → 在弹窗中再点 **打开**；
2. 终端执行：
   ```bash
   xattr -cr "/Applications/阅流.app"
   open "/Applications/阅流.app"
   ```
3. 如仍提示签名/损坏（arm64 对 bundle 校验较严），可在自己机器上做**本机 ad-hoc 重签**（不需要开发者账号）：
   ```bash
   codesign --force --deep --sign - "/Applications/阅流.app"
   xattr -cr "/Applications/阅流.app"
   open "/Applications/阅流.app"
   ```
   本包内部 Electron 二进制、Framework 与 `.node` 原生模块均保留官方/预编译签名；仅外层 bundle 未签名。

数据目录：`~/Library/Application Support/阅流/`（若存在旧 `~/Library/Application Support/NeuroMark/neuromark.db`，首次启动沿用旧目录）。模型/供应商、项目数据都在该目录，升级不覆盖。

## macOS 上已知不可用/未适配的功能

这些是 Windows 原生组件，无法在 Windows 主机上交叉编译，且 0.3.13 的本地 PaddleOCR 下载清单是 Windows zip：

1. **本地 PaddleOCR-VL-1.8 / llama-server 本地 OCR**：不可用。
   - 请保持识别方式为“云端视觉模型”（或远程 OpenAI 兼容网关）。
   - 若选“本地 PaddleOCR”：主观题区域在本地不可用时回退云端；**身份区本地识别会报不可用**；建议 macOS 上不要选本地识别方式。
2. **文档扫描（`scancpp_node.node` 原生插件）**：包内没有 `resources/native/darwin-arm64/scancpp_node.node`，扫描/边缘检测功能不可用；导入已有图片/PDF 的常规链路仍走纯 JS/canvas。
3. **模板对齐（`align_engine.exe`）**：Windows 可执行文件，macOS 无法运行；默认关闭的对齐功能不可用，OCR 对齐回退/提示不可用。
4. **本地 Strata 网关**：不随包分发；请配置可用的远程网关或云端供应商（本包已放开 ATS 以允许 `http://127.0.0.1` 等自建端点）。
5. 其他 Windows 专属假设（如 `PaddleOCR` 下载/导入对话框里的 `.exe` 文案）未逐项清理；仅影响本地 OCR 设置页文案。

## 如需正式 DMG + 签名 + 公证（在 macOS 上）

1. 准备一台 Apple Silicon Mac + Xcode Command Line Tools + Apple Developer ID Application 证书（建议 Developer ID Installer 仅 `.pkg` 需要）。
2. 在 macOS 上取得/重编原生组件：
   - `better-sqlite3` 用 `@electron/rebuild` 对 Electron 41 重建；
   - `sharp`/`@napi-rs/canvas` 直接 `npm ci`（macOS 会拉 darwin-arm64 optional 包）；
   - `scancpp` 用 `src-native/scancpp` 在 macOS 编译出 `build/native/darwin-arm64/scancpp_node.node`；
   - `align` 需要 macOS 版 `align_engine`（PyInstaller 打包 `vendor/align/align_engine.py`），当前仓库只有 Windows 版；
   - 本地 OCR 需要 macOS 版 `llama-server`（Metal/CPU）与对应下载清单/导入逻辑，当前只有 Windows Vulkan+CPU zip。
3. 若要沿用本仓库的 electron-builder 配置（`build/electron-builder.yml` 已声明 `mac.target: dmg`、`artifactName: 阅流-${version}-macos-${arch}.${ext}`）：
   ```bash
   npm ci
   node ./node_modules/electron-vite/bin/electron-vite.js build
   # 注意：当前 build:native 脚本面向 Windows/MSVC；macOS 上先跳过或改成 mac 原生构建
   CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --arm64 --publish never
   # 正式签名：
   # CSC_LINK=/path/to/cert.p12 CSC_KEY_PASSWORD=... npx electron-builder --mac --arm64 --publish never
   ```
   在 macOS 上 electron-builder 会使用 `hdiutil` 生成 DMG，并可用 `notarytool` 公证。
4. 或直接对现有 `.app` 做本机 ad-hoc 重签再打包 DMG：
   ```bash
   codesign --force --deep --sign - "阅流.app"
   hdiutil create -volname "阅流" -srcfolder "阅流.app" -ov -format UDZO "阅流-0.3.14-macos-arm64.dmg"
   ```
   这仍是未公证 DMG，但至少是标准磁盘映像。

## 为什么没有直接跑 `npm run package -- --mac`

- `electron-builder` 在 Windows 上直接报：`Build for macOS is supported only on macOS`；
- 即使强行复制 Electron.app，Windows 无 symlink 权限会丢失 Framework 符号链接；本包通过“虚拟 zip 条目”绕过；
- 本机无 macOS 签名证书、无 `hdiutil`，因此 DMG 与公证无法在本次环境完成。
