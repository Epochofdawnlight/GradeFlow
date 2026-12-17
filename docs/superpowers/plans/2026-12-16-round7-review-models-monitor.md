# 第七轮：需复核工作台 + 即用即选模型 + 实时监控 + 背景/流程（2026-12-16 晚）

用户第七轮需求（6 条）：
1. **选择题批阅需复核总览**：目前只有点进每个学生的卷面才能看到谁有需要复核的题；新增 UI 直接列出“哪些学生、哪道题需要复核”。
2. **主观题复核聚焦**：选择题已复核过，做一个二级菜单把所有客观题收进去，需要时再展开，重点放在主观题复核；同样用 UI 提示哪些需要复核。
3. **模型即用即选 + 用量上下文 + 实时监控**：
   - 在需要调用模型的功能旁做下拉菜单，即用即选；模型中心只维护提供商、API、具体参数；
   - 用量与费用每条日志加上“改的是哪个学生的哪道题”；
   - 模型中心顶部白色 UI 区域加实时监控：当前模型调用信息、prefill/decode 速度等。
4. **长期记忆 chatbot 占比更大**。
5. **外观设置自定义背景图片**。
6. **流程说明更新并提升为顶级导航**（与项目、模型中心、全局设置并列）。

## 方案摘要

### 1) 选择题批阅：需复核清单
- 共用工具：`src/renderer/src/utils/review.ts`（`buildOmrReviewItems` / `buildSubjectiveReviewItems` / `reviewCountByPaper`）+ `src/renderer/src/components/wenyan/ReviewQueue.vue`。
- 口径：机读 `needsAttention===true` 且未 `edited`；真实 40 份项目 = **6 人 / 6 题**（陈逸涵 q2、刘锦潼 q8、刘子杨 q4、倪朗 q9、雒予涵 q35、左鹏飞 q5）。后端 `reviewOmrAnswer` 改判后已置 `needsAttention=false`，清单自动消项。
- `OmrWorkspace.vue` 顶部渲染 `ReviewQueue`（默认展开，标题“选择题需复核”）：显示人数/题数 + 每项 学生 / 题号 / 原因；点击 → 切到该答卷、选中块与题号、打开改判面板并滚动到题卡；答卷下拉/左栏显示“需复核 N 题”；可见“需留意”统一改“需复核”。
- 顶栏加 `ModelPicker role="omr_qid"`（手写答案表/机读定位用）。

### 2) 结果复核：主观题为主 + 客观题二级菜单 + 需复核清单
- `ResultReviewPanel.vue`：二级菜单 `主观题复核`（默认，当存在主观题）/ `客观题（已复核）`；默认只渲染主观题 rows（真实 40 份：6 行 37（1）..39），客观题 36 行收进二级菜单按需展开；纯机读卷自动落到客观题。
- 需复核清单：`buildSubjectiveReviewItems`（`needsAttention || gradeMissing || uncertain`；已人工 `edited`/`teacherNote` 视为已复核）；真实 40 份 = **35 人 / 53 题**（大量 38（1）空白/低把握）；默认折叠的 `ReviewQueue` 放在工具栏下（摘要含人数/题数 + 前几项预览），点击 → 切卷 + 跳到对应题卡；答卷下拉显示 `· 需复核 N 题`；题卡/侧栏显示“需复核”标签与原因；老师编辑/保存后清单即时消项；原卡仍最大/sticky，不因 53 项清单把首屏挤走。
- 客观题区如仍有 OMR 待复核，仅提示“回选择题批阅处理”，不计入主观题清单。

### 3) 模型：即用即选 + 用量上下文 + 实时监控
- **即用即选**：复用现有 role binding 作为底层（`grader/vision/omr_qid/rubric_assistant`），新增 `ModelPicker.vue`（原生 select，选中即 `modelsStore.setRoleBinding`，非主判分可“跟随主判分”）；放在：
  - 工作台头部「开始批阅」旁：判分模型（grader）；
  - 名册识别：识别模型（vision+omr_qid）；
  - 主观题框选：识别模型（vision+omr_qid）；
  - 选择题批阅：机读/定位模型（omr_qid）；
  - 评分细则：细则与助手模型（rubric_assistant）；
  - 抽样试阅：试阅判分模型（grader）；
  - 长期记忆助手：记忆助手模型（rubric_assistant）。
  顶栏 `GlobalModelSwitcher` 保留作为全局快捷；模型中心移除角色绑定面板/已绑定标签/角色操作，只保留供应商、API、模型预设与参数；tab 改名 `模型与预设`。
- **用量上下文**：`llm_usage_records` 新增 `paper_id/paper_label/question_id/question_label`（`ensureColumn` 迁移）；`LlmUsageRecord`/`LlmUsageContext`/`LlmChatRequest`/`LlmUsageSink` 透传；`llmClient`、`llmTransport`、core `llm.js` `opts.meta` → bridge `context.meta`；`pipeline.js` 的 区域识别 / 单图抄录 / 判分 / 复评 / 扣分 带 paper+题号（以及 reference/rubric/memory 可行处）；`UsagePanel` 每条记录显示 `陈逸涵(65分)1面 · 第 37（1） 题`（无则“全局 / 未关联答卷”）。
- **实时监控**：
  - 后端 `modelCallTracker` + `ModelMonitorService`：追踪应用内进行中/最近完成调用（含学生/题号/任务/模型/耗时/输入输出/缓存）；轮询本机 Strata `/metrics` 获取真实 `prompt_tokens/reused/prompt_ms/decode_ms/decode_tok_s/first_engine_token_s`、`live`（state/phase/promptRead/promptTotal/generated/tok_s/tok_s_mean/prefill_tok_s_mean/reused/queued/slots）、`conversation_cache`（请求/Token 复用率）、`totals`、`hardware`；按开始时间+token 匹配应用调用与引擎请求，未匹配的作为“外部/未归属”；`/metrics` 不可用时降级只显示应用调用。
  - 前端 `ModelMonitorPanel.vue` 挂在模型中心 hero 下方（用户截图白色区域）：实时状态、**prefill 速度**、**decode 速度**、prompt 进度、generated/max、缓存复用率、GPU/内存；当前调用（学生/题号/任务/模型/已用时）；最近完成（含 prefill/decode 实测、缓存复用、输入输出）；每 ~1.2s 轮询 `models.getModelMonitor()`。
- 背景：`ModelMonitor*` 契约与 `models.getModelMonitor()` 由 root 预置；`ModelPicker.vue`、`ReviewQueue.vue`、`utils/review.ts` 由 root 预置供各 UI 复用。

### 4) 长期记忆 chatbot 更大占比
- `PromptMemoryPanel.vue` 桌面三栏从 `200 / 1fr / 300` 调为 `~180–190 / 1fr / 更大（≥40%，chat > editor）`；消息区更高（min-height ~420 / max-height 60vh）、气泡/输入框更舒适；≤1360 两栏（chat 整行），≤900 单栏；保持全部 `.memory-*` 钩子与行为。

### 5) 外观自定义背景图片
- `AppAppearanceSettings` 增 `backgroundImage`（压缩 data URL）+ `backgroundDim`（0–0.9）；主进程 `appSettingsService` 校验/默认；`utils/appearance` 应用 `--app-bg-image`/`--app-bg-dim`/`data-bg-image`；`AppShell`/`global.css` 固定背景层 + 柔光遮罩保证可读；`AppearanceSettingsPanel` 新增上传（canvas 压缩最长边 ~1920 / JPEG 0.82）、预览、遮罩滑杆、移除、恢复默认；持久化/重载生效；钩子 `.appearance-bg-input/.appearance-bg-pick/.appearance-bg-preview/.appearance-bg-clear/.appearance-bg-dim`。

### 6) 流程说明顶级导航 + 更新
- 侧栏第 4 项 `流程说明`（项目 / 模型中心 / 全局设置 / 流程说明），路由 `/workflow`（`workflow-guide`）；`GlobalSettingsView` 移除流程说明 tab（4 tabs：接口/外观/统计口径/提示词），`?tab=workflow` 重定向 `/workflow`。
- `WorkflowGuidePanel` 更新：8 步、需复核清单、客观题二级菜单、即用即选模型、模型中心职责、用量学生/题号、实时监控 prefill/decode/缓存、长期记忆 chat、背景图片；保留原 E2E 关键词（`推荐阅卷流程`、`5,5,5,1`、`预览 / 调格`、`评分细则讨论`、`模型与费用`、`批量`、`长期记忆`、`提示词`）。

## 验证计划
- 真实项目 fixture（`native-cache/real-fixture`，40 份真实卷）：
  - OMR 需复核 6 人/6 题；点选跳转、打开改判、改判后清单消项；
  - 结果复核默认主观题 6 行/客观题二级菜单 36 行；主观需复核 35 人/53 题；点选跳转；编辑/保存后消项；原卡 1467/1052@2x 无溢出；
  - 模型即用即选：切换 grader/rubric/识别模型即时生效并持久化；模型中心无角色绑定；监控面板显示 prefill/decode/缓存与最近调用；
  - 真实 2 卡项目跑试阅/批阅：用量记录含学生/题号；监控显示 active/recent、prefill/decode；记忆助手聊天区更大；
  - 设置：4 tabs；`/workflow` 顶级页；背景图片上传→保存→重载→清除；旧 `?tab=workflow` 重定向。
- 回归：e2e-settings、e2e-consolidation、e2e-round4、e2e-round6-memory（tabs 更新）、e2e-round6-trial-real、e2e-round6-analytics-real、打包 unpacked/installed smoke；单测全量（含新增 usage/monitor 测试）；tsc/vue-tsc 0。
- 交付 0.3.5 安装包 + 文档 + 截图。

## 分工（Agent Teams）
- root：契约/preload/appearance 默认值、共用组件与 review 工具、E2E/验收/打包/文档。
- `model-core`：用量上下文与迁移、监控后端与 `/metrics` 映射、IPC、单元测试。
- `model-ui7`：模型中心（去角色绑定 + 监控面板）、用量上下文展示、工作台 model pickers。
- `omr-review`：OmrWorkspace 需复核总览 + 跳转改判 + OMR picker。
- `review-subjective`：ResultReviewPanel 主观题聚焦/客观题二级菜单/需复核清单/消项。
- `settings-ui7`：流程说明顶级导航与内容、外观背景图、记忆 chat 占比、界面概览文案。

前序：第六轮见 `.superpowers/sdd/2026-12-16-round6-real-review-memory/progress.md`。
