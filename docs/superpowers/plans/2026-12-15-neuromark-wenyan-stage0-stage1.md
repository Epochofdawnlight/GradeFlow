# NeuroMark × 文砚判 2.8.1 融合工程：阶段 0 勘查与阶段 1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **本文状态：阶段 0 交付物 + 用户确认记录。用户于 2026-12-15 确认“按推荐方案继续，但不用 Claude 接口，最终完整移植文砚判原有功能”。因此本计划中所有 Anthropic / Claude 协议支持、测试、文件和验收项全部取消；Provider 协议只保留 `openai-compatible` 与 `strata`，原 Task 6 取消。阶段 1 现在开始执行；阶段 2～4 的全量功能移植仍按用户确认的目标推进。**

**Goal:** 在 NeuroMark 现有桌面底座上零侵入复用文砚判 2.8.1 的判分内核，并先建立统一的供应商 / 模型预设 / 角色槽位模型网关与 DeepSeek Harness 风格模型中心。

**Architecture:** 模型配置由 SQLite 三张表（供应商、模型预设、角色槽位绑定）统一管理；主进程 `ModelRegistry` 负责解析、密钥、迁移和快照，`LlmClient` 负责所有协议请求；文砚判 `src/` 保持原算法，仅在 `llm.js` 的网络边界留一个可注入 transport seam，由其内部继续负责原有重试、超时、调度和 JSON 抢救。所有长期状态走 Drizzle + SQLite。

**Tech Stack:** Electron 41 + electron-vite 5 + Vue 3.5 + TypeScript 5.9 + Pinia 3 + Naive UI 2.44 + Drizzle ORM 0.45 + better-sqlite3 12 + Vitest 4；文砚判 2.8.1（提交 `a1ddb47`）CommonJS 模块。

**Spec:** 用户本轮（2026-12-15）需求原文。后续阶段以本计划第 4～7 节为阶段 1 实现合同。

---

## 0. 阶段 0 结论摘要

1. **底座现状**：NeuroMark `main` 当前 HEAD 为 `9d039726d1a5648b0f9bb443c982de28cf27c256`，版本 `0.3.0`。页面、Pinia、SQLite 和 IPC 骨架都完整，但模型配置只有一套全局 `settings` 表，API Key 以明文写入 SQLite，且 `signAndEditExecutable` 尚未关闭。
2. **融合缺口**：底座没有 Provider / Model Profile / Role 绑定三张表；所有模型请求分别由各 service 直接 `new OpenAI(...)` 发起；没有本地 Strata Gateway 状态通道。
3. **文砚判可用性**：上游 22 个 `src/` 模块完整存在；除 `src/` 外，`prompts.js` / `assistant.js` 还依赖 `public/memory-store.js`，`llm.js` 依赖 `public/thinking.js`，必须随包复制。`public/roster.js` **不是**可直接 `require` 的 CommonJS 模块，而是挂载 `window.WYRoster` 的浏览器 IIFE；`public/omr.js` 是 UMD 但核心采样依赖 canvas 的 `getImageData`。这两项在阶段 3 必须增加运行时适配，不能按“纯 CJS 文件”直接导入。
4. **建议的桥接方式**：22 个模块全部保留，**只修改 `src/llm.js` 两处**：① 用 `globalThis.__NEUROMARK_WENYAN_TRANSPORT__` 替换裸 `fetch`；② 去掉连通性测试的 30s 硬上限。重试、超时、`scheduler`、内容择优、JSON 抢救、前缀缓存 prompt 布局全部保持原代码。与“完全零文件改动、另写 TS 重试层”的 require hook 方案相比，这个方案保留行为最完整、同步上游时只有两处锚点，推荐采用。
5. **关键待确认项**：阶段 1 是否同步把现有 5 个 service 的 LLM 调用方全部切到统一网关（不切的话顶栏切换只影响以后新链路，旧阅卷/答案生成仍走旧设置）。本计划按“全部切换、不保留双轨配置”编写。

---

## 1. 源码与本机基线

| 项 | 实际值 |
| --- | --- |
| 工作副本 | `NeuroMark-merge/NeuroMark-main/`（本机无 Git，故用 GitHub zip 包解压） |
| NeuroMark 上游 | `https://github.com/Epochofdawnlight/NeuroMark`，`main` 提交 `9d039726d1a5648b0f9bb443c982de28cf27c256` |
| NeuroMark 版本 | `0.3.0`，package.json `type: module` |
| 文砚判源码 | `C:\Users\Lenovo\.gemini\antigravity\scratch\wenyan-pan-2.8.1\wenyan-pan-public-a1ddb47324cf3c060f2acb35060607e0c61f7a6a`，提交 `a1ddb47` |
| Node / npm | Node v24.19.0 / npm 12.2.0（满足 engines >=22） |
| Git / pnpm | 本机无 Git、无 pnpm；后续不依赖 Git 操作 |
| 依赖安装状态 | 解压后的仓库尚无 `node_modules`，阶段 1 开工第一步需 `npm install` |
| 对齐二进制 | `D:\Program Files\wenyan-pan\resources\align\align_engine.exe`（65.2 MB） |
| OCR 二进制 | `D:\Program Files\wenyan-pan\resources\ocr\`（`RapidOCR-json.exe` + 4 个 PP-OCRv4 模型/词表/配置） |
| 本机 Strata Gateway | `http://127.0.0.1:8080/v1`，有监听（进程为 `D:\Strata\tools\Gateway\run_gateway.py`）；接口需要 Bearer 或 `x-api-key`，未带密钥会返回 401 |

---

## 2. NeuroMark 现有底座盘点

### 2.1 主目录

```text
NeuroMark-main/
├─ src/main/                    Electron 主进程、Drizzle、SQLite、服务、IPC
│  ├─ database/{schema.ts,client.ts}
│  ├─ ipc/                      app/projects/scan/grading/settings/... 路由
│  ├─ prompts/                  各业务提示词与 JSON schema
│  ├─ services/                 project/grading/answerGenerator/scorePostProcess/...
│  ├─ windows/                  mainWindow + previewWindow
│  └─ index.ts                  启动、建服务、注册 IPC
├─ src/preload/                 contextBridge 与裸 bridge 之外的私有 IPC 协议
│  ├─ contracts.ts              所有渲染端类型（925 行）
│  └─ index.ts                  所有 window.neuromark 调用封装
├─ src/renderer/src/            Vue 3 应用
│  ├─ layouts/AppShell.vue
│  ├─ components/               NavSidebar / TopContextBar / 结果面板等
│  ├─ views/                    项目、任务、答案生成、设置、计费、调试等
│  ├─ stores/                   8 个 Pinia store
│  └─ router/index.ts           hash 路由
├─ src-native/scancpp/          C++ 扫描原生模块和 ONNX 模型
├─ build/electron-builder.yml   当前打包配置
├─ tests/                       5 个单测 + 1 个 E2E smoke
└─ docs/                        README 截图/展示页
```

无 `packages/` 目录，无 `vendor/` 目录。

### 2.2 页面与路由

| 路由 | 组件 | 当前职责 | 与本次融合的关系 |
| --- | --- | --- | --- |
| `/` | 重定向 | → `/projects` | 不改 |
| `/projects`、`/projects/:projectId` | `ProjectsView` → `ProjectsHomeView` / `ProjectDetailView.vue`（198 KB） | 项目列表、项目详情、扫描/批阅结果、人工改分、导出 | 阶段 2 要接入新阅卷链路；本阶段不重写这个超大单文件 |
| `/tasks`、`/tasks/archived` | `TasksView` | 后台任务与进度 | 阶段 2 的实时槽位进度与取消会复用任务体系 |
| `/answer-generator`、`new`、`:draftId` | AnswerGenerator 系列 | 参考答案/模板/生成历史 | 模型调用要接新网关；提示词与生成算法不在阶段 1 改 |
| `/settings` | `SettingsView` | 现有模型后端、思考强度、生成/批阅温度、Prompt 模板、后处理脚本 | 阶段 1 移除模型连接/思考强度/超时表单并迁到 `/models`；只保留生成温度等非路由参数、模板与后处理脚本 |
| `/llm-usage` | `LlmUsageView` | Token 用量、费用估算、明细 | 用量来源仍需接入新网关；计费 UI 本阶段不重构 |
| `/debug` | `DebugPanelView` | 调试日志 | 不改 |
| `/preview/:token` | `PreviewView`（独立窗口） | 图片预览 | 阶段 2 的新 canvas 预览不直接扔进这个独立窗口 |
| `/print/projects/:projectId/results/:paperId` | `ResultPdfPrintView` | PDF 打印 | 不改 |

现有表格/卡片视觉体系是 Naive UI 2.44 + 自写 `global.css`，顶部上下文栏是 `AppShell.vue` 中的 `TopContextBar.vue`，因此新增的顶栏模型胶囊应放在 `TopContextBar.vue`，不用改侧栏路由壳层。

### 2.3 Pinia stores（8 个）

| store | 状态要点 | 备注 |
| --- | --- | --- |
| `projects` | 项目列表、当前项目、详情、rubricDebug、IPC 订阅 | 阶段 2 的答卷/区域/评分数据后续需要与它联动 |
| `tasks` | 活跃/归档任务、`tasks:updated` 事件 | 阶段 2 的实时进度入口 |
| `settings` | 旧 `GlobalLlmSettings`、连通性测试 | **阶段 1 删掉模型连接字段与测试动作，只保留生成温度等非路由偏好** |
| `answer-generator` | 草稿、模板、生成快照 | 阶段 1 改模型来源，不改数据结构 |
| `llm-usage` | 用量摘要、分页、计费设置 | 不改契约的前提下仍可工作 |
| `score-post-process` | 自定义脚本与 AI 脚本快照 | 阶段 1 改模型调用来源 |
| `debug-panel` | 调试开关/日志 | 不改 |
| `token-visualizer` | 词流可视化 | 不改 |

### 2.4 现有 Drizzle / SQLite 表（9 张）

`src/main/database/schema.ts`（`0.3.0` 的真实 schema）：

| 表 | 关键列 | 保存形式 | 目标落点 |
| --- | --- | --- | --- |
| `projects` | id, name, root_path, reference_answer_version, stats_json, settings_json, dates | 项目=考试 | 复用；最终用项目 `settings_json`/扩展列存课程与引擎选项 |
| `paper_records` | id, project_id, paper_code, page_count, original_pages_json, scan_status, grading_status, dates | 答卷元信息 + 页面路径 JSON | 复用 |
| `result_records` | id, project_id, paper_id, file_path, model_result_json, final_result_json, updated_at | 模型/最终结果 JSON | 复用；框选/识别/评分明细可逐步结构化或扩展列 |
| `tasks` | id, project_id, kind, status, progress, speed, eta, abortable, summary, logs/preview/reasoning JSON 或文本 | 任务 | 复用 |
| `settings` | base_url, model, api_key_encrypted, timeout_ms, reasoning_effort, 生成/批阅温度, 价格, storage_mode | **单套全局配置，API Key 明文存储**（`storageMode: 'plainText'`） | 阶段 1 迁移模型字段到新表并新增 `model_migrated_at`；旧模型列只作迁移源，接口只读写非路由偏好 |
| `llm_usage_records` | source, label, model, token 6 项, created_at | 每次请求用量 | 阶段 1 经网关时仍写（是否补 provider/profile/role 归因见 5.4） |
| `answer_drafts` | title, prompt, source_images_json, markdown, generation_* | 答案草稿 | 不改 |
| `prompt_presets` | name, description, prompt | Prompt 模板 | 不改 |
| `score_postprocess_presets` | name, description, code | 计分后处理脚本 | 不改 |

当前数据库通过 `src/main/database/client.ts` 在 `app.getPath('userData')/neuromark.db` 打开，`ensureSchema()` 用裸 DDL + `ensureColumn()` 做兼容迁移，未开启 `PRAGMA foreign_keys`。

### 2.5 当前 IPC 通道（渲染端调用面）

所有通道都通过 `ipcMain.handle` 注册，事件通过 `webContents.send` 广播；`preload/index.ts` 暴露 `window.neuromark`。

| 域 | 现有 invoke 通道 | 现有事件 | 阶段 1 动作 |
| --- | --- | --- | --- |
| app | `app:get-version`、`get-default-project-base-path`、`set-main-window-title`、`select-directory`、`select-export-directory`、`select-images`、`select-paper-image-directory`、`select-json-save-path`、`select-excel-save-path`、`select-pdf-save-path`、`export-current-window-to-pdf`、`notify-result-pdf-print-ready`、`notify-result-pdf-print-failed`、`open-path`、`open-devtools`、`enable-debug-panel`、`get-preview-session`、`get-debug-logs` | `app:debug-log` | 不改 |
| projects | `projects:list`、`create`、`validate-create`、`get-detail`、`get-rubric-debug`、`delete`、`update-name`、`remove-paper`、`import-original-images`、`import-original-image-directory`、`update-settings`、`update-reference-answer` | `projects:updated` | 不改 |
| scan | `scan:start`、`scan:cancel`、`scan:list` | — | 不改 |
| grading | `grading:start`、`grading:cancel`、`grading:resume` | 状态走 `tasks:updated` | 阶段 1 仅改内部模型客户端 |
| results | `results:list`、`get`、`save-final`、`delete`、`export-json`、`export-excel`、`export-question-accuracy-excel`、`export-all-pdfs`、`get-smart-name-match-snapshot`、`start-smart-name-match`、`apply-smart-name-match` | `results:smart-name-match-updated` | 阶段 1 仅改内部模型客户端 |
| settings | `settings:get`、`settings:save`、`settings:test` | — | **阶段 1 去掉 `settings:test`**；`get/save` 缩为生成温度/批阅温度等非路由偏好，不得再当模型配置真源 |
| score-post-process | `score-post-process:list-presets`、`save-preset`、`delete-preset`、`get-project-snapshot`、`execute`、`get-ai-script-snapshot`、`start-ai-script-generation`、`export-latest` | `score-post-process:ai-script-updated` | 阶段 1 仅改内部模型客户端 |
| llm-usage | `llm-usage:get-summary`、`get-record-page`、`save-pricing` | — | 不改通道名 |
| answer-generator | `answer-generator:get-state`、`list-drafts`、`list-presets`、`save-preset`、`delete-preset`、`create-draft`、`start-generation`、`update-draft`、`delete-draft` | `answer-generator:updated` | 阶段 1 仅改内部模型客户端 |
| tasks | `tasks:list`、`list-archived`、`archive-visible` | `tasks:updated` | 不改 |
| preview | `preview:open`、`set-active-question`、`set-display-options`、`copy-image`、`save-image` | `preview:active-question-changed`、`preview:display-options-changed` | 不改 |

### 2.6 当前 LLM 调用面

| 调用方 | 直接 `new OpenAI` / streaming 情况 | 角色归属（阶段 1 迁移后） |
| --- | --- | --- |
| `settingsService.ts` | 连通性测试，OpenAI SDK | 拆掉；测试迁移到 `models:test-profile` |
| `gradingService.ts` | rubric 生成 + 批阅，多条流式/非流式；SDK 直接用 | rubric 生成 → `rubric_assistant`；批阅 → `grader` |
| `answerGeneratorService.ts` | 参考答案生成，流式 + 非流式回退 | `rubric_assistant` |
| `scorePostProcessService.ts` | 自定义脚本 AI 生成 | `rubric_assistant` |
| `smartNameMatchService.ts` | 智能核名；从 `settingsService.getSettings()` 取旧配置并 `new OpenAI` | `rubric_assistant` |
| `llmUsageService.ts` | 只记录用量，不发起模型请求 | 跟随调用方，不改表结构也可先工作 |

服务层普遍把请求 payload 里直接写 `model` / `reasoning_effort`；接入统一网关后必须改为从角色快照注入，否则会出现“模型中心切了但实际仍发旧 model”的双轨 Bug。

### 2.7 与目标的关键差距

- 无 Provider / Model Profile / Role 三张表。
- 单套全局配置，API Key 明文入库（列名虽叫 `api_key_encrypted`，保存时标记 `plainText`）。
- 没有 `safeStorage` 使用点。
- 没有 `/v1/models` 拉取、没有 `ModelRegistry` / `LlmClient`。
- 没有角色槽位和顶栏模型快捷切换。
- 没有 Strata `/v1/status` 轮询。
- `PreviewDisplayOptions` 是目前唯一残留的 `localStorage` 业务持久化（`ProjectDetailView.vue:252/284`），阶段 2 前后应移入 SQLite 项目设置；阶段 1 新模型数据全部使用 SQLite。
- 打包配置尚无 `vendor/ocr`、`vendor/align`，也尚未设置 `win.signAndEditExecutable: false`。
- 本机无 Git，计划中的所有 commit 步骤应改为“阶段变更清单 + 验收记录”，不要执行 Git 命令。

---

## 3. 文砚判 2.8.1 核心盘点与集成边界

### 3.1 22 个 `src/` 模块映射

| 模块 | 主要导出 / 职责 | 融合后的使用位置 | 模型角色 / 依赖 | 备注 |
| --- | --- | --- | --- | --- |
| `pipeline.js` | `analyzeSheet`、`applyRegionEdits`、`ocrRegions`、`mergeRegionResults`、按题通道规则等 | 阶段 2 的“导入→识别→判分”核心编排；直接调用，不重写 | 按环节调 `grader` / `vision` 等 | 依赖 `prompts` / `grader` / `rubric` / `qid` / `ocr-local` / `second-read` |
| `prompts.js` | OCR / 判分 / 扣分 / 题号 / 细则提示词构造；`visualModeOf` | 直接使用；阶段 2 也要原样使用 | 无（文本构造） | 2.6.0 前缀缓存布局在此；依赖 `rubric`、`public/memory-store.js` |
| `grader.js` | 精确/数值/多空/关键词/正则/AI 题的确定性判分、`gradeSheet`、`earnedScore` | 直接使用；阶段 2 结果归一化 | 无 | 需保留完整；不重写 |
| `rubric.js` | rubric 规范化、渲染、题干材料定位、free-text 解析 | 直接使用；阶段 2 细则生成后存储/展示 | 无 | 被 `prompts`/`pipeline` 依赖 |
| `rubric-review.js` | 细则审查 | 细则生成链路 | `rubric_assistant` | 用 `llm.callChat` |
| `reference.js` | 参考答案/细则合并与生成 | 阶段 2 的“参考答案→细则”入口 | `rubric_assistant` | 用 `llm.callChat` |
| `assistant.js` | 教研助手对话、长文本切分、参考答案辅助 | 阶段 2/3 助手 | `rubric_assistant` | 依赖 `public/memory-store.js`、`qid` |
| `advice.js` | 整卷总体建议生成/归一化 | 结果页 AI 建议 | `rubric_assistant` | 用 `llm.callChat` |
| `knowledge.js` | 知识点标签生成 | 教研分析（阶段 4） | `rubric_assistant` | 可继续用 |
| `llm.js` | 请求、重试、超时、错误分类、JSON 提取/抢救 | **桥接边界**：只替换底层 fetch；纯辅助函数仍导出 | 统一网关注入 | **本工程唯一建议修改的上游文件**，见 3.3 |
| `ocr-local.js` | RapidOCR sidecar 进程、串行队列、崩溃重启、空闲退出 | 阶段 2 本地 OCR | 本地 OCR（非 LLM）或 `vision` 兜底 | 路径由 `WENYAN_OCR_DIR` / `resources/ocr` / 包内 vendor 三级探测 |
| `omr-handwrite.js` | 手写机读表识别 | 阶段 3 OMR | `omr_qid` | 用 `llm.callChat` |
| `omr-locate.js` | 机读区域自动定位 | 阶段 3 OMR | `omr_qid` | 用 `llm.callChat` |
| `qid.js` | 题号解析、规范化、匹配 | 阶段 2/3 题号归位 | 无 | 纯函数 |
| `qid-detect.js` | 视觉题号识别 | 阶段 2 区域框选辅助 | `omr_qid`（按需求“机读与题号定位”） | 用 `llm.callChat` |
| `second-read.js` | 复评/仲裁与分数差检查 | 主判分复评链 | `grader` | 调 `grader` 与 `callChat` |
| `scheduler.js` | 并发、RPM/TPM、重试退避调度 | 上游 `llm.js` 内部继续使用 | 无（传输策略） | 不在阶段 1 重写；模型预设并发数注入 channel |
| `align.js` | OpenCV ECC sidecar 管理、模板、批量对齐、失败降级 | 阶段 2 透视对齐 | 本地二进制 | 路径由 `WENYAN_ALIGN_EXE` / `resources/align` / vendor 探测 |
| `demo.js` | 演示用离线 OCR/判分 | 保留用于测试/演示 | 无 | 阶段 1 提供桥接可调用验证 |
| `presets.js` | 默认通道、默认 rubric、示例题、学科/学段常量 | 阶段 2 初始化默认值 | 无 | 与前端学科列表契约需一致 |
| `task-package.js` | 任务包元信息/清单校验 | 阶段 3/4 导入导出归档 | 无 | `zip.js` 依赖 |
| `zip.js` | zip 构建/解析、CRC | 任务包/导出 | 无 | 与 Electron 导出配合 |

### 3.2 需要一并复制的纯辅助文件

| 上游文件 | 被谁依赖 | 运行时性质 | 阶段 1 处理 |
| --- | --- | --- | --- |
| `public/memory-store.js` | `prompts.js`、`assistant.js` | 记忆序列化/读取 | 原样复制；阶段 1 即可引用 |
| `public/thinking.js` | `src/llm.js`（`require('../public/thinking.js')`） | 思考强度参数适配器 | 原样复制；**但模型中心不走它的自动适配**，思考强度由 LlmClient 的 Profile 注入，见 6.4 |
| `public/omr.js` | 阶段 3 | UMD；核心 `detectFromCanvas` / `cellSample` 依赖 canvas `getImageData` | 原样复制；阶段 3 用 canvas-like 适配器在浏览器或主进程像素源上调用 |
| `public/roster.js` | 阶段 3 | IIFE，末尾挂到 `window.WYRoster`；`open()` 依赖 `WYDesk`，XLSX 读入依赖 `window.DocExtract`，`rosterAddEntry` 来自别的文件 | 原样复制；阶段 3 用 `node:vm` 提供 `window` 沙箱，仅调用其纯算法导出（`parseCsv`/`preview`/`apply`/`suggestFor` 等）；XLSX 可先用 ExcelJS 转 CSV 文本再走 `parseCsv`，绝不改写其匹配规则 |

> 因此，交接描述中的“22 个 src 模块 + public/omr.js、public/roster.js”还漏了两个必需文件：`public/thinking.js`、`public/memory-store.js`。没有它们，`llm.js`/`assistant.js`/`prompts.js` 无法加载。

### 3.3 桥接设计：单点 transport seam，保留上游行为

**原则**：核心算法一律不改；只把网络出口替换到 TS 网关；JSON 抢救、内容择优、重试与退避、超时、调度留在上游原实现内。

来自文砚判 `src/llm.js` 的关键事实：

- `callPrimary` 内部直接调用裸 `fetch(url, { method, headers, body, signal })`，前面有超时定时器、重试循环，后面有 `Response` 解析、`extractJson` 择优与 `LlmError` 分类。
- `callChat` 会把同一请求包装成主/备接入（`config.policy.backup`）；这些策略与 `scheduler` 不应在阶段 1 被替换层丢弃。
- `testConnection` 第 794 行用 `Math.min(Number(config.timeoutMs) || 60000, 30000)` 硬编码了 30s 上限；本机冷加载 28–35s，这正好是需求中要求规避的坑。

**建议补丁（仅此两处，带固定标记，供同步脚本锚定）**：

```js
// 1) callPrimary 中，仅替换发送：
//    const res = await fetch(url, { ... });
const bridge = globalThis.__NEUROMARK_WENYAN_TRANSPORT__;
const res = bridge
  ? await bridge(url, { method, headers, body: JSON.stringify(body), signal: controller.signal },
      { config, label, attempt })
  : await fetch(url, { method, headers, body: JSON.stringify(body), signal: controller.signal });

// 2) testConnection 中，去掉 30s 上限、遵守配置 / 默认 90s：
{ timeoutMs: Math.max(60000, Number(config.timeoutMs) || 90000), maxRetries: 0, logger, label: 'test' }
```

其余 21 个模块字节级保持上游内容；`src/llm.js` 只保留带 `// NEUROMARK_BRIDGE:` 标记的两处小补丁。`scripts/sync-wenyan-core.mjs` 复制上游后自动应用这两处替换，锚点缺失就直接失败，不静默改算法；同步后打印并比对 `upstream.json` 的 SHA-256（`llm.js` 单独标记为 patched）。

**宿主提供的 transport 契约**：

```ts
type WenyanTransport = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
  ctx: { config: WenyanChannel; label: string; attempt: number },
) => Promise<Response>;
```

- 生产环境在 `src/main/wenyan/llmTransport.ts`（实际目录名见文件清单）启动时注册一次。
- transport 只做“单次 HTTP 尝试”：解析 `config.__neuromark`（`role` / `profileId`）→ 从 `ModelRegistry` 取快照 → 按 Profile/Provider 规范化请求体 → 调用 `LlmClient.sendOnce` 返回一个 `Response`。它**不做重试/超时**，把 429/5xx/网络错误原样交给上游 `callPrimary` 重试；`AbortSignal` 原样传给底层 fetch。
- HTTP 错误返回带原始状态码的 `Response`（或把 Anthropic 错误归一化成 OpenAI 风格错误体的 `Response`），让上游 `classifyHttp` 继续产出 `AUTH_FAILED`、`RATE_LIMITED`、`CONTEXT_TOO_LONG` 等原码。配置级错误（没有角色绑定、密钥缺失）由 transport 抛上游 `LlmError`（通过 bridge 导出的构造函数），保持 `instanceof LlmError`。
- 通道对象上保留 `__neuromark` 元数据；上游的 `Object.assign` / 浅拷贝会携带它。**不把 Profile 的 `reasoning_effort` 塞进上游 `config.thinking`**，避免触发 `chat_template_kwargs`；Provider 的密钥也不进入日志或错误详情。
- 模型预设的 `extraBody` 在 transport 收到上游已构造好的 OpenAI 风格 body 后**最后浅合并**，覆盖 `temperature`、`reasoning_effort` 等同名键；Profile 中的 `reasoning_effort` 先注入，若 `extraBody` 里也写了则 extra 赢。
- 文砚判通道的本体配置由服务侧 `buildWenyanChannel(role)` 从 ModelRegistry 快照生成，字段包含 `channel:'custom'`、规范化 `baseUrl`、`model`、`apiKey`（仅内存）、`timeoutMs`、`maxRetries`、`concurrency`、`temperature`、`maxTokens`，以及 `__neuromark`。**不填 `thinking` 字段**。
- 阶段 2 接入 `pipeline.js` 时只编写薄服务适配层，不碰 `pipeline.js` 的判分逻辑；`analysisResult` 的落库由新服务完成。

**这样做的收益**：

- 原版 `extractJson` / `salvageResultItems` / `describeJsonFailure` / 内容择优等全部不动；JSON 抢救回归测试直接跑上游既有断言即可。
- 原版重试、超时、错误码、`scheduler` 的并发与退避继续生效，不会出现“TS 客户端重试一遍 + 上游再重试一遍”的双重重试。
- 同步上游时，`prompts.js`、`grader.js`、`pipeline.js` 等直接替换；只有 `llm.js` 的两处锚点需要脚本重打，冲突会显式失败。

### 3.4 原生二进制路径与生命周期约束

`src/ocr-local.js`：

- 引擎解析顺序：`WENYAN_OCR_DIR` → `process.resourcesPath/ocr` → 包内 `vendor/ocr`。
- 首次识别懒启动；stdout 握手 `OCR init completed`；串行互斥；崩溃/超时杀进程并重启一次；空闲 5 分钟退出。
- 引擎启动时才注册 `process.on('exit'/'SIGINT'/'SIGTERM')`；主进程退出前必须调用 `shutdownOcr()`，避免子进程残留。
- 引擎是 Windows 专用；开发/测试通过环境变量指定目录。

`src/align.js`：

- 解析顺序：`WENYAN_ALIGN_EXE` → `process.resourcesPath/align/align_engine.exe` → Python 脚本路径。
- 模板目录：`WENYAN_TEMPLATE_DIR` → `~/.wenyan-pan/templates`。Electron 主进程要把 `WENYAN_TEMPLATE_DIR` 指到 `app.getPath('userData')/templates` 等受控目录，避免写用户主目录。
- 每次 `alignImages` spawn 一次进程；失败降级原图返回 `status='fallback'`。

**打包**：

```yaml
extraResources:
  - from: vendor/ocr
    to: ocr
    filter: ['**/*']
  - from: vendor/align
    to: align
    filter: ['**/*']
  - from: packages/wenyan-core
    to: wenyan-core
    filter: ['**/*']
  # 保留现有 build/native、src-native/scancpp/models 配置
win:
  signAndEditExecutable: false
```

阶段 1 还要在 `package.json` 的 `build` 之外确认 `electron-builder` 会打包额外的纯 JS core（不进 asar；通过 `createRequire` 从 `process.resourcesPath/wenyan-core` 加载）。开发期从仓库 `packages/wenyan-core` 加载。

---

## 4. 阶段 1 目标与总体架构

阶段 1 完成四件事：

1. `packages/wenyan-core/` 能通过 CJS 桥接被 Electron ESM 主进程加载，并能正确调用 `prompts.js`、`grader.js`、`align.js`、`ocr-local.js`（真实二进制冒烟）。
2. SQLite 模型三表 + `safeStorage` + 旧设置一次性迁移；`ModelRegistry` 解析 Provider / Profile / Role。
3. `LlmClient` 实现，包含 OpenAI 兼容 / Strata 协议、思考强度、URL 防呆、超时/重试、JSON 抢救辅助保持、流式与非流式；文砚判 `llm.js` 的底层请求走它。（用户已确认不接 Claude / Anthropic。）
4. 主进程 IPC、模型中心页面、顶栏全局胶囊、Strata 状态轮询；现有业务中直接创建的 OpenAI 客户端全部改为从角色快照取 `LlmClient` 的兼容客户端。

**明确不做（留给后续阶段）**：

- 不在阶段 1 接入 `pipeline.js` 的完整阅卷流程；只打通桥接和底层通道。
- 不重写 `ProjectDetailView.vue`，不在此阶段加入 Canvas 框选/导出新流程。
- 不实现 OMR / 名册 / 旁批（阶段 3），不实现 ECharts 分析（阶段 4）。
- 不改文砚判的 `grader.js`、`prompts.js`、`pipeline.js` 等算法文件。
- 不将 `PreviewDisplayOptions` 的 localStorage 迁移混入阶段 1（列入阶段 2 清理项，见附录 A）。

```text
Renderer (Vue/Pinia)
  ├─ ModelCenterView / role slots / provider & profile cards
  ├─ TopBar GlobalModelSwitcher + StrataStatusPill
  └─ existing views ── window.neuromark.* (preload contracts)
          │ IPC invoke/events
Main process
  ├─ ipc/models.ts         zod validation + IPC
  ├─ ModelCenterService    orchestration: provider fetch, test, CRUD, migration
  ├─ ModelRegistry         repositories + roles + safeStorage + snapshots
  ├─ LlmClient             URL/auth/protocols/retry/timeout/stream/JSON helpers
  │     ├─ openai-compatible/strata adapter
  │     └─ anthropic-messages adapter
  ├─ StrataStatusService   GET /v1/status polling (2s) + events
  ├─ Existing services ───► LlmClient.forRole(snapshot)
  └─ wenyan bridge (createRequire)
           └─ packages/wenyan-core (22 modules, one transport seam)
                 ├─ ocr-local.js ──► resources/ocr
                 └─ align.js ────► resources/align
```

---

## 5. 阶段 1 数据模型（建议冻结）

### 5.1 关系

```text
providers 1 ─── N model_profiles 1 ─── N role_bindings (role 唯一)
  │                    │
  │                    └─ 可同时被多个 role 绑定；删除受限
  └─ 删除 provider 必须先删/迁走其 profiles

roles: grader | vision | omr_qid | rubric_assistant
```

- 每个 **Provider** 保存名称、协议、Base URL、鉴权方式、加密 API Key、最近一次拉取的模型目录缓存。
- 每个 **Model Profile** 绑定 Provider，保存实际模型 ID、显示别名、上下文上限、默认并发数、单次超时、视觉支持、`reasoning_effort`、附加 JSON 请求体。同一底层模型可以有多张卡片（不同别名/参数）。
- **Role Binding** 仅存已显式绑定的槽位；未绑定的非主槽位在解析时回退到 `grader`（界面显示“跟随主判分”）；`grader` 未绑定则抛 `MODEL_ROLE_UNBOUND`。这样新装用户只配一个模型也能跑，四个角色仍可独立覆盖。

### 5.2 DDL（`ensureSchema` 中追加，全部使用 `CREATE TABLE IF NOT EXISTS`）

```sql
CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,              -- openai-compatible | anthropic | strata
  base_url TEXT NOT NULL,              -- 已去尾斜杠的 API 根，如 http://127.0.0.1:8080/v1
  auth_type TEXT NOT NULL,             -- bearer | x-api-key | none
  api_key_ciphertext TEXT NOT NULL DEFAULT '',
  api_key_storage TEXT NOT NULL DEFAULT 'none', -- safeStorage | plaintext | none
  available_models_json TEXT NOT NULL DEFAULT '[]',
  models_fetched_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_model_providers_name
  ON model_providers(name);

CREATE TABLE IF NOT EXISTS model_profiles (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE RESTRICT,
  model_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  context_limit INTEGER NOT NULL,
  default_concurrency INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL,
  supports_vision INTEGER NOT NULL DEFAULT 0,
  reasoning_effort TEXT NOT NULL,      -- none | low | medium | high
  extra_body_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider_id, alias)
);

CREATE INDEX IF NOT EXISTS idx_model_profiles_provider
  ON model_profiles(provider_id);

CREATE TABLE IF NOT EXISTS model_role_bindings (
  role TEXT PRIMARY KEY,               -- grader | vision | omr_qid | rubric_assistant
  profile_id TEXT NOT NULL REFERENCES model_profiles(id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_role_bindings_profile
  ON model_role_bindings(profile_id);
```

同时在 `settings` 表加一次性迁移标记列（只用于避免重复迁移；旧配置列保留只读）：

```sql
ALTER TABLE settings ADD COLUMN model_migrated_at TEXT;
```

`ensureSchema` 末尾开启 `PRAGMA foreign_keys = ON`（只影响新连接；现有表没有外键冲突）。原型阶段的 SQLite 文本常量仍由服务层用 `new Date().toISOString()` 写入，和现有风格一致；不改变现有表的既有列和 JSON 结构。

> 约束值（协议、鉴权方式、reasoning effort、角色）由 zod 在 IPC 入口校验。DDL 不写死 CHECK，避免以后增加协议/角色时 SQLite 改表；违反 FK 的删除由 `ON DELETE RESTRICT` + 服务层 `PROVIDER_IN_USE` / `PROFILE_BOUND` 双重保护。

### 5.3 Drizzle schema 增量（`src/main/database/schema.ts`）

```ts
export const modelProvidersTable = sqliteTable('model_providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  protocol: text('protocol').notNull(),
  baseUrl: text('base_url').notNull(),
  authType: text('auth_type').notNull(),
  apiKeyCiphertext: text('api_key_ciphertext').notNull().default(''),
  apiKeyStorage: text('api_key_storage').notNull().default('none'),
  availableModelsJson: text('available_models_json').notNull().default('[]'),
  modelsFetchedAt: text('models_fetched_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const modelProfilesTable = sqliteTable(
  'model_profiles',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => modelProvidersTable.id, { onDelete: 'restrict' }),
    modelId: text('model_id').notNull(),
    alias: text('alias').notNull(),
    contextLimit: integer('context_limit').notNull(),
    defaultConcurrency: integer('default_concurrency').notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    supportsVision: integer('supports_vision', { mode: 'boolean' })
      .notNull()
      .default(false),
    reasoningEffort: text('reasoning_effort').notNull(),
    extraBodyJson: text('extra_body_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    providerIdx: index('idx_model_profiles_provider').on(table.providerId),
    providerAlias: uniqueIndex('uq_model_profiles_provider_alias').on(
      table.providerId,
      table.alias,
    ),
  }),
);

export const modelRoleBindingsTable = sqliteTable(
  'model_role_bindings',
  {
    role: text('role').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => modelProfilesTable.id, { onDelete: 'restrict' }),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    profileIdx: index('idx_model_role_bindings_profile').on(table.profileId),
  }),
);
```

`Schema` 类型增加这三张表；`client.ts` 的 `ensureColumn(settings, 'model_migrated_at', 'model_migrated_at TEXT')` 同步添加。

### 5.4 密钥与迁移

**API Key**：

- `SecretStore` 封装 Electron `safeStorage`。优先使用 `safeStorage.encryptString`（存入 base64 的 `api_key_ciphertext`，`api_key_storage='safeStorage'`）；启动时 `safeStorage.isEncryptionAvailable()`。
- 若安全存储不可用且 UI 明确传入 `allowPlaintextSecret: true`，才允许降级明文并标记 `api_key_storage='plaintext'`，界面显著告警；否则拒绝保存。渲染端**永远拿不到明文 Key**，DTO 只返回 `hasApiKey` 与 `apiKeyStorage`。日志/错误使用现有 `maskKey` 规则。
- 更新 Provider 时：`apiKey` 省略/空字符串 = 保留旧值；`clearApiKey: true` = 清空；显式非空值 = 重新加密写入。

**旧设置迁移**（启动时、注册 IPC 前执行一次）：

- 条件：`settings` 有行且 `model_migrated_at IS NULL`。
- 若尚无 Provider：从旧行读 `base_url`、`model`、`api_key_encrypted`（旧字段当前是明文）、`timeout_ms`、`reasoning_effort`，创建 Provider（名称“旧设置迁移”，协议默认 `openai-compatible`；旧值看起来是 OpenAI 兼容）和 Profile（别名=模型名；`context_limit=131072`、`default_concurrency=2`、`supports_vision=false`、`extraBody={}`），并把四个角色都绑定到它。若 `safeStorage` 可用则加密旧密钥；不可用则**不静默降级**，Provider 留空 Key、`apiKeyStorage='none'`，在 ModelCenterState 里返回 notice，让用户重新输入。
- 无论是否成功生成模型表中的行，写入 `model_migrated_at`（迁移尝试标记），避免以后删除 Provider 后又被旧行“复活”。旧 `settings` 行的连接/密钥列从此只读，不再被运行期读取。
- 迁移仅在旧 `base_url` 或 `model` 非空时创建 Provider/Profile；两者都为空时只写 `model_migrated_at` 并跳过，避免新装用户先保存温度偏好、之后被误迁出一个空 Provider。
- 旧生成温度、批阅温度等非路由偏好不属于本次模型配置迁移；阶段 1 的 `settings:get`/`settings:save` 收缩为只读写这两项（DTO 改为 `GenerationPreferences = { answerGenerationTemperature, gradingTemperature }`，不再含 baseUrl/model/apiKey/timeout/reasoningEffort），服务层从该偏好读取，不能把这两项塞进模型 Profile 导致“改模型顺带改温度”。旧模型列继续留在 SQLite 中作为迁移源和回滚参考，但不再有运行期读取方。

**llmUsage**：阶段 1 先保持现有表结构，避免在模型中心之外扩大改动面。`LlmClient` 在发起/成功请求时仍由调用方现有 `LlmUsageService` 记用量；是否追加 `provider_id/profile_id/role` 列放到阶段 2 统一处理。

---

## 6. ModelRegistry / LlmClient 设计

### 6.1 公共领域类型

```ts
export type ModelProtocol = 'openai-compatible' | 'anthropic' | 'strata';
export type ModelAuthType = 'bearer' | 'x-api-key' | 'none';
export type ModelRole = 'grader' | 'vision' | 'omr_qid' | 'rubric_assistant';
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export interface ResolvedModelSnapshot {
  role: ModelRole;
  /** 未显式绑定而回退到 grader 时，记录实际生效角色 */
  effectiveRole: ModelRole;
  profile: ModelProfileDto;   // 不可变快照，含 extraBody 对象
  provider: ProviderDto;      // 不含明文 Key
  apiKey: string;             // 仅主进程内存；绝不序列化到 IPC
}
```

`ResolvedModelSnapshot` 在任务开始时创建一次并冻结；顶栏切换后已开始的任务继续使用旧快照（避免一份卷子前后两个模型判分）。模型中心页/顶栏显示的是实时绑定，因此文案应提示“切换对下一次任务生效”。

### 6.2 ModelRegistry 与 Repository

`src/main/llm/repository.ts` 只做 SQLite CRUD、FK 约束错误转换、模型目录缓存读取、迁移标记读写；接受注入的 `Database` 与 `SecretStore`，便于 vitest 用真实内存 SQLite 测试。

`src/main/llm/registry.ts` 提供：

```ts
class ModelRegistry {
  getState(): ModelCenterState;
  saveProvider(input: SaveProviderInput): ModelCenterState;
  deleteProvider(providerId: string): ModelCenterState;
  saveProfile(input: SaveModelProfileInput): ModelCenterState;
  deleteProfile(profileId: string): ModelCenterState;
  setRoleBinding(role: ModelRole, profileId: string | null): ModelCenterState;
  resolveRole(role: ModelRole): ResolvedModelSnapshot; // 精确绑定 → 回退 grader → 抛错
  resolveProfile(profileId: string): ResolvedModelSnapshot;
  listStrataProviders(): ResolvedProviderConfig[];
  buildWenyanChannel(role: ModelRole): WenyanChannel;
}
```

- 删除 Provider：有 Profile 时拒绝（`PROVIDER_IN_USE`）；删除 Profile：被任何 Role 绑定时拒绝（`PROFILE_BOUND`）。
- 解析角色时解密 Key；`auth_type !== 'none'` 且无 Key 时抛 `MODEL_KEY_MISSING`。
- 校验统一在 registry 内完成：名称去空白、唯一、URL 规范化、profile 数值范围、extraBody 必须是 JSON 对象。IPC 再用相同 zod schema 校验一层，防止绕过 preload。
- 所有变更通过 `ModelCenterService` 通知窗口广播完整 `ModelCenterState`，不发送 Key；`models:state-updated` 发给所有 `BrowserWindow`。

**URL 防呆**：只保存 API 根；`normalizeBaseUrl` 去掉尾部斜杠，拒绝 query/fragment，拒绝以 `/chat/completions`、`/messages`、`/responses` 结尾的输入（错误文案明确要求填到 `/v1` 一级）。最终端点 = 去尾斜杠的 `baseUrl` + 协议对应路径（`/chat/completions`、`/messages`、`/models`、Strata 的 `/status`）。**不提供底层端点覆盖框。** 例：`http://127.0.0.1:8080/v1/` → `http://127.0.0.1:8080/v1/chat/completions`、`/v1/models`、`/v1/status`。

### 6.3 LlmClient API

```ts
interface ChatRequest {
  messages: ChatMessage[];          // OpenAI 风格 text / image_url
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
  timeoutMs?: number;               // 缺省用 Profile.timeoutMs
  maxRetries?: number;              // 缺省 2；连通性测试传 0
  signal?: AbortSignal;
  purpose?: string;                 // 日志/用量归因
}

interface ChatResult {
  content: string;
  reasoning: string;
  finishReason: string | null;
  usage: NormalizedUsage | null;    // 统一 input/output/cache/reasoning，再映射到 OpenAI 形状
  raw: unknown;
  model: string;
  latencyMs: number;
}

class LlmClient {
  complete(snapshot: ResolvedModelSnapshot, req: ChatRequest): Promise<ChatResult>;
  stream(snapshot: ResolvedModelSnapshot, req: ChatRequest,
         onDelta: (d: { content?: string; reasoning?: string }) => void,
         signal?: AbortSignal): Promise<ChatResult>;
  /** 供旧 NeuroMark service 保留现有 collect* 代码的最小兼容面 */
  forRole(role: ModelRole): OpenAiCompatibleChatClient;
  /** 文砚判 transport 用：只发一次，不重试 */
  sendOnceForWenyan(input: {
    channel: WenyanChannel; url: string; init: RequestInit;
  }): Promise<Response>;
}
```

- `OpenAiCompatibleChatClient` 是对旧 `OpenAI` 的类型窄化接口，暴露 `chat.completions.create`，并支持其 `stream: true` 迭代器形态；内部用当前 Profile 快照覆盖请求中的 `model`、`reasoning_effort`，但保留调用方传入的 `messages`、`temperature`、`max_tokens`。这样旧 service 的收集/预览/回退逻辑不动，切换顶栏切换的是快照。
- `forRole(role)` 在调用时解析并冻结 Profile 快照；长任务应在任务开头创建一次，而不是每个 chunk 重新解析。迁移后的每个 service 任务入口都遵循这一点。
- `complete/stream` 的最小实现：超时 = `timeoutMs ?? profile.timeoutMs`（每尝试一次计时；连通性测试单独用 `Math.max(60000, profile.timeoutMs)` 且 `maxRetries=0`）；取消时不再重试；`429/5xx/网络/超时` 按指数退避和 `Retry-After` 重试，`400/401/403/404/422`、额度不足、内容过滤、上下文超长不重试（与文砚判 `llm.js` 分类一致）。
- 错误类型 `ModelGatewayError` 带 `code`（复用文砚判码名：`NETWORK_ERROR`、`SERVER_ERROR`、`RATE_LIMITED`、`TIMEOUT`、`AUTH_FAILED`、`QUOTA_EXCEEDED`、`CONTEXT_TOO_LONG`、`CONTENT_FILTERED`、`BAD_REQUEST`、`BAD_RESPONSE`、`CONFIG_MISSING`、`CONFIG_INVALID`、`ABORTED`、`MODEL_ROLE_UNBOUND`、`MODEL_KEY_MISSING`、`SECRET_STORAGE_UNAVAILABLE` 等）和脱敏 `details`。不要泄漏 Key/Authorization。

### 6.4 请求体规则（必须锁定）

对 OpenAI 兼容与 Strata：

1. 基础字段：`model`（Profile 的 `model_id`）、`messages` 原样、可选 `temperature`、`max_tokens`、`response_format`、`stream`。
2. 注入 `reasoning_effort: profile.reasoning_effort`（**四种值原样发送，包括 `none`**）。Strata 不使用 `chat_template_kwargs.enable_thinking` 作为思考开关；代码中不得出现“本地→自动写 enable_thinking”的分支。若用户自己在 `extraBody` 写了 `chat_template_kwargs`，属于显式覆盖，可保留；默认请求里不得出现它。
3. **最后**对请求体做 `Object.assign({}, body, profile.extraBody)`（顶层）；`extraBody` 优先级最高，覆盖所有同名字段（包括 `model`、`reasoning_effort`、`temperature`，这是需求要求的最终合并语义）。UI 在 JSON 编辑框旁明确提示“会覆盖同名字段”。
4. 鉴权：`bearer` → `Authorization: Bearer <key>`；`x-api-key` → `x-api-key: <key>`；`none` 不带。`Content-Type: application/json`；流式加 `Accept: text/event-stream`。

对 Anthropic（`/messages`）：

- 通过 `ModelRegistry` 的 anthropic adapter 把 OpenAI 风格请求转为 Anthropic 消息：
  - `system` 消息提为顶层 `system`；其余 `user`/`assistant` 转入 `messages`。
  - `text` 内容原样；`image_url` 的 data URL 转 `{ type:'image', source:{ type:'base64', media_type, data } }`；http(s) URL 需先抓取字节并转 base64（设大小上限），失败给出清晰错误。
  - `max_tokens` 缺省 4096；传入 `stream:true` 时使用 Anthropic SSE 事件。
  - `reasoning_effort`：`none` → 不发送 `output_config.effort`；`low|medium|high` → `output_config.effort = level`。Anthropic 的 `output_config.effort` 支持 low/medium/high（以及 xhigh/max），不接受 none，所以 none 用省略表示（参考 [Anthropic Effort 文档](https://platform.claude.com/docs/en/build-with-claude/effort)）。`extraBody` 仍最后浅合并。
  - 带 `anthropic-version: 2023-06-01` 请求头。响应（含流式）需归一化为调用方所用的 OpenAI 形状：`choices[].message/content`、`reasoning_content`、`usage.prompt_tokens/completion_tokens` 等；流式把 Anthropic 的 `content_block_delta`/`message_delta` 转成 OpenAI chunk 形状。
- 本阶段仅对本机 Strata 做真实连通性验收；Anthropic 用 mock HTTP 测试请求体、错误映射与流式翻译，不要求联网密钥。

### 6.5 流式、错误与 JSON 抢救

- `LlmClient` 自己解析 OpenAI/Strata 的 `data:` SSE 行、`[DONE]`、usage chunk；保留 `reasoning_content` / reasoning 字段；对 HTTP 200 但内容为空、带 `<think>`、content/reasoning 里只有一处有 JSON 的情况，需要与上游 `llm.js` 同样的内容择优。文砚判 bridge 由上游完成择优，TS 客户端不重复做；旧 service 兼容客户端采用与上游相同的规则（作为独立测试覆盖）。
- JSON 抢救（`extractJson`、`salvageResultItems`、控制字符修复、尾逗号、代码块、reasoning 混入）**不重新实现**：文砚判模块继续使用原 `src/llm.js` 的导出。TS 层只负责可靠取回文本/流并暴露内容，不改变这些函数。
- 2.6.0 前缀缓存布局（静态前置、作答垫底、静态收尾）由 `prompts.js` 原样产出；`LlmClient` 不重排/重写 `messages`，不插入额外 system 消息。回归测试直接移植上游 `test/prompt-prefix.test.js` 的六条断言（两卷共享前缀 ≥60%，扣分 ≥50%，总体说明/材料各一次，schema 无 hit/miss，分叉点不早于作答分隔行，收尾提醒静态且位于作答之后），再追加“经过 LlmClient 发往 transport 的 messages 逐字不变”。

### 6.6 本地 Strata `/v1/status` 适配

本机网关源码确认响应形状为（`GET /v1/status`，带 API Key；可用 `?model=` 指定模型）：

```json
{
  "service": "strata-gateway",
  "model": "qwen3.8-flash-next-iq3_s",
  "loaded": true,
  "auto_load": true,
  "activity": {
    "state": "generating",
    "phase": "running",
    "tok_s": 42.3,
    "prefill_tok_s_mean": 1234.5,
    "queued": 0
  },
  "gateway": {
    "name": "strata-unified",
    "models": ["qwen3.8-flash-next-iq3_s"],
    "active_model": "qwen3.8-flash-next-iq3_s",
    "active_requests": 1,
    "busy": true,
    "queued": 0,
    "phase": "running"
  }
}
```

- `StrataStatusService` 只轮询 `protocol === 'strata'` 的 Provider；有至少一个本地/配置的 Strata Provider 才启动定时器；`setInterval 2000ms`，每次请求超时 2500ms，上一个请求未完成就跳过本轮，失败只标记 `reachable:false` 不抛到主界面。
- 使用同一 Provider 的鉴权头和 Key；不把 Key 写进 URL；`/v1/status` 不加载模型。
- 映射为 `StrataGatewayStatus`：`providerId`、`reachable`、`loadedModel`（仅 loaded 且 `model` 非空时）、`activityState`、`phase`、`tokPerSecond`、`prefillTokPerSecond`、`queued`、`gatewayModels`、`gatewayActiveModel`、`activeSlots`、`polledAt`、`error`。
- `activeSlots` 由主进程的 `RuntimeTracker` 维护：每个角色/Provider 的进行中请求计数；只显示当前有进行中请求对应的槽位。若网关 `activity.state` 是 generating 但没有本应用的在途请求，显示“网关生成中（外部请求）”，不伪造槽位。
- 顶栏状态胶囊只在存在 Strata Provider 时出现；显示“已加载 <alias/model> · <N> tok/s”（无数据时 `—`）；点击可查看提供者、槽位、排队数、状态更新时间和错误。离线时显示灰/红点。
- 生命周期：`StrataStatusService.start()` 在 bootstrap 后、注册 IPC 后启动；窗口全关/应用退出时 `stop()`。

---

## 7. IPC 协议清单（阶段 1 新增）

### 7.1 渲染端 DTO

```ts
export type ModelProtocol = 'openai-compatible' | 'anthropic' | 'strata';
export type ModelAuthType = 'bearer' | 'x-api-key' | 'none';
export type ModelRole = 'grader' | 'vision' | 'omr_qid' | 'rubric_assistant';
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';
export type ApiKeyStorage = 'safeStorage' | 'plaintext' | 'none';

export interface RemoteModelItem {
  id: string;
  ownedBy?: string;
  label?: string;
}

export interface ProviderView {
  id: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  authType: ModelAuthType;
  hasApiKey: boolean;
  apiKeyStorage: ApiKeyStorage;
  models: RemoteModelItem[];
  modelsFetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveProviderInput {
  id?: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  authType: ModelAuthType;
  apiKey?: string;               // 留空=保留旧 Key；新建时必须显式
  clearApiKey?: boolean;
  allowPlaintextSecret?: boolean; // 仅安全存储不可用时的显式降级确认
}

export interface ModelProfileView {
  id: string;
  providerId: string;
  modelId: string;
  alias: string;
  contextLimit: number;
  defaultConcurrency: number;
  timeoutMs: number;
  supportsVision: boolean;
  reasoningEffort: ReasoningEffort;
  extraBody: Record<string, unknown>; // JSON 对象，不是字符串
  createdAt: string;
  updatedAt: string;
}

export interface SaveModelProfileInput {
  id?: string;
  providerId: string;
  modelId: string;
  alias: string;
  contextLimit: number;
  defaultConcurrency: number;
  timeoutMs: number;
  supportsVision: boolean;
  reasoningEffort: ReasoningEffort;
  extraBody: Record<string, unknown>;
}

export interface RoleBindingView {
  role: ModelRole;
  profileId: string | null;       // null = 跟随主判分（grader 自己为未绑定）
  effectiveProfileId: string | null; // 解析结果，供 UI 标示“跟随”
  updatedAt: string | null;
}

export interface ModelCenterState {
  providers: ProviderView[];
  profiles: ModelProfileView[];
  bindings: Record<ModelRole, RoleBindingView>;
  secretStorageAvailable: boolean;
  notices: Array<{ code: string; message: string }>;
  migration: { migrated: boolean; migratedAt: string | null };
}

export interface ProviderModelCatalog {
  providerId: string;
  models: RemoteModelItem[];
  fetchedAt: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  providerId: string;
  profileId: string;
  modelId: string;
  endpoint: string;
  latencyMs: number;
  message: string;
  httpStatus?: number;
}

export interface StrataGatewayStatus {
  providerId: string;
  reachable: boolean;
  loadedModel: string | null;
  activityState: string | null;
  phase: string | null;
  tokPerSecond: number | null;
  prefillTokPerSecond: number | null;
  queued: number;
  gatewayModels: string[];
  gatewayActiveModel: string | null;
  activeSlots: ModelRole[];
  polledAt: string;
  error: string | null;
}

// 旧 settings:get/settings:save 收缩后只保留这两个非路由参数
export interface GenerationPreferences {
  answerGenerationTemperature: number;
  gradingTemperature: number;
}
```

第 7.5 节说明 `settings:get/save` 如何从旧 `GlobalLlmSettings` 切换为 `GenerationPreferences`。

### 7.2 新增 invoke 通道

| 通道 | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `models:get-state` | — | `ModelCenterState` | 启动、页面进入、事件缺失时兜底 |
| `models:save-provider` | `SaveProviderInput` | `ModelCenterState` | 新建/更新；zod 校验；写 SecretStore；广播 |
| `models:delete-provider` | `providerId: string` | `ModelCenterState` | 有 Profile 时拒绝并返回可读错误 |
| `models:fetch-remote-models` | `providerId: string` | `ProviderModelCatalog` | 调 `GET baseUrl/models`，用 Provider 的鉴权；缓存到 Provider 行；不加载模型 |
| `models:save-profile` | `SaveModelProfileInput` | `ModelCenterState` | 新建/更新；同 Provider 别名唯一；校验 extraBody JSON 对象 |
| `models:delete-profile` | `profileId: string` | `ModelCenterState` | 被任一角色绑定时拒绝 |
| `models:test-profile` | `profileId: string` | `ConnectionTestResult` | 发短对话请求；`timeout >= 60s`，`maxRetries=0`；可被页面取消或无；不改变绑定 |
| `models:set-role-binding` | `role: ModelRole, profileId: string \| null` | `ModelCenterState` | `null` 取消显式绑定，回退主判分；返回解析后的 effective |
| `models:get-gateway-statuses` | — | `StrataGatewayStatus[]` | 最近一次轮询结果；无 Strata Provider 时 `[]` |
| `models:refresh-gateway-statuses` | — | `StrataGatewayStatus[]` | 立即触发一轮，不等待下一次定时器 |

所有可预期的失败（名字冲突、URL 非法、Key 缺失、safeStorage 不可用、删除受限、拉取模型失败）以 Error 抛出，IPC 层把可读中文 message 透出；**不把 Key/Authorization 放进入参回显或错误详情**。对“未绑定/无密钥”这类需要程序判断的情况，message 前缀固定为错误码（如 `MODEL_KEY_MISSING: ...`），渲染端只展示 message，不依赖 Electron 序列化的自定义属性。

### 7.3 新增事件

| 事件 | 负载 | 触发时机 |
| --- | --- | --- |
| `models:state-updated` | `ModelCenterState` | 任意 Provider/Profile/Binding 变更、迁移完成、拉取模型缓存成功 |
| `models:gateway-statuses-updated` | `StrataGatewayStatus[]` | 每轮状态轮询后、刷新后、Provider 增删影响轮询集合后 |

### 7.4 preload 新增面

```ts
window.neuromark.models = {
  getState(): Promise<ModelCenterState>;
  saveProvider(input: SaveProviderInput): Promise<ModelCenterState>;
  deleteProvider(providerId: string): Promise<ModelCenterState>;
  fetchRemoteModels(providerId: string): Promise<ProviderModelCatalog>;
  saveProfile(input: SaveModelProfileInput): Promise<ModelCenterState>;
  deleteProfile(profileId: string): Promise<ModelCenterState>;
  testProfile(profileId: string): Promise<ConnectionTestResult>;
  setRoleBinding(role: ModelRole, profileId: string | null): Promise<ModelCenterState>;
  getGatewayStatuses(): Promise<StrataGatewayStatus[]>;
  refreshGatewayStatuses(): Promise<StrataGatewayStatus[]>;
  onStateUpdated(handler: (state: ModelCenterState) => void): () => void;
  onGatewayStatusesUpdated(handler: (statuses: StrataGatewayStatus[]) => void): () => void;
};
```

`contracts.ts` 中 `NeuromarkApi` 增加 `models` 字段；`preload/index.ts` 通过 `ipcRenderer.invoke` / `ipcRenderer.on` 按现有模式封装并返回清理函数。

### 7.5 `settings` 旧通道处置

- 阶段 1 内完成调用方迁移后，`settings:get` / `settings:save` **只读写非模型偏好**（生成温度/批阅温度）；`settings:test` 从 IPC 注册表和 preload 移除，模型后端表单同时从 `SettingsView` 移除。`contracts.ts` 中旧 `GlobalLlmSettings`/`SaveGlobalLlmSettingsInput`/`TestLlmConnectionPayload` 被 `GenerationPreferences` 及新增 models DTO 取代；旧 `settings` 行的 base_url/model/api_key/timeout/reasoning_effort 列不再有 API 入口。
- 兼容写入：若全新安装后用户在模型中心配置前先保存温度偏好，`settings` 行不存在时需要插入一条 `base_url=''`、`model=''`、`api_key_encrypted=''`、`storage_mode='plainText'`、`model_migrated_at=<now>` 的行，避开旧列 NOT NULL 约束，也避免下次启动把空配置误迁移成 Provider。新库上的这些旧列不参与任何模型路由。
- 旧 `settings` 表保留用于一次性迁移和非路由偏好，不删除历史行。`SettingsView` 中“参考答案生成模板”和“后处理脚本”保留。
- 任何源码里如果还存在 `new OpenAI(` 或从 `settings.baseUrl/model/apiKey` 直连模型，都视为阶段 1 验收失败（迁移代码与类型定义除外）。

---

## 8. UI 方案（阶段 1）

### 8.1 信息架构

- 侧栏新增“模型中心”（`/models`，`ModelsView.vue`），位置在“项目页面”之后、后台任务之前；原有“全局设置”保留，但只放模板/非路由偏好，不再放 Base URL / 模型 / Key / 思考强度 / 超时。页面顶部可放“模型后端已迁移到模型中心”的链接。
- 顶栏 `TopContextBar.vue` 右侧在现有“词流视图”按钮旁加入：
  - `GlobalModelSwitcher`：常驻胶囊。显示主判分模型别名/名称；点击弹出四行角色槽位快捷切换。
  - `StrataStatusPill`：仅存在 Strata Provider 时显示；显示状态点、已加载模型、tok/s；点击弹出详细状态。
- 模型中心采用“左供应商、中预设卡片、右角色槽位”三栏；小窗口时改为上下堆叠。所有控件用现有 Naive UI 组件和 Glass 主题风格，不引入 Tailwind。

### 8.2 模型中心组件

| 组件/文件 | 职责 |
| --- | --- |
| `views/ModelsView.vue` | 页面骨架、空状态、加载/错误、三栏布局 |
| `components/models/ProviderPanel.vue` | 供应商列表、连接状态点、协议标签、添加按钮、删除/编辑入口 |
| `components/models/ProviderEditorModal.vue` | 名称、协议、Base URL、鉴权方式、API Key（编辑时留空=保留）、保存；显示安全存储不可用/明文降级警告 |
| `components/models/ModelProfileGrid.vue` | 当前 Provider 的预设卡片网格、空状态、添加预设 |
| `components/models/ModelProfileCard.vue` | 显示别名、模型 ID、上下文、并发、超时、视觉、reasoning effort、附加 JSON 摘要、绑定角色标签、测试/编辑/复制/删除按钮 |
| `components/models/ModelProfileEditorModal.vue` | 可从 `/v1/models` 缓存下拉选模型 ID，也可手填；别名、数值范围、视觉开关、reasoning effort 四选项、`extraBody` JSON 编辑与即时校验；保存前展示“附加 JSON 最后合并、会覆盖同名键”提示 |
| `components/models/RoleBindingPanel.vue` | 四个槽位，每个 Provider→Profile 分组下拉；非主角色可“跟随主判分”；显示 effective 模型与模型 ID；保存后立即持久化并反馈 |
| `components/models/ConnectionTestInline.vue` | 预设卡片的测试按钮与 60s+ 等待提示/结果/耗时；冷启动时显示“正在等待本地模型加载，可能需要 30 秒以上” |
| `components/models/GlobalModelSwitcher.vue` | 顶栏胶囊 + 四角色快捷切换弹出层；显示“切换对下一次任务生效” |
| `components/models/StrataStatusPill.vue` | 网关状态点/已加载模型/tok/s/队列/活跃槽位浮层 |
| `stores/models.ts` | 加载状态、Provider/Profile/Binding 缓存、mutations、事件订阅、错误消息；启动时 `bootstrap()`，订阅 `state-updated` 与 `gateway-statuses-updated` |
| `utils/model-labels.ts`（可选） | 角色/协议/鉴权中文标签与图标映射 |

### 8.3 交互细节

- Provider 变更用 full-state 替换，避免局部乐观更新导致多窗口状态不一致。`modelsStore.applyState(state)` 是唯一写入口。
- 拉取 `/v1/models`：成功后把目录缓存到 Provider 行，并在新建预设弹窗提供搜索选择；不自动建 profile。失败保留旧缓存并可重试。
- 测试连接：使用已保存的 Profile（保存后按钮可用）；请求在途时禁按钮、显示耗时/冷启动说明；失败消息按认证/限流/超时/模型不存在分类可读文案。
- 角色绑定：主判分未绑定时整页显示黄色提示“尚未配置主判分模型”；其他槽位未绑定时显示“跟随主判分”。顶部胶囊在主判分未绑定时显示“未配置模型”，点击引导到模型中心。
- 顶部切换：只改绑定，不重启任务；变更后现有运行中的任务不取消、不换模型。文案明确。
- 网关状态：2s 刷新；离线时不弹错误窗，只变灰点；恢复自动变绿。`tok/s` 为空显示 `—`，不用 0 伪装；`activity.state=generating` 显示模型与吞吐。
- 保持现有字体/圆角/颜色变量；不更改全局主题色。

---

## 9. 现有 LLM 调用方的迁移映射

| 调用方 | 阶段 1 后的角色/入口 | 不可改变的行为 |
| --- | --- | --- |
| `answerGeneratorService` | 任务开始解析 `rubric_assistant` 快照，用兼容客户端替换 `new OpenAI`；保留流式、流式中断超时、非流式回退、进度/推理文本、草稿恢复 | 提示词、JSON schema、图片编码、生成状态机不变 |
| `gradingService` | rubric 生成使用 `rubric_assistant`，批阅与复评链使用 `grader`；两个快照各自在对应阶段开始时解析 | 现有提示词、rubric 缓存、评分字段、结果文件与导出格式不变；本阶段不换文砚判引擎 |
| `smartNameMatchService` | 开始生成快照时解析 `rubric_assistant`；删掉 `settings.getSettings()` + `new OpenAI` | 匹配用提示词、schema、UI 快照不变 |
| `scorePostProcessService` | 开始 AI 脚本生成时解析 `rubric_assistant`；保留重试/校验 | 脚本沙箱、校验逻辑不变 |
| `settingsService` | 只保留非路由偏好（生成温度/批阅温度等）与迁移读取；模型连接/测试方法移除或不再被调用 | 不再读旧模型列给运行期使用 |
| 文砚判 `llm.js` | 通过 bridge 的 `__neuromark` 角色字段解析快照，经 transport 单次发送；上游重试/超时不改 | JSON 抢救、错误码、scheduler、前缀布局不变 |
| `llmUsageService` | 调用方照旧记录用量；模型名从实际发出的快照取 | 表结构与计费算法本阶段不变 |

实现时优先把各 service 现有的 `client: OpenAI` / `ChatCompletionCreateParams*` 类型换成 `LlmClient` 暴露的窄接口；如 TS 结构类型不兼容，只做类型适配，不改运行时收集逻辑。

---

## 10. 新增/修改文件清单

### 10.1 新增

**文砚判内核与桥**

- `packages/wenyan-core/package.json`（`"type": "commonjs"`、`main: "index.cjs"`、`private: true`，版本/描述标明 2.8.1 + commit）
- `packages/wenyan-core/index.cjs`（懒加载导出 22 个模块；导出 `version`、`upstreamCommit`、`shutdown`）
- `packages/wenyan-core/upstream.json`（上游版本、提交、文件 SHA-256；`llm.js` 标注 patched + 补丁锚点）
- `packages/wenyan-core/README.md`（同步方式、两处补丁、平台要求）
- `packages/wenyan-core/src/`（22 个上游模块原样复制；仅 `llm.js` 两处带标记补丁）
- `packages/wenyan-core/public/{thinking,memory-store,omr,roster}.js`（原样复制）
- `scripts/sync-wenyan-core.mjs`（复制、打补丁、写 manifest、`--check`）
- `vendor/ocr/**`、`vendor/align/align_engine.exe`（从本机安装目录复制；二进制目录加来源说明，不纳入代码算法）

**主进程模型层**

- `src/main/llm/types.ts`（领域类型、角色常量、内部 DTO）
- `src/main/llm/errors.ts`（`ModelGatewayError`、错误码）
- `src/main/llm/secrets.ts`（`SecretStore` + safeStorage 降级策略）
- `src/main/llm/repository.ts`（SQLite CRUD、FK/唯一约束、缓存序列化）
- `src/main/llm/registry.ts`（Provider/Profile/Role 解析；URL 校验；迁移协调）
- `src/main/llm/migrateLegacy.ts`（旧 settings 一次性迁移）
- `src/main/llm/llmClient.ts`（请求装配、重试/超时/取消、流式、兼容客户端）
- `src/main/llm/protocols/openaiCompatible.ts`（OpenAI/Strata 请求/响应/SSE）
- `src/main/llm/protocols/anthropicMessages.ts`（Anthropic 请求/响应/SSE 转换）
- `src/main/llm/requestMerge.ts`（reasoning_effort / extraBody 最后合并的纯函数，便于测试）
- `src/main/llm/strataStatusService.ts`（2s 轮询、状态映射、停启）
- `src/main/llm/runtimeTracker.ts`（角色在途请求计数）
- `src/main/llm/modelCenterService.ts`（Provider 拉取模型、Profile 测试、编排与广播）
- `src/main/wenyan/coreBridge.ts`（`createRequire`、路径解析、env、生命周期、transport 注册）
- `src/main/wenyan/llmTransport.ts`（`sendOnceForWenyan` + channel 解析 + 上游 `LlmError` 映射）
- `src/main/wenyan/channels.ts`（从角色快照构造文砚判 channel）
- `src/main/ipc/models.ts`

**渲染端**

- `src/renderer/src/views/ModelsView.vue`
- `src/renderer/src/components/models/ProviderPanel.vue`
- `src/renderer/src/components/models/ProviderEditorModal.vue`
- `src/renderer/src/components/models/ModelProfileGrid.vue`
- `src/renderer/src/components/models/ModelProfileCard.vue`
- `src/renderer/src/components/models/ModelProfileEditorModal.vue`
- `src/renderer/src/components/models/RoleBindingPanel.vue`
- `src/renderer/src/components/models/ConnectionTestInline.vue`
- `src/renderer/src/components/models/GlobalModelSwitcher.vue`
- `src/renderer/src/components/models/StrataStatusPill.vue`
- `src/renderer/src/stores/models.ts`

**测试**

- `tests/unit/wenyan-core-bridge.test.ts`（prompt 前缀、grader、llm transport seam、JSON 抢救）
- `tests/unit/wenyan-native.test.ts`（真实 align/ocr 冒烟，环境变量/二进制存在时运行，缺失时明确 skip）
- `tests/unit/model-registry.test.ts`（CRUD、FK/唯一约束、角色回退、迁移、快照冻结）
- `tests/unit/model-secrets.test.ts`（safeStorage 假实现、明文降级显式确认、不可用拒绝）
- `tests/unit/llm-client.test.ts`（URL 拼接、基请求、超时、重试/取消、错误码、流式）
- `tests/unit/model-protocols.test.ts`（openai/strata reasoning_effort、extraBody 最后合并、Anthropic 转换与 SSE）
- `tests/unit/strata-status.test.ts`（`/v1/status` 响应映射、轮询停启、离线不崩）
- 可能扩展的 `tests/unit/` 既有 service 测试以适配窄接口（`grading-service.test.ts` 等）

### 10.2 修改

- `src/main/database/schema.ts`、`src/main/database/client.ts`
- `src/main/index.ts`（bootstrap 顺序：DB → 迁移 → registry → models 服务 → 现有服务注入；启动状态轮询）
- `src/main/services/types.ts`、`src/main/services/settingsService.ts`、`answerGeneratorService.ts`、`gradingService.ts`、`smartNameMatchService.ts`、`scorePostProcessService.ts`（仅模型入口/类型适配）
- `src/main/ipc/index.ts`、`src/main/ipc/settings.ts`
- `src/preload/contracts.ts`、`src/preload/index.ts`
- `src/renderer/src/router/index.ts`、`src/renderer/src/components/NavSidebar.vue`、`src/renderer/src/components/TopContextBar.vue`、`src/renderer/src/App.vue`、`src/renderer/src/views/SettingsView.vue`
- `src/renderer/src/stores/settings.ts`（移除模型字段处理）
- `build/electron-builder.yml`
- `package.json`（如需要给 `build`/测试/构建增加 core 相关脚本；新增 `packages/wenyan-core` 不通过 npm workspace 安装）
- `tsconfig.node.json` / `tsconfig.json`（如 `packages/wenyan-core` 的 CJS 检测或 `include` 造成类型检查问题，需要明确排除它；首选不改 TS 对其源码的编译）
- `README.md` 或 `docs/` 同步说明（可选）

---

## 11. 阶段 1 任务拆分（建议顺序）

> 本机无 Git，省略 commit 步骤；每个任务结束时把文件清单/命令输出写入阶段验收记录。每个任务都必须保持现有 `npm run typecheck` 与相关单测可过（允许后续任务调用尚未实现的接口时先跑局部测试，但最终门禁见第 12 节）。

### Task 1：固化文砚判源码与可重复同步机制

**Files:** `packages/wenyan-core/**`, `scripts/sync-wenyan-core.mjs`, `tests/unit/wenyan-core-bridge.test.ts`

**Interfaces:**
- Consumes: 上游路径（命令行参数）、提交 `a1ddb47` 文件树
- Produces: `require('.../packages/wenyan-core')` 导出 `prompts` / `grader` / `llm` / `align` / `ocr` / `pipeline` 等模块；`upstream.json`

- [ ] 写 `scripts/sync-wenyan-core.mjs`：复制 22 个 `src` 文件 + 4 个 `public` 文件，应用 3.3 的两处锚点替换；锚点缺失或 `--check` 哈希不一致直接退出非零。按文件记录上游 SHA-256，`llm.js` 单独记录 patched 后的哈希。
- [ ] 创建 `packages/wenyan-core/package.json`（`type: commonjs`）和 `index.cjs`；`index.cjs` 延迟加载，避免直接 require 时拉起 OCR/align 进程。
- [ ] 写 `wenyan-core-bridge.test.ts`：复用上游 `prompt-prefix.test.js` 的 6 条断言，断言判分/扣分共享前缀阈值、总体说明/材料单次出现、schema 无 hit/miss、分叉点、静态收尾；用 fixture 调 `grader.gradeSheet` 验证 exact/numeric/multi/AI 分数封顶；断言 `llm.extractJson` 仍能抢救控制字符/代码块/推理混入。`npm run test:unit -- tests/unit/wenyan-core-bridge.test.ts` 通过。
- [ ] 写“transport seam”测试：设置 `globalThis.__NEUROMARK_WENYAN_TRANSPORT__` 为一个返回假 Response 的函数，调用 `require(...)` 暴露的 `llm.callChat` 或 `reference.generateReferenceRubrics`，断言实际走 transport（无网络）；测试结束恢复全局。
- [ ] 给 `llm.testConnection` 增加配置超时测试锚点（可放在本任务或 Task 7）；确认 30s 死上限已移除。

**完成判断：** 21 个文件哈希与上游一致；`llm.js` 仅两处标记差异；prompt/grader/JSON 测试通过。

### Task 2：原生资源与桥接启动

**Files:** `vendor/ocr/**`, `vendor/align/align_engine.exe`, `src/main/wenyan/coreBridge.ts`, `build/electron-builder.yml`, `tests/unit/wenyan-native.test.ts`

**Interfaces:**
- Consumes: 本机 `D:\Program Files\wenyan-pan\resources\{ocr,align}`
- Produces: 主进程可解析的 `resolveCoreEntryPath()`、`configureWenyanRuntime()`、`shutdownWenyanCore()`；打包后资源路径

- [ ] 复制 OCR 目录与 `align_engine.exe` 到仓库 `vendor/`；在 `vendor/README.md` 注明来源机器/目录但不要复制任何密钥或用户路径以外的敏感信息（源路径可写）。
- [ ] `coreBridge.ts`：用 `createRequire(import.meta.url)` 加载 `process.resourcesPath/wenyan-core/index.cjs`（打包）或仓库 `packages/wenyan-core/index.cjs`（开发）；就绪前设置 `WENYAN_OCR_DIR`、`WENYAN_ALIGN_EXE`（开发）与 `WENYAN_TEMPLATE_DIR`（userData 下）。注册前确保 `app.whenReady()` 已完成。
- [ ] `electron-builder.yml` 添加 `extraResources`（ocr、align、wenyan-core）和 `win.signAndEditExecutable: false`；在 Task 13 实际跑包验证路径。
- [ ] `wenyan-native.test.ts`：用 Sharp 生成带四角黑块和简单内容的合成图；通过 env 真实调用 `align.alignImages` 检查 `items.length` 和状态字段、调用 `ocr.ocrDataUrl` 检查返回形状/成功码。若二进制不存在或非 win32，测试 `skip` 并打印原因；本机应真实通过。`npm run test:unit -- tests/unit/wenyan-native.test.ts`。
- [ ] 主进程退出时 `shutdownOcr()`；日志确认无 OCR 子进程残留。

**完成判断：** 在本机（Windows、二进制存在）原生测试不 skip，OCR/align 都有真实进程输出验证。

### Task 3：三张模型表、密钥、迁移

**Files:** `src/main/database/schema.ts`, `client.ts`, `src/main/llm/{types,errors,secrets,repository,migrateLegacy}.ts`, `tests/unit/model-registry.test.ts`, `model-secrets.test.ts`

- [ ] 按第 5 节加入 DDL、Drizzle 表、索引、`model_migrated_at` 列；开启 `PRAGMA foreign_keys = ON`。
- [ ] 实现 `SecretStore`，用可注入的 `safeStorageLike` 以便测试；实现保存/保留/清除/解密；错误用
  `SECRET_STORAGE_UNAVAILABLE`，不把明文写入日志。
- [ ] Repository CRUD + `deleteProvider`/`deleteProfile` 的约束转译；先测试后实现：名称唯一、`(provider_id, alias)` 唯一、存在 Profile 时删 Provider 报 `PROVIDER_IN_USE`、被角色绑定时删 Profile 报 `PROFILE_BOUND`。
- [ ] `migrateLegacySettings` 测试：有旧行、无模型表 → 生成 provider/profile/all-role 绑定、加密 Key、写 `model_migrated_at`；再次启动不重复；safeStorage 不可用 → 不写明文、返回 notice；旧行没有 Key 时不报错。
- [ ] 单测命令：`npm run test:unit -- tests/unit/model-registry.test.ts tests/unit/model-secrets.test.ts`。

**完成判断：** 用真实 SQLite 文件/内存库测试通过的永久化；无明文 Key 出现在 DTO 或日志。

### Task 4：ModelRegistry 角色解析与 URL/Profile 校验

**Files:** `src/main/llm/registry.ts`, `src/main/llm/repository.ts`, `tests/unit/model-registry.test.ts`

- [ ] `normalizeBaseUrl`（去尾斜杠、拒绝 query/hash、拒绝完整 endpoint 后缀）和 endpoint join 的纯函数；测试 `'http://x/v1/'`、空串、非 http、以 `/chat/completions`/`/messages` 结尾、带查询参数等。
- [ ] `saveProfile` 校验：contextLimit、concurrency、timeout、supportsVision、reasoning effort 四值、extraBody 必须对象且可 JSON 序列化；alias 同 Provider 唯一。
- [ ] `resolveRole`: 精确绑定优先；`vision`/`omr_qid`/`rubric_assistant` 无绑定时回退 `grader`；无 grader 时抛 `MODEL_ROLE_UNBOUND`；key 缺失抛 `MODEL_KEY_MISSING`。
- [ ] 快照冻结测试：创建解析结果后切换绑定，旧快照的 profileId/modelId 不变；`getState` 不包含 apiKey/ciphertext；`buildWenyanChannel(role)` 字段正确、无 `thinking` 字段、`__neuromark` 携带角色。
- [ ] 测试：`npm run test:unit -- tests/unit/model-registry.test.ts`。

### Task 5：LlmClient 核心、OpenAI/Strata 协议、兼容客户端

**Files:** `src/main/llm/llmClient.ts`, `protocols/openaiCompatible.ts`, `requestMerge.ts`, `tests/unit/llm-client.test.ts`

- [ ] 通过可注入 `fetchImpl` 实现 `complete`，先写 / 后实现请求测试：
  - URL join：`http://x/v1/` + `/chat/completions` 不出现双斜杠、不重复 `/chat/completions`；
  - `bearer` / `x-api-key` / `none` 头部正确；不发送空 Authorization；
  - Profile `model` 覆盖调用方 payload 中的 `model`；
  - `reasoning_effort` 四种值（重点 Strata `none`）原样发送；默认 body 中不存在 `chat_template_kwargs`；
  - Profile `extraBody` 最后合并，覆盖 `temperature`/`reasoning_effort`；测试一个额外字段；
  - 超时使用 `profile.timeoutMs`，测试用 fake timers 或可控 fetch；连通性测试超时下限 60s（构造 profile timeout 5000，测试请求仍用 60000+），不出现 30000 上限；
  - 429/5xx 按次数重试（`maxRetries` 生效），400/401/`CONTENT_TOO_LONG` 不重试；AbortSignal 取消后不再重试；
  - 错误码符合 6.3 的集合，message 不包含 Key。
- [ ] `forRole` 兼容客户端用内存中的 OpenAI 风格响应对象/异步迭代器测试 `.chat.completions.create`，包含流式 chunk 的 content/reasoning/usage 映射；确认调用方能复用现有收集逻辑。
- [ ] 测 `sendOnceForWenyan`：只发一次不重试；传入 `AbortSignal`；解析上游已构造 body 后再做 Profile 覆盖与 extraBody 最后合并；Strata 请求最终 body 中 `reasoning_effort` 存在、没有自动 `chat_template_kwargs`；如果 Profile extraBody 显式写了 `chat_template_kwargs`，保留。
- [ ] 命令：`npm run test:unit -- tests/unit/llm-client.test.ts`。

### Task 6：Anthropic 协议与流式转换

**Files:** `src/main/llm/protocols/anthropicMessages.ts`, `tests/unit/model-protocols.test.ts`

- [ ] 写转换测试：系统消息提取、user/assistant 文本消息映射、data URL 图片 → base64 image source、`max_tokens` 默认 4096、`reasoning_effort` 映射（none 省略；low/medium/high → output_config.effort）、`extraBody` 最后合并、`anthropic-version` 头、鉴权头按 authType。用本地 mock HTTP 服务器检查真实请求体/URL `/messages`。
- [ ] 流式转换测试：mock Anthropic SSE（message_start/content_block_start/content_block_delta/message_delta）→ OpenAI chunk 形状（content/reasoning/usage/finish_reason），`[DONE]` 正常结束；错误事件映射为 ModelGatewayError。
- [ ] 非流式响应转换：usage 映射（input/output/cache）和 content block 拼接；tool 不支持时给出清晰错误（本阶段不实现工具调用）。
- [ ] 命令：`npm run test:unit -- tests/unit/model-protocols.test.ts`。
- 说明：真实联网 Anthropic 不在本阶段验收必需，接口形状以 mock 测试锁定；本机 Strata 实际验收在 Task 11/13。

### Task 7：文砚判 transport 接入 LlmClient

**Files:** `src/main/wenyan/llmTransport.ts`, `channels.ts`, `coreBridge.ts`, `tests/unit/wenyan-core-bridge.test.ts`

- [ ] 注册 `globalThis.__NEUROMARK_WENYAN_TRANSPORT__` 为 bridge 的 transport；实现 `resolveModelSnapshotFromChannel`：优先 `config.__neuromark.profileId`，否则 `role`；缺失/未绑定/无 Key 抛出上游 `LlmError`（用 bridge 导出的构造函数），错误码沿用上游（`CONFIG_MISSING` 等）。
- [ ] 实现 `sendOnceForWenyan`：从上游 `init.body` 解析 OpenAI 风格 body，注入 Profile model、reasoning_effort，最后合并 extraBody；根据 Provider 协议路由到 OpenAI/Strata 或 Anthropic；HTTP 错误转成带状态码的 Response；网络错误抛出让上游重试。不要重复重试。
- [ ] 测试：用假 transport 拦截，验证 `reference.generateReferenceRubrics` 或 `advice.generateAdvice` 等实际使用 `callChat` 的模块可通过 facade 返回并解析；另用一个 500→200 的假 transport 验证上游 `callChat` 的重试仍在（装配 `maxRetries:1` 等）；断言传输前后 messages 深度相等。
- [ ] 测试 timeout：用配置 60s 的 `config` 走 `testConnection`，断言不会在 30s 前被内部截断；耗时测试用 fake timers/注入 timer，不真等 60s。

### Task 8：迁移现有 service 与清理旧模型配置通道

**Files:** `answerGeneratorService.ts`, `gradingService.ts`, `smartNameMatchService.ts`, `scorePostProcessService.ts`, `settingsService.ts`, `ipc/settings.ts`, 对应 service 测试、`src/main/services/types.ts`

- [ ] 定义 `OpenAiCompatibleChatClient` 窄类型并让 service 的 `client` 参数改用它；只做类型适配和收集逻辑原样调用。
- [ ] 每个 service 在任务入口解析对应角色快照，之后所有请求复用该快照/客户端；绝不在每次请求重新解析。
  - answerGenerator → `rubric_assistant`；grading rubric → `rubric_assistant`；grading 批阅 → `grader`；smartNameMatch/scorePostProcess AI → `rubric_assistant`。
- [ ] 删除 service 内 `new OpenAI(`；模型名/思考强度/超时不再从旧 settings 取；温度等非路由参数改由 `SettingsService.getGenerationPreferences()` 提供。`settingsService` 的模型连接/测试方法移除，模型字段不再参与运行；`settings:test` 取消，`settings:get/save` 缩为 `GenerationPreferences`。
- [ ] 保留现有 service 测试；需要时更新 mock/类型构造，不改变断言语义。至少运行 `tests/unit/grading-service.test.ts`、`answer-generator-prompts.test.ts`、`score-post-process-service.test.ts` 等原有相关测试。
- [ ] 静态检查：除迁移代码/测试外，`src/main` 无 `new OpenAI(`、无 `settings.baseUrl`/`settings.apiKey`/`settings.model` 运行期读取。

### Task 9：模型中心 IPC、预加载与事件

**Files:** `src/main/ipc/models.ts`, `src/main/ipc/index.ts`, `src/main/services/types.ts`, `src/main/llm/modelCenterService.ts`, `src/main/llm/strataStatusService.ts`, `src/preload/{contracts,index}.ts`, `src/main/index.ts`, `tests/unit/strata-status.test.ts`

- [ ] 实现 Zod schemas + 10 个 invoke 通道（7.2）；将 models 服务加入 ServiceBundle；事件广播加入所有窗口。
- [ ] `fetchRemoteModels`：GET baseUrl + `/models`，解析 OpenAI/Strata/Anthropic 常见 `{data:[...]}`；错误可读；缓存写入 Provider 行。
- [ ] `testProfile`：用 `LlmClient.complete` 发短对话请求（`maxRetries:0`、超时下限 60s、`reasoningEffort` 按 Profile）；返回 `ConnectionTestResult`；记录日志时脱敏。
- [ ] `StrataStatusService`：实现 6.6 轮询与映射；测试用 mock fetch 给真实结构样例，覆盖 loaded/unloaded、tok_s null、令牌错误、离线、启动/停止、合并 `activeSlots`。
- [ ] bootstrap/退出顺序：bootstrap 时先迁移再注册 IPC；`before-quit` 停止轮询并 `/shutdownOcr()`。
- [ ] `tests/unit/strata-status.test.ts` 与类型检查通过。

### Task 10：渲染端模型 store、路由、导航、设置页收口

**Files:** `src/renderer/src/stores/models.ts`, `router/index.ts`, `NavSidebar.vue`, `TopContextBar.vue`, `App.vue`, `SettingsView.vue`, `stores/settings.ts`, part of `TopContextBar` later.

- [ ] `useModelsStore`：state = `snapshot/statuses/loading/error`；`bootstrap()` 先 getState 再 getGatewayStatuses 并订阅事件；所有 mutation 用返回 state 替换 + 发 toast 错误；`dispose` 清理订阅（应用级一次，无需频繁 dispose）。
- [ ] 路由与侧栏加入 `/models`；TopContextBar 标题映射加入“模型中心”；App.vue 启动时 `modelsStore.bootstrap()`（或在 Topbar mount 时，只能一处初始化）。
- [ ] 从 `SettingsView` 移除 Base URL/模型/API Key/思考强度/超时/连接测试按钮，保留生成温度与批阅温度两项（走新的 `GenerationPreferences`）、模板/后处理卡片，并加“模型管理已迁移到模型中心”的链接，避免 404/死按钮。
- [ ] 删除 `useSettingsStore` 的模型测试动作并改用 `GenerationPreferences`；确保无任何视图再调用已删除的 `settings.testLlmConnection` 或传入旧模型字段。
- [ ] `npm run typecheck`，跑相关单测。

### Task 11：模型中心页面与顶栏全局切换/状态灯

**Files:** 第 8 节全部组件、`TopContextBar.vue`

- [ ] 按 8.1/8.2 实现三栏 ModelsView：空状态、供应商 CRUD、拉取模型、profile CRUD/复制、角色绑定、连接测试（包含冷启动提示和超时信息）。
- [ ] 表单校验与后端一致；API Key 编辑时占位“留空保持现有 Key”，若有 `hasApiKey` 显示已配置；安全存储不可用时显示明文降级警告并仅在用户确认勾选时传 `allowPlaintextSecret`。
- [ ] `extraBody` 编辑器：只允许 JSON 对象，实时 parse 错误提示，展示“最后合并、覆盖同名键”的说明。
- [ ] `GlobalModelSwitcher`：主判分顶部胶囊，弹出四个槽位；每个槽位保存即调用 `setRoleBinding`；非主槽位可取消显式绑定（null）显示“跟随主判分”；显示未配置引导；切换后提示“对下一次任务生效”。
- [ ] `StrataStatusPill`：只存在 Strata Provider 时显示；加载状态、已加载模型、tok/s、活跃槽位/生成状态；离线灰点；点击弹详情（provider、排队、更新时间、错误）。
- [ ] `npm run typecheck`；启动应用冒烟，确认无页面报错、无 console error。

### Task 12：真实 Strata 与打包验收

- [ ] 在本机用用户输入的 API Key 新建 Strata Provider（`http://127.0.0.1:8080/v1`），协议选 `strata`，鉴权选 `bearer` 或 `x-api-key`（与现有网关匹配）；点“拉取 `/v1/models`”，应看到已启用模型（如 `qwen3.8-flash-next-iq3_s` 等，不写死）。
- [ ] 新建 Profile 并测试连接；冷加载应能跨过 30s（显示等待提示，最终成功）；状态灯显示已加载模型。用已迁移到新网关的现有任务（如批量批阅或参考答案生成）产生在途请求，观察 tok/s 与活跃槽位；不要为此等待阶段 2。
- [ ] 切换主判分/vision/omr_qid/rubric_assistant 绑定，顶部胶囊立即反映；验证切换后进行中的请求不换模型，下一任务换新模型。
- [ ] 运行 `npm run typecheck`、`npm run test:unit`、`npm run build`。若时间允许，运行 `npm run package`（Windows NSIS）并检查安装包内 `resources/ocr`、`resources/align`、`resources/wenyan-core`、`resources/wenyan-core/src/llm.js` 存在，`win.signAndEditExecutable: false` 生效，无 winCodeSign 符号链接报错。Stage 4 再做最终完整安装包验证。
- [ ] 记录阶段 1 验收结果（命令输出摘要、实际模型 ID、延迟、截图/路径），交用户确认后进入阶段 2。

---

## 12. 阶段 1 验收标准

**功能**

- [ ] 模型中心能新建/编辑/删除 Provider，API Key 不出现在任何渲染端数据；安全存储可用时数据库无明文 Key。
- [ ] 支持 OpenAI 兼容、Strata 两种协议保存；Strata 真实网关实测通过。（不接 Anthropic / Claude。）
- [ ] 一键拉取 `/v1/models` 成功并缓存；同一底层模型可创建多张不同别名/参数的 Profile 卡片。
- [ ] 四个角色槽位可分别绑定，未绑定的非主槽位解析时回退到主判分，界面明确显示“跟随”。
- [ ] 顶栏胶囊常驻；切换对下一次任务生效且不打断在途任务；主判分未配置时引导清晰。
- [ ] 连接本地 Strata 时自动轮询 `/v1/status`，显示已加载模型、活跃槽位/生成状态和 tok/s；离线不弹窗、不崩溃。
- [ ] `packages/wenyan-core` 可经 CJS 桥接调用 `prompts.js`、`grader.js`、`align.js`、`ocr-local.js`；真实 align/OCR 冒烟通过（本机）。
- [ ] 文砚判 `llm.js` 的重试、超时、scheduler、错误分类仍走上游；`extractJson`/`salvageResultItems` 逻辑未改；2.6.0 前缀布局回归 ≥60%。
- [ ] 现有服务不再直接创建 OpenAI 客户端；统一从角色快照取模型；回答生成、批阅、核名、脚本生成的原有单测通过。

**工程**

- [ ] `npm run typecheck` 通过。
- [ ] `npm run test:unit` 通过；新增桥接/模型/协议/状态的测试均在套件内；原生测试在二进制存在时必须真实通过，而不是静默 skip。
- [ ] `npm run build` 通过。
- [ ] 打包配置包含 `vendor/ocr`、`vendor/align`、`packages/wenyan-core` 三个 extraResources，并设 `win.signAndEditExecutable: false`。
- [ ] 不新增预加载/渲染端的明文 Key 通道；旧 `settings` 模型后端表单/通道不再可用。

---

## 13. 需要用户确认的决定

**用户已确认（2026-12-15）：**

- 按推荐方案继续：阶段 1 同步迁移现有 5 个 LLM 调用方；接受文砚判 `llm.js` 两处最小补丁；接受“未显式绑定的非主槽位跟随主判分”、切换只对下一次任务生效、safeStorage 不可用时默认拒绝保存并仅在用户显式确认后允许明文降级、旧模型设置接口退役。
- **不接入 Claude / Anthropic 接口**，模型服务商只做 OpenAI 兼容和本机 Strata。因此下面第 3 项取消。
- 长期目标：完整移植文砚判原有功能（阶段 2～4 继续），NeuroMark 作为更美观的桌面前端与底座。
- 本机无 Git，按阶段记录文件清单与验收命令替代 commit。

以下为原始待确认清单（第 3 项已被用户否决，其余为确认记录）：

1. **阶段 1 是否同步迁移现有 5 个 LLM 调用方**（推荐：是；否则顶栏切换只影响新链路，与“全局快捷切换”和“统一网关”冲突）。迁移只替换模型入口/客户端类型，不改提示词、判分算法和 UI 结构。
2. **文砚判 `llm.js` 的两处最小补丁是否接受**（推荐：接受；其余 21 个模块保持字节一致，同步脚本锚点式重打）。若要求“一个字节都不改”，则改为 require hook facade，但需要由 TS 重写重试/scheduler/内容择优逻辑，行为回归风险更大。
3. **【已取消】Anthropic 协议阶段 1 范围**：用户明确不会连接 Claude API，阶段 1 不实现 Anthropic；模型协议只保留 `openai-compatible` 与 `strata`。
4. **“未显式绑定的非主槽位跟随主判分”** 的回退语义是否接受（替代强制四槽全绑定）。
5. **切换只对下一次任务生效、在途任务固定快照**是否接受（推荐：接受，保证批阅一致性）。
6. **API Key 安全存储不可用时**是否接受“默认拒绝保存，只有用户显式确认才允许明文降级并标记”的策略（推荐：接受）。
7. **旧模型设置接口退役**：阶段 1 完成迁移后是否允许移除 `settings:test`，并把 `settings:get/save` 收缩为只读写生成温度/批阅温度等非路由偏好（模板/后处理脚本保留）（推荐：接受，避免双轨）。

> 未确认前，不进入阶段 1 编码；本文档所说的 10 个新 IPC 通道、三张模型表和文件清单均可按上述决定微调后再冻结。

---

## 附录 A：后续阶段持久化落点（不冻结 DDL，但先锁定“不落 localStorage”）

| 业务对象 | 阶段 1 后状态 | 阶段 2/3 目标 |
| --- | --- | --- |
| 考试/项目 | `projects`（已有） | 阶段 2 如有引擎字段，优先扩展项目 `settings_json`，不足再新增表 |
| 后台任务 | `tasks`（已有） | 阶段 2 新增槽位级进度/取消时扩展现有任务 JSON 字段 |
| 答卷元信息 | `paper_records`（已有） | 维持；页面路径/版本继续留在 JSON |
| 教师框选区域（身份区/题目区） | **无** | 阶段 2 新建考试区域定义 + 每卷区域结果/裁图表，至少包含 projectId/paperId/pageIndex/qid/rect/normalizedRect/order/source |
| OCR/识别结果 | 现在只可能藏在结果 JSON | 阶段 2 落 SQLite（可与结果 JSON 并存，但必须有独立可查字段/表以支持半阅态、重阅） |
| 评分明细/得分点 | `result_records.model_result_json/final_result_json`（JSON） | 阶段 2 继续用 JSON 保存完整明细，阶段 4 如需分析再补索引列/物化表 |
| 人工复核与改分 | `result_records.final_result_json` | 阶段 2 保留现有最终结果机制 |
| 旁批/增补裁图条带、第二档 `edits` | 无 | 阶段 3 新增 edits 表或结果扩展列；裁图文件落磁盘，SQLite 存索引/元信息 |
| OMR 采样框、机读结果、半阅/仅补判状态 | 无 | 阶段 3 新增 OMR 记录表（结果与采样 JSON，版本化） |
| 名册库（多本） | 目前只有项目内联 `studentRoster` | 阶段 3 新增 `roster_books` 表（名称、原始文本、列映射、entries JSON、时间），项目设置只引用/选择当前名册 |
| 预览显示选项 | **当前 localStorage**（`ProjectDetailView.vue`） | 阶段 2 移入项目 SQLite 设置或用户偏好表；**不得**再作为新功能的状态载体 |
| 模型 Provider/Profile/Role | 阶段 1 三张新表 | 长期保留；Provider 目录缓存可随刷新更新 |

> 该表示意后续阶段的持久化方向，不是阶段 1 DDL 的一部分；具体表结构在阶段 2/3 开工前按同样“先出 schema + IPC 清单再确认”的流程冻结。
