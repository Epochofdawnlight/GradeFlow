# @neuromark/wenyan-core

文砚判 2.8.1 的阅卷内核，供 NeuroMark Electron 主进程通过 CommonJS 桥接加载。

## 来源

- 上游：文砚判 `wenyan-pan-public` 2.8.1（提交 `a1ddb47324cf3c060f2acb35060607e0c61f7a6a`）
- `src/` 下 22 个模块原样复制；`public/` 复制运行、阶段 3 题号上下文与阶段 4 学情统计所需文件：
  `thinking.js`、`memory-store.js`、`omr.js`、`roster.js`、`qid-context.js`、`knowledge-stats.js`。
  `qid-context.js`、`omr.js` 与 `knowledge-stats.js` 都是 CommonJS/浏览器双用模块，分别通过
  `index.cjs` 的 `qidContext`、`omr`、`knowledgeStats` 暴露；`omr.js` 的像素采样需要传入
  canvas-like 的 `getContext('2d').getImageData` 适配器（主进程用 Sharp 原始 RGBA 提供）。
  `src/knowledge.js` 通过 `knowledge` 暴露，用于 `generateKnowledgeTags` 调模型生成主/次知识点标签（学情薄弱分析输入）。

## 与上游的差异

只有 `src/llm.js` 两处带 `NEUROMARK_BRIDGE` 标记的小补丁：

1. `callPrimary` 的单次 HTTP 发送优先走
   `globalThis.__NEUROMARK_WENYAN_TRANSPORT__`，没有注入时仍调用原生 `fetch`。
2. `testConnection` 不再把超时硬限制在 30 秒（本地模型冷加载需要 28–35 秒），
   默认 90 秒并遵守配置。

重试、退避、超时、并发调度、`extractJson`/`salvageResultItems` 等逻辑全部保持上游原实现。
`upstream.json` 记录每个文件的来源与安装哈希，`llm.js` 标注为 patched。

## 同步

```powershell
node scripts/sync-wenyan-core.mjs --source <wenyan-pan-2.8.1源码根目录>
node scripts/sync-wenyan-core.mjs --source <wenyan-pan-2.8.1源码根目录> --check
```

同步脚本会在上述两处锚点找不到时直接失败，避免静默产生偏差。

## 运行时注意

- `ocr-local.js`：Windows 本地 OCR，目录由 `WENYAN_OCR_DIR` →
  `process.resourcesPath/ocr` → 包内 `vendor/ocr` 探测；退出前调用 `shutdownOcr()`。
- `align.js`：对齐 sidecar，由 `WENYAN_ALIGN_EXE` →
  `process.resourcesPath/align/align_engine.exe` 探测；模板目录由
  `WENYAN_TEMPLATE_DIR` 控制。
- `public/roster.js`：浏览器 IIFE，不是 CommonJS 模块。`index.cjs` 用
  `node:vm` 的只读 `window` 沙箱加载，并通过 `roster` 暴露其纯算法导出
  （`parseCsv`、`normName`、`nameScore`、`idRescue`、`suggestFor` 等）；
  文件里的 UI/文件读取函数不在沙箱中调用。不要直接 `require` 该文件。
