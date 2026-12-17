# 第八轮：阅卷助手通用化 + 材料映射 + 可调侧栏 + 监控二级页 + 电费计费 + 文案通用化（2026-12-16 晚）

用户第七轮后的 7 条需求：
1. 所有 chatbot 统一改名「阅卷助手」；做成**通用 agent**：可修改项目内所有设置（不只是评分细则/长期记忆），可接受图片、文档等文件。
2. 「材料映射」疑似坏：输入内容保存后消失；修复，并给出输入 JSON 格式、示例预填在框里。
3. 所有侧栏改为用户可调整宽度。
4. 模型实时监控改为二级菜单，与「模型与预设」「用量与费用」并列。
5. 模型计费给选项：本地模型可填电价，按平均功耗计算电费。
6. 日志记录不要死板「第……题」；如细则讨论不应显示成「第细则讨论题」。
7. 文案通用化（去掉本机 Strata、个人姓名、历史学科专例等）；检查并精简功能旁过多解释性文字，让布局起解释作用。

## 方案摘要

### 1) 阅卷助手（通用 agent + 附件）
- 所有 chat：`评分细则` 页主 chat、试阅讨论抽屉、长期记忆 chat 统一显示「阅卷助手」；Workbench 头部加「阅卷助手」快捷入口（跳到评分细则页并聚焦输入）。
- 后端 `sendRubricChat` 升级为项目级通用 agent：
  * 输入：`{message, samplePaperIds?, attachments?: WenyanAssistantAttachment[]}`；附件支持图片（前端压缩 data URL，走视觉模型）、文本类（txt/md/json/csv/jsonl/yaml/yml/html/xml/log）、PDF（`pdf-to-img` 转页面图片，最多 4 页）、Word `.docx`（解压 `word/document.xml` 提文本）；限额与错误友好。
  * system prompt 注入完整项目上下文：考试配置、题目（id/label/type/points/standard/rubric）、材料映射、项目设置（名称/并发/图像细节/扫描/区域绘制）、机读（enabled/questionCount/optionCount/answerKey/scores/modes/multiMaxSelect/wrongPoint）；试阅摘要仍注入；长期记忆前缀仍最前。
  * 输出 JSON：`{reply, suggestions:[{qid,label?,type?,points?,standard?,rubric?,reason?}], edits:{examConfig?,materials?,projectSettings?,omrConfig?,addQuestions?,deleteQuestionIds?}}`；宽松解析 + 白名单校验，返回 `edits`（不持久化，由 Workbench 应用并保存）。
  * 长期记忆 chat（`PromptMemoryChatInput.attachments`）同样接受图片/文档。
- 前端 Workbench 应用 `suggestions + edits`：题目增删改、考试配置、材料映射、项目设置（名称/并发/图像细节/扫描选项/drawRegions）、机读基本项（答案键/题数/选项数/分值/判分方式/多选上限/错选扣分），保存并刷新；显示已应用摘要；失败保留草稿并提示。**不改区域/名册/长期记忆文档**（区域仍由画框维护；长期记忆在提示词页由阅卷助手管理）。
- 语义化日志上下文：细则讨论 `questionLabel='评分细则讨论'`、长期记忆 `'长期记忆'`、参考答案 `'参考答案生成'`；`modelDisplay.formatQuestionLabel` 只对 qid 形态包「第…题」，语义标签原样显示。

### 2) 材料映射
- 复现：合法 JSON 实际可保存（API/UI 探针验证）；非法/非 JSON 输入只报错、不写入 config，保存后 watch 重置为 `{}` → 用户输入“消失”。
- 修复：`材料映射` 文本框（`.materials-input`）在为空时**预填示例 JSON**（如 `{"16":"（示例）阅读材料原文：……","17":"（示例）另一段材料……"}`），明确格式 `{"题号":"材料内容"}`；提供「填入示例」；非法输入保留文本 + 行内错误 + 阻止保存（Workbench 禁用/拦截 `保存配置`，不静默丢输入）；合法输入即时写入 config 并持久化；未编辑示例直接保存不落库（保持 `{}`）；清空 `{}`/删除内容可保存为空；新增/编辑后 reload 仍显示持久化内容。

### 3) 所有侧栏可调宽
- 共用 `utils/resizable.ts`（localStorage 读写/夹取）+ `components/common/ResizeHandle.vue`（拖拽、←/→ 键盘 16px、双击复位、`aria`、`data-resize`、`data-panel-side`、拖拽时 `body.is-resizing-panel`）。
- 覆盖：左侧导航（`nav`，默认 320 / 240–440 / `neuromark.nav.width`；收起 74 不变）；OMR 分区列表（`omr-side`，260 / 210–380）；结果复核评分侧栏（`review-side`，360 / 280–480，1052 下按 48% 夹取，≤900 隐藏）；评分细则副栏（`rubric-side`）；试阅 chat 抽屉（`trial-chat`）；名册身份侧栏（`identity-side`）；主观题框选答卷轨道（`paper-panel`）与主观题区侧栏（`region-panel`）；记忆文档列（`memory-docs`）与聊天列（`memory-chat`）；模型中心供应商列（`models-provider`，250/200–360）。默认宽度保持现样式以兼容旧测试；刷新持久化。

### 4) 模型中心三级页签
- `模型与预设 / 用量与费用 / 实时监控`；`?tab=monitor`；监控面板移到页签内（`display-directive="if"`，仅激活时轮询）；`?tab=usage` 保持。

### 5) 本地模型电费计费
- `LlmPricingSettings` 增 `mode: 'token' | 'electricity'`、`electricityPerKwh`（元/度）、`averagePowerW`（W）；ProviderEditorModal 增加计费方式（按 Token / 按电费，本地模型）；本地网关可一键切电费；供应商卡/用量页显示 `0.60 元/度 × 160W`。
- `llm_usage_records` 增 `duration_ms`、`estimated_energy_kwh`；`LlmClient.complete` 与 Wenyan bridge 每次尝试记录耗时；usage service 计算：`energyKwh = durationMs/3600000 × averagePowerW/1000`；`estimatedCost = energyKwh × electricityPerKwh`；`durationMs`/`estimatedEnergyKwh`/`estimatedCost` 写入记录；summary/breakdown/成本沿用 `estimatedCost`；UsagePanel 显示耗时/耗电/电价。

### 6) 日志语义
- 同 1)；`formatQuestionLabel` 仅 qid 形态（纯数字/37（1）/16(1)/列表）包「第…题」；`评分细则讨论`、`长期记忆`、`参考答案生成` 等原样显示；`formatCallContext` 组合时不出现「第细则讨论题」。

### 7) 文案通用化 + 精简
- 去掉「本机 Strata/Strata 本地网关」→「本机网关/本地模型网关/OpenAI 兼容网关」；去掉示例里的真实姓名（如「陈逸涵」→「某学生」）、历史学科专例（「历史小论文」→「主观题」）；「细则助手/长期记忆助手/记忆助手」→「阅卷助手」；「模型与角色」→「模型与预设」。
- 精简各功能旁长说明：评分细则/记忆/模型/OMR/复核/外观/设置/流程说明；保留必要操作提示与 E2E 关键词；布局本身承担解释（标题、标签、图标、分段、示例）。

## 分工（Agent Teams）
- root：contracts、`ResizeHandle`/`resizable`、global 拖拽样式、E2E/验收/文案终检/打包/文档。
- `assistant-core`（task-26）：通用阅卷助手后端、附件解析、edits/校验、记忆 chat 附件、语义标签、测试。
- `assistant-ui`（task-27）：阅卷助手 UI/附件/通用应用、材料映射修复、Workbench/Trial/Memory 侧栏、format 修正、文案。
- `sidebar-core`（task-28）：OMR 左栏 + 结果复核侧栏调宽、文案。
- `model-billing`（task-29）：监控页签、电费计费、duration/energy、用量 UI、供应商列调宽、测试。
- `settings-copy`（task-30）：导航栏调宽、流程说明 round8、设置/外观/顶栏文案通用化。

## 交付结果（2026-12-16 20:20）

已交付 0.3.6（SHA256 `F8FB07751DB920C98EF3686EDDD9D0E18B6FA37B3DFB83F2DF0DC7E66C3C4046`）。真实卡/真实项目 E2E、全量单测 26 文件/331 项、打包 unpacked/installed smoke 均通过；完整证据、数据口径与已知限制见 `.superpowers/sdd/2026-12-16-round8-assistant-sidebars-billing/progress.md`。

## 验收计划
- 真实卡/真实项目 E2E：`e2e-round8-chat-materials`（阅卷助手名称/附件图片+文本/通用 edits 改材料+备注+新增题/语义用量日志；材料映射示例预填/非法保留与阻止保存/合法持久化/重载；记忆 chat 附件与改名）；`e2e-round8-sidebars`（导航、OMR、复核、身份、答卷轨道、主观题区、评分细则、试阅抽屉、记忆、模型供应商列调宽与持久化/复位）；`e2e-round7-model-real`（监控页签 + 电费模式真实调用：duration/energy/cost、UsagePanel 电费文案）；回归 round6/7、settings、consolidation、round4、packaged smokes；单测全量；tsc/vue-tsc 0；0.3.6 安装包 + 文档。
