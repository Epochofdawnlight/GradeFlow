# 阅流（GradeFlow）`v0.3.13` 交接文档：移除 RapidOCR，落地原生 PaddleOCR-VL-1.8 + llama.cpp 按需本地通道

> 日期：2026-12-17  
> 版本迭代：`0.3.12` → `0.3.13`  
> 仓库目录：`C:\Users\Lenovo\Documents\deepseek-harness\default-workspace\NeuroMark-merge\NeuroMark-main`

---

## 1. 变更目标与核心结论

本次迭代彻底移除内置传统轻量 OCR（`RapidOCR-json.exe` + `PP-OCRv4` ONNX 权重），改为**按需下载、原生本地通道驱动的 `PaddleOCR-VL-1.8 (0.9B BF16 GGUF)` + `llama.cpp`（`llama-server.exe`）**方案：

1. **安装包瘦身**：从 `build/electron-builder.yml` 移除 `vendor/ocr` 打包项，用户端默认保持轻量。
2. **ModelScope 官方源 + 国内镜像按需下载**：
   - 模型权重从 **ModelScope（魔搭社区）** 官方仓库 `PaddlePaddle/PaddleOCR-VL-1.8-GGUF` 直连拉取（主模型 `PaddleOCR-VL-1.8-GGUF.gguf` ~892 MB、`PaddleOCR-VL-1.8-GGUF-mmproj.gguf` ~841 MB、`chat_template.jinja` ~1.8 KB）。
   - 配套 `llama.cpp`（`b13373` Windows x64 Vulkan+CPU 通用版，~30.7 MB）支持**国内加速镜像（`gh-proxy.com`）→ GitHub 官方直连**自动回退，并自动解压校验 `llama-server.exe`。
   - 同时支持**本地离线导入**（直接导入本地 `llama-*.zip`/`llama-server.exe` 与本地模型目录），无外网或局域网复用场景可秒级安装。
3. **原生本地识别通道**：
   - 彻底避开通用多模态大模型的长中文 Prompt 与 JSON 约束，单图裁块直接向本地 `llama-server` 发送 `PaddleOCR-VL-1.8` 原生触发词（`OCR:` / `Table Recognition:` / `Formula Recognition:` / `Chart Recognition:`），零 System Prompt，返回纯文本后按行归一化为 `wenyan-core` 原有 `{ ok, code, items, message }` 契约，无缝衔接 `两遍判分（Pass 1 识别 → Pass 2 判分）` 主流程。
4. **硬件自适应 + 稳态参数固化**：
   - 启动前自动探测 `llama-server.exe --list-devices`：
     - `auto` 模式：优先选用空闲显存 ≥ 4096 MiB 的独立显卡（Vulkan）；若显存不足或无独显，自动安全回退 CPU（`--device none --n-gpu-layers 0 --no-mmproj-offload`）。
     - 支持用户在 UI 中手动切换 `自动选择` / `仅 CPU（0 独显占用，适合与本地大模型并发）` / `指定 Vulkan 显卡` 以及调整并发槽位（`1–4`）。
   - 固化实测验证过的关键稳态参数：
     - `--no-cache-prompt --no-kv-unified --cache-reuse 0`（防止多模态前缀缓存并发崩溃）
     - `--repeat-penalty 1.15 --repeat-last-n 64` + 单请求 `max_tokens: 2048`（防止空白/涂改区域复读机死循环）
     - `--ctx-size = parallel × 16384`（保证每槽位 16K 上下文，兼容高分辨率整页裁图）
     - 随机 `127.0.0.1` 端口 + 随机 `--api-key` + 懒启动 + 空闲 5 分钟自动退出 + 崩溃自动重启重试一次 + 主进程退出强制清理。

---

## 2. 修改与新增文件清单

| 文件路径 | 变更类型 | 职责说明 |
| --- | :---: | --- |
| `package.json` | 修改 | 版本号由 `0.3.12` 迭代至 `0.3.13` |
| `build/electron-builder.yml` | 修改 | 移除 `vendor/ocr` 的 `extraResources` 配置，不再打包 RapidOCR |
| `packages/wenyan-core/src/ocr-local.js` | 重写 | 完整替换为 `PaddleOCR-VL-1.8` + `llama-server.exe` 托管引擎、硬件自动探测、设置持久化与原生 `OCR:` 推理通道 |
| `packages/wenyan-core/src/pipeline.js` | 修改 | 更新本地识别日志与注释（移除 RapidOCR 字样） |
| `src/main/wenyan/coreBridge.ts` | 修改 | 注入 `WENYAN_LOCAL_OCR_DIR = userData/local-ocr`，移除旧 `WENYAN_OCR_DIR = vendor/ocr` |
| `src/main/wenyan/localOcrManager.ts` | **新增** | ModelScope 模型与 `llama.cpp` 引擎按需下载器（流式下载、实时进度广播、取消、磁盘体检、自动解压、离线导入、清理与设置保存） |
| `src/main/ipc/wenyan.ts` | 修改 | 注册 8 个 `wenyan:local-ocr-*` IPC 处理器及文件/目录选择导入对话框 |
| `src/preload/contracts.ts` | 修改 | 新增 `LocalOcrStatus`、`LocalOcrDownloadProgress`、`LocalOcrSettings`、`LocalOcrVulkanDevice` 类型与 `window.neuromark.wenyan` 契约 |
| `src/preload/index.ts` | 修改 | 暴露 `getLocalOcrStatus`、`downloadLocalOcr`、`cancelLocalOcrDownload`、`saveLocalOcrSettings`、`stopLocalOcr`、`removeLocalOcr`、`importLocalOcrRuntime`、`importLocalOcrModel`、`onLocalOcrProgress` |
| `src/renderer/src/components/wenyan/LocalPaddleOcrCard.vue` | **新增** | 本地 PaddleOCR-VL-1.8 下载进度条、状态徽章、离线导入、硬件设备模式选择与并发设置面板 |
| `src/renderer/src/components/wenyan/ExamConfigEditor.vue` | 修改 | 识别方式选项改为「本地 PaddleOCR-VL-1.8（按需下载，不占用视觉槽位）」，选中本地模式时挂载 `LocalPaddleOcrCard` |
| `tests/unit/wenyan-native.test.ts` | 修改 | 移除对 `vendor/ocr/RapidOCR-json.exe` 的硬依赖断言，新增 `PaddleOCR-VL-1.8` 资产检测、硬件自动决策与设置持久化单元测试 |

---

## 3. 本地数据目录结构

运行期所有下载资产均存放在用户数据目录（软件升级不覆盖、无需管理员权限）：

```text
%AppData%\gradeflow-client\local-ocr\
├── settings.json                                 # deviceMode / vulkanDevice / parallel / threads
├── llama-server.log                              # 本地推理引擎运行日志
├── runtime\
│   ├── llama-server.exe                          # llama.cpp b13373 Vulkan+CPU 引擎
│   └── *.dll                                     # ggml-vulkan.dll / mtmd.dll / ggml-cpu-*.dll 等
└── models\
    └── paddleocr-vl-1.8\
        ├── PaddleOCR-VL-1.8-GGUF.gguf            # ~892 MB（ModelScope）
        ├── PaddleOCR-VL-1.8-GGUF-mmproj.gguf     # ~841 MB（ModelScope）
        └── chat_template.jinja                   # ~1.8 KB（ModelScope）
```

---

## 4. 验证结果与已知注意事项

1. **类型检查**：`npm run typecheck`（`vue-tsc --noEmit` + `tsc --noEmit`）0 错误通过。
2. **单元测试**：
   - `npx vitest run tests/unit/wenyan-native.test.ts`：**3/3 通过**（含 `align.js` 真机同图对齐 + `ocr-local.js` 硬件选择/持久化/归一化校验）。
   - 全量 `npm run test:unit`：30 个测试文件（392 个用例）通过；其余 9 个依赖 `better-sqlite3` 的测试因 `node_modules/better-sqlite3` 编译目标为 Electron 41（`NODE_MODULE_VERSION 145`）而宿主机 Node 24 为 `137` 报错，属 Electron 原生模块预期环境差异，**切勿在打包前对 `better-sqlite3` 执行普通 Node `npm rebuild`**。
3. **原生 C++ 插件构建说明**：
   - 本次未修改 `src-native/scancpp` 源码，沿用 `build/native/win32-x64/scancpp_node.node` 现成产物完成打包；如需完整重编 `scancpp_node.node`，需在配置好 CMake/MSVC/vcpkg 的构建环境中执行 `npm run build:native`。
4. **交付安装包位置**：
   - 输出目录：`C:\Users\Lenovo\Documents\deepseek-harness\default-workspace\NeuroMark-merge\NeuroMark-main\release\`
   - 安装包文件：`阅流-0.3.13-windows-x64-setup.exe`（NSIS Windows x64 安装包）

---

## 5. 后续可继续迭代的方向

- **模型量化分级**：后续可在 `localOcrManager.ts` 的 `MODEL_MANIFEST` 中增加 Q8_0 / Q4_K_M 选项（供低内存办公机选择，下载体积可再降 ~400–500 MB）。
- **远程 `manifest.json` 热更新**：将模型与 `llama.cpp` 版本清单托管到外部 JSON，未来升级 `PaddleOCR-VL-2.0` 时无需重新打包客户端。
- **独立「模型管理」页入口**：目前 `LocalPaddleOcrCard` 已挂载在项目配置「考试与学情 → 识别方式」下方，后续也可同步复用到全局「模型管理」页面中。
