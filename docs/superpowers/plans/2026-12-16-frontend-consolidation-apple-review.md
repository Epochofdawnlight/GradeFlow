# 前端收口评审：旧功能去留、信息架构与模型胶囊美化（2026-12-16）

状态：**评审已确认并完成实施（2026-12-16）**。用户确认：全部收口、删掉旧 NeuroMark 工作流链路、只保留文砚判链路；模型计费合并为“用量与费用”（补 Wenyan 采集、价格按供应商可选）；参考答案生成收编为“评分细则 → 从题目图片生成参考答案”；本地网关并入模型弹层；词流移出顶栏。实施记录、验证证据与已知限制见 `.superpowers/sdd/2026-12-16-frontend-consolidation/progress.md`。下文评审结论保留为设计依据。

> 后续轮次（设计以此为准）：
> - 第二轮（名册先行、区域套用全部、题号批量、异形机读、chat 评分细则）：`.superpowers/sdd/2026-12-16-workflow-improvements/progress.md`。
> - 第三轮（chatbot 主栏 + 细则副栏、手动网格/批量分值、去知识点、全局设置）：`docs/superpowers/plans/2026-12-16-global-settings-rubric-workspace.md` 与 `.superpowers/sdd/2026-12-16-global-settings-and-rubric-workspace/progress.md`。
> - 第四轮（chatbot agent 自动应用、手动网格放大/去默认值、供应商去格式、侧栏折叠、去说明书化）：`docs/superpowers/plans/2026-12-16-round4-agent-sidebar-refinement.md` 与 `.superpowers/sdd/2026-12-16-round4-agent-sidebar/progress.md`；最新安装包为 0.3.2。

依据：`apple-design` skill 的 Review 流程（HIG 原则迁移到 Electron/Windows 桌面）＋ 当前渲染层源码与截图。Apple 的 macOS 尺寸/控件约定只作为桌面端参考尺度；本应用是 Windows 为主的 Electron 应用，不外搬 macOS 外观。

---

## 一、结论摘要

1. **“模型计费”和“全局设置”里的模型/生成设置，应该收进模型中心，但不能原样搬。**
   - 模型中心已经承载了真正生效的模型参数：Provider、Profile、角色绑定、`reasoningEffort`、`extraBody`。
   - 全局设置里只剩两个温度字段和一段“已迁移到模型中心”的旧提示；这两个温度**只被旧链路使用**，Wenyan 工作台不使用（`channels.ts` 里固定 `temperature: 0`）。
   - 建议：模型中心改成“模型与角色 / 用量 / 生成参数（可选）”三个区块；旧温度要么随旧链路一起删，要么升级成角色级生成参数并真正接入 Wenyan。迁移提示直接删除。
2. **“智能阅卷”和“项目页面”高度重合，建议合并为一个“项目工作台”。**
   - 导入、扫描、批阅、结果复核、名册/核名、导出都有两套入口；项目详情还有 8 个 tab，其中 5 个以上和工作台重复。
   - 建议：`项目`列表作为入口，点进项目就是工作台；工作台现有 5 个 tab 加上“统计与导出 / 项目设置”；旧 `ProjectDetail` 的重复 tab 与旧阅卷动作下线（或整体降级为“旧版阅卷”）。
3. **“参考答案生成”在 Wenyan 工作流里已经没有独立意义。**
   - Wenyan 的参考答案来源是“评分细则”里的 `referenceText`（或每题 `standard` 自动拼装），AI 生成细则也直接读这个字段。
   - 独立的参考答案生成只产出草稿，不会写进项目，也不进 Wenyan 配置；项目里的 `referenceAnswerMarkdown` 只服务旧阅卷与 Rubric 调试。
   - 建议：要么删除；要么把它收编成“评分细则 → 从题目图片生成参考答案”的一个可选按钮，结果写回 `referenceText`。
4. **图中的“主判分 / 未配置模型”胶囊可以用 apple-design 美化，且建议顺便和“本地网关”胶囊合并。**
   - 现有实现最明确的问题是 9px 小字（低于桌面端最小字号参考）、触发文案与弹层选项不一致、顶栏两个胶囊重复表达同一模型状态。
   - 建议改成单行、13px 左右、状态 + 角色 + 模型名 + 一个干净箭头的 pop-up button；未配置时给出明确下一步；把本地网关详情收进同一个弹层。
5. **另外还有一批可以收口的东西**：后台任务页只展示旧任务、分数后处理、旧智能核名、Rubric 调试、词流视图、重复的预览显示选项与导出入口。它们属于旧 NeuroMark 链路，不是 Wenyan 核心；建议按“保留 / 移入调试 / 下线”三档处理（见第四节）。

---

## 二、当前前端盘点

| 入口 | 页面 | 现在做什么 | 与 Wenyan 工作流的关系 | 初步建议 |
| --- | --- | --- | --- | --- |
| `/workbench` | 智能阅卷 | 项目选择、新建、导入、扫描、框选、评分细则、机读卡、名册、结果复核、Excel 导出 | 核心工作台 | 保留，升级为“项目工作台” |
| `/projects`、`/projects/:id` | 项目页面 | 项目列表；详情含 概览/原始答卷库/扫描答卷库/批阅结果/智能核名/分数后处理/统计与导出/项目设置/Rubric 调试，以及旧版导入/扫描/批阅按钮 | 与工作台大量重复；统计与导出、项目设置是独有的 | 列表保留为入口；详情页的独有内容并入工作台，其余下线 |
| `/models` | 模型中心 | Provider、Profile 卡片、角色绑定、连接测试、Strata 状态 | 核心 | 保留，并承接用量与生成参数 |
| `/tasks` | 后台任务 | 旧链路任务：scan / grading / answer-generation / result-pdf-export；不含 Wenyan 批阅任务 | 旧链路为主 | 要么合并 Wenyan 任务成为任务中心，要么删除 |
| `/answer-generator` | 参考答案生成 | 独立草稿、模板、生成历史；与项目无自动关联 | 与 Wenyan 脱节 | 下线或收编进评分细则 |
| `/llm-usage` | 模型计费 | Token 统计、价格表单、按类型统计、请求明细 | 目前只记录旧链路服务的用量 | 合并进模型中心“用量”；先补 Wenyan 用量或去掉计费 |
| `/settings` | 全局设置 | 迁移提示、两个温度、参考答案模板、后处理脚本预设 | 旧链路参数与模板 | 拆分后删除本页 |
| `/debug` | 调试面板 | 终端输出与运行日志；默认隐藏 | 开发/排查 | 保留，默认隐藏 |
| 独立路由 | 预览、成绩 PDF 打印 | 打印/预览视图 | 独立页面 | 保留 |

补充事实：

- 工作台 5 个 tab：`框选与批阅 / 评分细则 / 机读卡 / 名册 / 结果复核`（`WenyanWorkbenchView.vue:1733-2370`）。
- 项目详情 tab：`概览 / 原始答卷库 / 扫描答卷库 / 批阅结果 / 智能核名 / 分数后处理 / 统计与导出 / 项目设置`，外加条件显示的 `Rubric 调试`（`ProjectDetailView.vue:3481-6221`）。
- 两个大文件：`ProjectDetailView.vue` 约 6041 行、`WenyanWorkbenchView.vue` 约 3021 行；重复逻辑很多，合并后可以减少一套组件和状态。
- 项目详情顶部旧动作：导入图片/PDF、导入文件夹、开始扫描识别、强制重新扫描、开始/停止批阅（`ProjectDetailView.vue:3425-3465`）；工作台顶部也有新建考试、导入答卷、扫描/对齐、开始批阅（`WenyanWorkbenchView.vue:1613-1680`）。

---

## 三、逐项回答

### 1. 模型计费、全局设置里的模型与生成设置，是否合并到模型中心？

**结论：模型计费 → 模型中心“用量”；全局设置里的模型/生成设置 → 不要原样搬，先决定旧温度是删还是升级。**

现状拆解：

- **模型中心**已经很好：Provider → Profile 卡片 → 4 个角色槽位 → 顶栏快捷切换，Profile 里有 `reasoningEffort` 和 `extraBody`。这是 Wenyan 真正使用的模型参数。
- **全局设置**里“模型与生成设置”只剩：
  - 一条“模型管理已迁移到模型中心”的提示（历史迁移遗留，建议删除）；
  - “参考答案生成温度”“批阅温度”两个数字。
- 这两个温度的实际去向：
  - `answerGenerationTemperature` → `answerGeneratorService`（旧参考答案生成）；
  - `gradingTemperature` → `gradingService`、`scorePostProcessService`、`smartNameMatchService`（均为旧链路）；
  - Wenyan 桥接 `buildWenyanChannel` 默认 `temperature: overrides.temperature ?? 0`（`src/main/wenyan/channels.ts:39`），工作台调用没有传温度，因此**这两个温度不影响 Wenyan 判分/细则**。
- **模型计费/用量**的覆盖面也不完整：目前写入 `llm_usage_records` 的是旧链路服务（`answerGeneratorService`、`gradingService`、`scorePostProcessService`、`smartNameMatchService`）；Wenyan 桥接调用没有调用 `recordUsage`。所以这个页面现在**不能代表 Wenyan 工作台的真实用量**；对本地 Strata 来说，默认人民币 2/12 的“价格设置”还会产生没有意义的费用估算。

建议形态：

- **模型中心增加两个二级区块**（可用 tabs 或页内分段）：
  1. **模型与角色**（现状：供应商、预设、角色绑定、连接测试）；
  2. **用量**（原模型计费页：Token、请求明细、按来源统计；价格估算改为可选，或按供应商配置）。
     - 若保留计费：必须让 Wenyan 桥接调用也记录用量（最好在 `LlmClient`/transport 统一记录，而不是各 service 分别记）；并在本地 Strata 下默认隐藏/置零费用，只显示 Token、请求数、耗时。
     - 若不需要计费：只保留“用量/诊断”数据，删除价格表单与费用卡片，改名为“用量”，避免误导。
  3. **生成参数（可选）**：如果确实要让用户调 Wenyan 的温度，建议把温度绑定到角色（主判分/细则助手），在模型中心角色槽位旁提供“高级参数”；否则随旧链路一起移除，不要留在全局设置里。
- **模型中心的角色绑定价位**：建议仍在模型中心统一维护；顶栏只做快速切换。
- **全局设置页**：温度移走/删除、参考答案模板随参考答案生成下线、后处理脚本移到项目/结果复核后，本页可以取消；如果保留，仅作为“偏好设置”，不要同时承担模型配置。

对应 HIG：`settings.md › Best practices`（减少设置项；通用且不常改的放设置，任务相关的放任务上下文）；`settings.md › Task-specific options` 明确建议把影响当前任务的选项放回任务页面。

### 2. “智能阅卷”和“项目页面”功能是否重合？

**结论：重合度很高，已经不是“两个互补页面”，而是同一套流程的两套皮。建议合并为一个项目工作台。**

重复矩阵：

| 能力 | 智能阅卷（Workbench） | 项目页面（ProjectDetail） | 判断 |
| --- | --- | --- | --- |
| 新建考试/项目 | 新建考试 | 新建项目 | 重复（入口保留一个即可） |
| 导入图片/PDF | 导入答卷 | 导入图片/PDF、导入文件夹 | 重复 |
| 扫描/对齐 | 扫描 / 对齐 | 开始扫描识别、强制重新扫描 | 重复（同一扫描服务） |
| 批阅 | 开始批阅（Wenyan 引擎） | 开始批阅（旧 gradingService） | **危险重复**：两条判分链，结果口径不同 |
| 结果复核/改分 | 结果复核（Wenyan ResultReviewPanel） | 批阅结果（旧结果视图） | 重复 |
| 名册/核名 | 名册（RosterPanel） | 智能核名（旧 AI 核名）+ 项目设置里的班级花名册 | 功能相邻，入口分裂 |
| 参考答案/细则 | 评分细则（referenceText + 每题 standard/rubric） | 项目设置里的参考答案 + Rubric 调试 | 重复且数据不互通 |
| 导出 | 结果复核里的导出 Excel | 统计与导出：JSON / Excel / PDF；批阅结果里打印 PDF | 重复（至少两种导出入口） |
| 统计/学情 | 无 | 统计与导出（ECharts 学情） | 独有，应保留并搬进工作台 |
| 项目设置/预览 | 无 | 项目设置、预览显示选项 | 独有，应保留并搬进工作台 |
| 分数后处理 | 无 | 分数后处理 | 旧链路独有，需决定去留 |

结论与建议：

- **合并为“项目工作台”**：`项目`列表是首页/入口；点项目进入 `/workbench/:id`，工作台 tabs 扩展为：
  `框选与批阅 / 评分细则 / 机读卡 / 名册 / 结果复核 / 统计与导出 / 项目设置`。
- 项目列表只保留卡片与“新建项目”；项目卡片直接进入工作台。工作台顶部保留项目切换（快捷切项目）和“新建考试”都可以，但不要两处都做完整的新建流程。
- `ProjectDetail` 的独有内容迁入：
  - `统计与导出`（含 ECharts 学情、阈值、AI 知识点、JSON/Excel/PDF 导出）→ 独立抽成组件，放进工作台 tab；
  - `项目设置`（项目名、批阅并发、图像细节、扫描裕度/后处理、预览显示选项）→ 工作台 tab；预览显示选项如果只服务旧结果视图，则与旧视图一起下线，或移植到 `ResultReviewPanel` 的“显示”菜单；
  - 导出统一成一个入口：工作台 header 的“导出”菜单（Excel / JSON / PDF），结果复核页里的导出 Excel 可以保留为快捷按钮但调用同一实现。
- 旧 `ProjectDetail` 的旧阅卷动作、旧结果、旧智能核名、旧参考答案、Rubric 调试、分数后处理不搬进新工作台：
  - 若用户确定不再使用旧链路：直接删除；先保留数据库表/文件避免丢历史数据。
  - 若还需要过渡：整体收进一个“旧版阅卷（兼容）”入口，默认折叠/隐藏，不要和新工作台并排出现。

对应 HIG：`sidebars.md › Best practices`（侧栏层级不超过两级、标签简洁、可隐藏）；`layout.md › Visual hierarchy`（分组、渐进披露）；`toolbars.md › Best practices`（工具栏按功能分组、避免拥挤）；`settings.md › Task-specific options`（项目相关选项放项目内）。

### 3. “参考答案生成”在文砚判的工作流里还有意义吗？

**结论：作为一个独立页面，没有意义了；它的能力可以并进“评分细则”，页面本身建议下线。**

现状链路：

- 独立参考答案生成：`/answer-generator` 新建草稿 → 传图 → 生成 Markdown → 保存草稿。草稿是独立表；任务里甚至用 `projectId: draftId` 占位（`answerGeneratorService.ts:660`）。
- 生成出的 Markdown 不会自动写到任何项目；项目里的参考答答案只能通过项目设置手动粘贴/保存（`projects.updateReferenceAnswer`），且只被旧 `gradingService`、项目概览预览、Rubric 调试使用。
- Wenyan 工作台用的是另一套：`ExamConfigEditor` 的“参考答案原文” `referenceText` 和每题 `standard`；`generateRubrics` 的输入是 `referenceText`，留空则用各题 `standard` 拼装（`wenyanService.ts:3273`）。它不读项目的 `referenceAnswerMarkdown`。

建议：

- **方案 A（推荐，若不再用旧链路）**：删除独立参考答案生成入口与历史草稿/模板；项目里的“参考答案与评分标准”“Rubric 调试”一并随旧链路移除。
- **方案 B（若想保留“从题目图片生成参考答案”的价值）**：把能力收编进“评分细则”：
  - 在“参考答案原文”旁增加“从题目图片生成参考答案…”按钮，结果写回 `config.referenceText`，再点“AI 生成细则”；
  - 模板与历史草稿如果保留，也放到这个流程里，不再单独占一个侧栏入口；
  - 同时删掉项目详情里孤立的参考答答案编辑与 Rubric 调试（或收进调试面板）。

无论 A/B，**侧栏的“参考答案生成”独立入口都应去掉**；否则用户会以为它和 Wenyan 判分联通，实际是断的。

### 4. 图中“主判分 / 未配置模型”胶囊的 Apple Design Review

对象：`GlobalModelSwitcher.vue` 的顶栏触发按钮（截图为未绑定状态）。旁边还有 `StrataStatusPill` 和“词流视图”按钮。已按 apple-design 的五条镜头检查（可访问性、平台/桌面惯例、视觉工艺、交互、文案）。

#### 4.1 评审结论

**Needs work**：1 个 Critical（字号/可读性）、3 个 High（触发文案与弹层不一致、顶栏两个胶囊重复、未配置状态缺少下一步）、2 个 Medium（可达性语义、箭头与状态点工艺）。视觉方向本身是对的：软胶囊、轻阴影和现有青绿语言可以保留，不需要推倒重来。

#### 4.2 发现（按严重度）

**Critical — 9px 标签低于桌面最小字号参考，且对比度没有余量（`model-pill-label`）**
- 现状：`.model-pill-label` 9px、`#64748b`，放在半透明白底上；`.gateway-label` 也是 9px（`GlobalModelSwitcher.vue:186-190`、`StrataStatusPill.vue:196-200`）。
- 依据：`typography.md › Ensuring legibility`（macOS 桌面默认 13 pt、最小 10 pt）；`accessibility.md › Vision`（17 pt 以下 4.5:1）。
- 数字：按代码色值计算，`#64748b` 在 `#ffffff` 上 4.76:1、在 `#f8fafc` 上 4.55:1、在 `#f1f5f9` 上 4.34:1；半透明底叠加后实际值不确定，余量很薄。9px 即使对比度过关，也不适合承载“主判分”这种决定用户是否理解当前状态的信息。
- 修复：标签 12px/500（`#475569`，白底 7.58:1），模型名 13px/600；或改成单行、去掉小标签，把“主判分”和模型名放在同一行。

**High — 触发按钮只写“主判分”，弹层却在切 4 个角色，选项不可预测**
- 现状：触发显示 `主判分 + 模型名`；弹层标题是“角色模型快捷切换”，列出 `主判分 / 视觉识别 / 机读与题号定位 / 细则生成与教研助手` 四个 select（`GlobalModelSwitcher.vue:100-126`）。
- 依据：`pop-up-buttons.md › Best practices`：pop-up button 应让人不打开也能预测选项，用引导标签或按钮标签给出上下文；`menus.md › Labels`：菜单项标签要清楚描述动作/对象。
- 修复（二选一，推荐前者）：
  - 触发与弹层都聚焦“主判分”：弹层主区只切主判分，其他角色收进“更多角色…”二级/折叠区；
  - 或把触发文案改成“模型”，值显示 `主判分：未配置`，让触发范围与四角色弹层一致。

**High — 顶栏同时有“本地网关”和“主判分”两个同形胶囊，重复且互相竞争**
- 现状：`StrataStatusPill` 与 `GlobalModelSwitcher` 都是 34px 胶囊、8px 圆点、9px 小标签、两行文字、可点击弹层（`TopContextBar.vue:54-56`）；本地 Strata 场景下两个胶囊都显示同一个模型名，且可能一个显示“已加载 qwen4”、另一个显示“未配置模型”，看起来自相矛盾。
- 依据：`toolbars.md › Best practices`（谨慎选择项目、按功能/频率分组、避免拥挤）；`color.md › Best practices`（同一颜色/视觉语义不要表达不同东西）。
- 修复：**合并成一个“模型”pop-up**：触发只显示主判分模型或“未配置主判分”；弹层内分“角色绑定 / 本地网关状态 / 打开模型中心”。如果必须常显网关状态，用胶囊内一个小圆点或紧凑状态 chip，详情仍放弹层；不要再放第二个同形大胶囊。

**High — “未配置模型”是状态，不是下一步；空状态缺少行动**
- 现状：未绑定时文案是“未配置模型”，点击后弹层有 4 个下拉（全部无预设时只剩“还没有模型预设…”），底部有“打开模型中心”按钮；但触发本身没有引导。
- 依据：`writing.md › Best practices`（空状态要给下一步；按钮/标签用动作导向）；`buttons.md › Content`（按钮要清楚传达目的）。
- 修复：未绑定状态建议用“未配置主判分”，弹层第一行直接给 `打开模型中心` 主按钮或“添加预设”入口；别让用户先猜“我要点哪里”。颜色上把琥珀当提示而非报错：文字 `#b45309`（白底 5.02:1，优于当前 `#f59e0b` 圆点的 2.15:1），边框轻量，避免整颗胶囊像错误告警。

**Medium — 可达性语义和焦点样式不完整**
- 现状：触发是普通 `<button>`，只有 `title`；没有 `aria-haspopup`、`aria-expanded`、`aria-controls`，也没有针对 `.model-pill` 的 `:focus-visible` 规则（全局仅在 macOS 平台移除默认 focus，Windows 依赖浏览器默认）。
- 依据：`accessibility.md › Vision`、`accessibility.md › Speech`（键盘可操作）；`focus-and-selection.md › Best practices`（焦点外观一致、可见）。
- 修复：加 `aria-haspopup="dialog"` 或 `"menu"`、`:aria-expanded`、`aria-label="切换主判分模型"`；加 `:focus-visible { outline: 2px solid #0e7a7c; outline-offset: 2px; }`。

**Medium — 箭头和状态点工艺**
- 现状：箭头是文本字符 `⌄`（15px、`#64748b`），与 600 字重的模型名/9px 标签不在同一视觉体系；未配置圆点 `#f59e0b` 在白色上 2.15:1，已配置 `#10b981` 在白色上 2.54:1（均低于非文本 3:1）。
- 依据：`toolbars.md › Best practices`（优先系统/统一符号）；`color.md › Inclusive color`（状态不能只靠颜色）。
- 修复：用 12–14px、1.75–2px 描边的 chevron SVG，与文字垂直居中；状态点加文字兜底（现在已有“未配置/模型名”，可保留）；圆点改为 `#059669`（3.77:1）和 `#d97706`（3.19:1），或未配置用“!”形状而不是纯色点。

#### 4.3 做得好的地方（保留）

- 34px 高度、整颗胶囊可点，命中区域达到桌面端默认 28×28 以上（`accessibility.md › Mobility`）。
- 已配置/未配置有文字兜底，不是只靠颜色；`#92400e` 在白底 7.09:1，可读性本身没问题。
- 弹层里“切换只对下一次任务生效”的提示很好，降低误操作预期。
- 角色绑定 + 顶栏快捷切换的产品方向是清楚的，不需要取消。

#### 4.4 建议的目标形态（单行 pop-up + 合并网关）

```
顶栏（目标，仅一个模型控件）：

  [●] 主判分 · qwen4-35b-a3b-20k  ⌄
  [○] 主判分 · 未配置              ⌄      ← 琥珀提示；弹层内给“打开模型中心”

弹层（模型与角色）：
  ┌──────────────────────────────────┐
  │ 模型与角色                        │
  │ 主判分      [ qwen4-35b-a3b-20k ▾] │
  │ 视觉识别    [ 跟随主判分        ▾] │
  │ 机读定位    [ 跟随主判分        ▾] │
  │ 细则/教研   [ 跟随主判分        ▾] │
  │ ── 本地网关 ──────────────────── │
  │ ● 已加载 · 62.9 tok/s · 空闲       │
  │ [打开模型中心]      [用量与费用]    │
  └──────────────────────────────────┘
```

触发样式建议（具体值，待实现时按实际背景微调）：

- 高度 32–34px；`padding: 0 10px`；`gap: 8px`；单行；`border-radius: 999px`。
- 背景 `rgba(255,255,255,.88)`，边框 `rgba(15,23,42,.10)`，`box-shadow: 0 1px 2px rgba(15,23,42,.06)`；hover 边框 `rgba(15,139,141,.35)`。
- 角色标签 12px/500 `#475569`；模型名 13px/600 `#0f172a`，`max-width: 220px` 省略；未配置文字 `#b45309`，背景 `#fffbeb`，边框 `rgba(180,83,9,.28)`。
- 圆点 8px：已加载 `#059669`；未配置 `#d97706` 或一个 12px 的警告图标；不要只靠颜色。
- chevron：12px SVG，stroke 1.75，颜色 `#475569`，`aria-hidden="true"`。
- 删除 `.model-pill-label` 的 9px 两行结构；如果坚持两行，至少 11px/500、`#475569`，并重新做对比度验证。
- 焦点：`:focus-visible { outline: 2px solid #0e7a7c; outline-offset: 2px; }`。

（按 HIG 的“少即是多”：这条顶栏最终只保留一个模型控件；`词流视图` 建议收进调试/实验入口，详见第四节。）

---

## 四、其他可简化项审计

| 项目 | 现状/证据 | 建议 | 理由 |
| --- | --- | --- | --- |
| 后台任务 `/tasks` | 只展示旧任务（scan / 旧 grading / answer-generation / result-pdf-export）；Wenyan 批阅有独立 `recentJobs`/activeJob，工作台内显示 | 若旧链路下线：删除该页；若保留旧链路：升级为“任务中心”，把 Wenyan 批阅/扫描/导出都接进来 | 现在页面标题叫后台任务，但用户在工作台发起的批阅不在这里，容易误判“任务丢了” |
| 分数后处理 | 项目详情 tab；AI/JS 脚本，旧链路服务；预设存在全局设置 | 若还在用：移到工作台“结果复核/项目设置”或项目内“后处理”；若不用：下线 | 独立于 Wenyan 流程，且预设放全局设置不符合任务上下文 |
| 旧智能核名 | 项目详情 tab；AI 从答卷识别姓名并匹配花名册 | 下线；如仍需要“AI 建议”，并入 `RosterPanel` 的一个“AI 核名建议”动作 | 新 `RosterPanel` 已覆盖名册导入、匹配、疑似、缺考；两个入口并存会让人不知道以哪个为准 |
| Rubric 调试 | 项目详情条件 tab；读取旧 `referenceAnswer` 的 rubric 缓存 | 移到 `/debug` 或删除 | 开发调试信息，不应出现在业务 tab |
| 词流视图 | 顶栏右侧渐变眼睛按钮，进入 token 可视化全屏；`TopContextBar.vue:57-78` | 移入调试/实验入口；顶栏不放 | 与阅卷主线无关，且彩色渐变与模型/网关控件争夺注意力（`color.md › Liquid Glass color`：颜色留给真正需要强调的控件） |
| 预览显示选项（标签/方框/得分） | 只在项目详情旧“批阅结果/项目设置”里；`ResultReviewPanel` 未使用 | 随旧结果视图下线；若要保留，移植到 `ResultReviewPanel` 的“显示”菜单 | 避免保留一个“设置了但新复核页不生效”的假选项 |
| 参考答答案版本/Rubric 预览 | 项目详情“概览”的参考答案预览、“项目设置 → 参考答案与评分标准” | 随旧链路下线；Wenyan 的参考答答案就是评分细则里的 `referenceText` | 两套参考答答案并存，用户无法判断哪套真正参与判分 |
| 重复的导出入口 | 项目详情 JSON/Excel/PDF + 批阅结果打印 PDF + 工作台结果复核 Excel | 合并成一个“导出”菜单，放在工作台 header/统计页；结果复核保留快捷 Excel | 入口多、导出实现分散，容易导出不同版本 |
| 顶栏标题重复 | 侧栏“项目页面” + 顶栏“项目页面” + hero“项目页面”；工作台同样三处 | 顶栏改为项目名/当前上下文（如“第一章随堂练习”）；页面标题只保留一处 | `toolbars.md › Titles`：标题帮助定位，不要重复 app/导航名；`layout.md › Visual hierarchy`：减少层级噪音 |
| 全局主色对比度 | `App.vue` 主题 `primaryColor: #0f8b8d`，白字在 `#0f8b8d` 上按计算为 4.12:1 | 把主按钮/主色加深到 `#0e7a7c`（5.13:1）或 `#0f7c7e`（4.99:1）；hover 用更深一档 | `accessibility.md › Vision`：17pt 以下 4.5:1；这是顺手发现的全局可访问性问题 |
| 导航语义 | `.nav-card` 没有 `aria-current`；当前项只靠渐变/颜色 | 加 `aria-current="page"`；active 再加粗/左侧标记 | `accessibility.md › Vision`、`focus-and-selection.md`：选中状态不能只靠颜色 |
| 字号阶梯 | 9px/11px/12px/13px/16px/… 多处混用；顶栏胶囊和卡片说明偏小 | 定一套桌面字号：正文 13–14px、辅助 12px、最小 11px；标签 12px；只有图表轴/时间戳可用 11px | `typography.md › Conveying hierarchy`：少而稳定的层级 |
| 调试面板 | 默认隐藏，logo 手势/开关开启 | 保留隐藏；不要出现在默认侧栏 | 开发工具不应干扰主流程 |

---

## 五、建议的目标信息架构

### 侧栏（7 → 3，调试隐藏）

```
现在                          目标
────────────────────         ────────────────────
智能阅卷                      项目                ← 项目列表 / 新建；点进即工作台
项目页面                      模型中心            ← 模型与角色 / 用量 / 生成参数
模型中心                      任务（可选）        ← 统一任务中心；不做则把任务收进工作台
后台任务                      调试面板（隐藏）    ← logo 手势或设置开启
参考答案生成
模型计费
全局设置
```

### 项目内（工作台）tabs

```
项目列表（/projects）
  └─ 项目工作台（/workbench/:projectId）
       ├─ 框选与批阅      （导入、扫描、框选、批阅进度）
       ├─ 评分细则        （referenceText、逐题 standard/rubric、AI 生成细则）
       ├─ 机读卡          （多机读块、对齐、定位、规则、结果摘要）
       ├─ 名册            （名册库、匹配、疑似、缺考、AI 核名可选）
       ├─ 结果复核        （改分、旁批、人工校正、半阅/补判分、导出 Excel）
       ├─ 统计与导出      （ECharts 学情、阈值、AI 知识点、JSON/Excel/PDF）
       └─ 项目设置        （项目名、并发、扫描设置、预览选项）
```

- 删除 `/projects/:id` 的旧 `ProjectDetail` 或将其降级为“旧版阅卷（兼容）”。
- 工作台顶部保留项目下拉（快速切换）与“新建考试”；项目列表也提供“新建项目”，但只保留一套创建弹窗逻辑。
- 旧功能（参考答案生成、模型计费、全局设置、后台任务、智能核名、分数后处理、Rubric 调试、词流）按“删除 / 移入调试 / 保留在旧版兼容”三档处理，不再出现在主流程导航。

---

## 六、建议实施顺序（确认后执行）

**P0 — 低风险、立刻改善观感（不删后端能力）**
1. 重做顶栏模型胶囊：单行、字号/对比度/焦点/aria；未配置状态给行动；合并或弱化本地网关胶囊；把“词流视图”移出顶栏。
2. 侧栏文案与入口收敛：先隐藏“参考答案生成 / 模型计费 / 全局设置 / 后台任务”四个旧入口（或收进“旧版/更多”）；保留 `项目 / 模型中心 / 任务`。
3. 删掉全局设置里的迁移提示；在模型中心加入“用量”和“生成参数”区块（先迁移 UI；用量覆盖范围待定）。
4. 修主色 `#0f8b8d` → `#0e7a7c` 对比度；导航加 `aria-current`；顶栏标题改为上下文标题。

**P1 — 合并项目页面与工作台（中等改动）**
1. 抽出 `StatisticsExport` 与 `ProjectSettings` 组件，移入工作台 tab。
2. 项目卡片跳转 `/workbench/:id`；工作台加载项目数据；旧 `ProjectDetail` 的重复 tab/按钮隐藏或删除。
3. 导出合并为一个菜单；预览显示选项随旧结果视图处理。
4. 移除旧批阅动作入口，避免“两个开始批阅”。

**P2 — 旧链路清理（较大改动，需确认）**
1. 确认不再使用旧阅卷、旧智能核名、分数后处理、参考答案生成后，删除对应页面/服务/表；或整体收进“旧版兼容”。
2. 备份/迁移历史 `referenceAnswer`、`answer_drafts`、`llm_usage_records`、旧 rubric 缓存。
3. 清理 `App.vue` 启动时的旧 store bootstrap（answer-generator、tasks），减少启动负担。
4. 补回归：模型连接、导入/扫描/MT、结果复核 Excel、学情、预览/PDF；更新验收记录。

---

## 七、需要你确认的问题

1. **旧阅卷链路**（ProjectDetail 的“开始批阅”、旧成绩结果、旧 `referenceAnswer`、Rubric 调试）还要不要保留？
   - 若不要：按 P1/P2 直接收口；若要：把它降级为“旧版阅卷（兼容）”，不要与 Wenyan 工作台并排。
2. **模型计费**：是保留成“用量与费用”（需要补 Wenyan 用量采集，价格按供应商或可选），还是本地模型只保留“用量/诊断”、删掉价格与费用？
3. **参考答案生成**：直接删除，还是收编成“评分细则 → 从题目图片生成参考答案”（写回 `referenceText`）？
4. **顶栏**：是否同意把“本地网关”并进“模型”弹层（顶栏只留一个模型控件）？还是希望保留网关状态常显、只做视觉降噪？
5. **旧功能**（分数后处理、旧智能核名、词流视图）：各自是删除、移入调试，还是保留？

确认后我可以按 P0 → P1 → P2 实施，并在每一步后跑模型连接/导入/批阅/复核/导出的冒烟回归。

---

## 附：证据与代码锚点

- 侧栏导航项：`src/renderer/src/components/NavSidebar.vue:11-19`
- 顶栏布局：`src/renderer/src/components/TopContextBar.vue:54-78`
- 模型胶囊与弹层：`src/renderer/src/components/models/GlobalModelSwitcher.vue:72-135`，样式 `:138-265`
- 本地网关胶囊：`src/renderer/src/components/models/StrataStatusPill.vue:82-143`，样式 `:146-255`
- 全局设置：`src/renderer/src/views/SettingsView.vue:110-273`
- 模型计费：`src/renderer/src/views/LlmUsageView.vue:118-253`
- 工作台 tabs：`src/renderer/src/views/WenyanWorkbenchView.vue:1727-2386`
- 项目详情 tabs：`src/renderer/src/views/ProjectDetailView.vue:3480-6296`
- 项目详情旧动作：`src/renderer/src/views/ProjectDetailView.vue:3425-3465`
- 参考答案生成独立任务：`src/main/services/answerGeneratorService.ts:660`
- 项目参考答答案更新：`src/main/ipc/projects.ts:121`（仅项目 IPC）
- Wenyan 生成细则输入：`src/main/wenyan/wenyanService.ts:3273`
- Wenyan 温度默认值：`src/main/wenyan/channels.ts:39`
- 只有旧服务写入用量：`answerGeneratorService.ts`（L1239 等）、`gradingService.ts`（L1346 等）、`scorePostProcessService.ts`（L1409 等）、`smartNameMatchService.ts`（L540 等）
- 顶栏/主题主色：`src/renderer/src/App.vue:23-30`；主色对比度按 `#0f8b8d` 与白色计算为 4.12:1。
- 对比度数字：按 WCAG 相对亮度公式计算（`#64748b` 白底 4.76:1；`#475569` 白底 7.58:1；`#92400e` 白底 7.09:1；`#b45309` 白底 5.02:1；`#10b981` 白底 2.54:1；`#059669` 白底 3.77:1；`#f59e0b` 白底 2.15:1；`#0f8b8d` 白底 4.12:1）。
- HIG 引用：`typography.md › Ensuring legibility`、`accessibility.md › Vision` / `Mobility` / `Speech`、`color.md › Best practices` / `Inclusive color`、`pop-up-buttons.md › Best practices`、`toolbars.md › Best practices` / `Item groupings`、`sidebars.md › Best practices`、`layout.md › Visual hierarchy`、`settings.md › Best practices` / `Task-specific options`、`writing.md › Best practices`、`buttons.md › Style` / `Content`、`focus-and-selection.md › Best practices`。
