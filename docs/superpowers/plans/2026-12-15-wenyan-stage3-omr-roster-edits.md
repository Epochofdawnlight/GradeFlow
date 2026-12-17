# 阶段 3：OMR 机读卡、题号自动识别、名册库与旁批/半阅态

日期：2026-12-15
状态：阶段 3 已完成；题号自动识别、OMR 涂卡/手写/模板对齐/选项框自动定位、多区域/多页（多机读块）、逐题高级规则、名册库、半阅态与仅补判分、旁批/人工校正、PreviewDisplayOptions SQLite 迁移均已完成并真实验收；下一阶段进入阶段 4
关联计划：`2026-12-15-neuromark-wenyan-stage0-stage1.md`、`2026-12-15-wenyan-stage2-grading-workbench.md`

## 目标

将文砚判 2.8.1 剩余的桌面端核心能力接入 NeuroMark 工作台：

1. **题号自动识别**（已完成）：框选题号区，视觉/机读模型识别题号、分值、裸小问，确认后生成题目条目。
2. **OMR 机读卡**：
   - 答案卡模板与空白模板对齐（`align.js`，空白模板 + 四角黑块 + ECC）。
   - 选择题涂卡识别（`public/omr.js` 像素采样、`cellSample`、`pickAnswer`/`pickAnswers`、`buildOmrResult`）。
   - 机读卡配置：题量、选项数、分值、答案键、选择规则、布局/定位区域。
   - 可选：`omr-locate.js` 视觉定位选项框、`omr-handwrite.js` 手写答案表识别。
3. **名册库**：`public/roster.js` 的 `node:vm` 沙箱适配；名册导入、存储、自动匹配到答卷/成绩；与现有学生名册/智能姓名匹配协同。
4. **旁批 edits / 半阅态**：`public/annotator.js` 的编辑/标注能力适配，人工修改识别文本/框选；半阅态保存与仅补判。
5. **收尾**：`PreviewDisplayOptions` 从 localStorage 迁入 SQLite；阶段 4 的 ECharts/安装包另行推进。

## 已完成：题号自动识别

- 新增 `public/qid-context.js`（上游原始文件，CommonJS/浏览器双用），`packages/wenyan-core` 公共文件由 4 个增至 5 个（总计 27 个文件）；`index.cjs` 暴露 `qidContext`；同步检查通过。
- 新增 `WenyanService.detectQuestionNumbers`：
  - 从当前页（扫描图优先/原图回退）裁切题号区；
  - `buildWenyanChannel(role='omr_qid')`，经标签 `题号识别` 路由至 `omr_qid` 槽位（未绑定时回退主判分）；
  - `qidDetect.detectQids` → `qidContext.resolveQidEntries` 归并裸小问与冲突；
  - 返回题号、参考分值、待补/冲突/母题分组提示。
- 新增 IPC/Preload：`wenyan:detect-qids` / `window.neuromark.wenyan.detectQids`。
- 工作台：新增「题号区」工具；框选后调用模型，弹出确认列表（可编辑题号与分值、勾选），确认后写入题目并自动保存配置；原 Canvas 框选题目区/身份区保持不变。
- 验证（2026-12-15，模型 `qwen4-35b-a3b-20k`）：
  - 真实 E2E：框选合成答题纸题号区 → 识别 1 个题号 → 添加后配置为 `[{id:"16", points:10, type:"ai"}]`；`PAGE_ERRORS []`。
  - 截图：`native-cache/e2e-qid-modal.png`、`native-cache/e2e-qid-added.png`。
  - 类型检查、构建、80 项单元测试全部通过。

## 已完成：OMR 涂卡机读基础闭环（2026-12-15）

- 数据层：新增 `wenyan_omr_configs`（单项目单行：启停、题量、选项数、分值、答案键、规则、布局、机读区、模式）与 `wenyan_omr_results`（每卷原始机读结果 + 映射后的客观题 ModelResult 片段）。
- 配置与区域：
  - 工作台新增「机读卡」标签：开关、题量/选项数、答案键、多选规则、版式预设与列/行/留空比例、逐题分值与判分方式、结果摘要。
  - 新增「机读区」Canvas 工具：单块项目级机读区（归一化坐标、指定页码），所有机读答卷共用；绘制后自动启用手读卡并保存。
- 采样与判分：
  - `packages/wenyan-core/index.cjs` 暴露 `omr`（`public/omr.js`，CommonJS/浏览器双用）。
  - 主进程用 Sharp `.rotate().ensureAlpha().raw()` 提供 RGBA canvas-like 适配器；`detectFromCanvas` 逐格采样，`buildOmrResult` 生成逐题结果。
  - 规则：单选/多选·部分/多选·全对；多选 `correctPoint = 分值 / 正确选项数`，`wrongPoint` 全局可配。
  - OMR 全部本地完成，不调用模型；OMR-only 任务在模型中心未绑定任何模型时也可启动。
- 任务与结果合并：
  - 复用 `wenyan_grading_jobs` 与阶段 2 批阅/取消/日志/进度机制；`startGrading` 允许“仅 OMR”或“OMR + 主观题”，`channel` 可为空。
  - 客观题与主观题分别以原始片段落库；最终 `ModelResult`/`FinalResult` 按“客观题在前、主观题在后”合并写入现有结果中心，现有结果复核、改分、Excel 导出与统计直接可用。
  - 机读结果映射为 `机读第 N 题`；复核页显示“主观题引擎 X 分 / 机读 Y/Z 分”，错题数按最终逐题分数统计。
  - 重叠保护：只拦截“已框选的主观题号”与机读题号 `1..N` 重叠；仅存在于题目配置但未框选区域的题号不阻塞 OMR。
- 当前限制：
  - 机读区为单块/单页；多区域、跨页分块尚未支持。
  - 自动定位（`omr-locate.js`）尚未接入；逐题多选参数为全局统一值，后续可补每题独立设置。
- 验证（2026-12-15，最终构建）：
  - OMR-only（无任何模型供应商）：合成 15 题/4 选项卡识别为 24/30，错题 2/7/15；结果复核显示 24.00、错 3 题、机读 24/30；`PAGE_ERRORS []`。
  - OMR+主观混合（`qwen4-35b-a3b-20k`）：机读 24/30 + 第 16 题 5/5 → 合并总分 29.00，16 行逐题结果，复核页同时展示机读题与主观题；`PAGE_ERRORS []`。
  - 类型检查、`npm run build`、80 项单元测试、`sync-wenyan-core --check`（27 文件）全部通过。
  - 证据：`native-cache/omr-sample-*.png`、`omr-mixed-sample.png`、`e2e-omr-*.png`、`e2e-omr*.log`。

## 已完成：模板对齐（align.js，2026-12-15）

- 配置：`wenyan_omr_configs` 增加 `align_enabled`、`align_min_correlation`（默认 0.85）、`align_max_side`（默认 1600）、`align_motion`（affine/homography）；`wenyanSchema` 用 `ensureColumn` 兼容已有阶段 3 数据库。
- 模板：全局共享（沿用文砚判原版），保存在应用 `userData/wenyan/templates`（`WENYAN_TEMPLATE_DIR`）；新增 `saveAlignTemplate` / `clearAlignTemplate`，把当前选中答卷页转 JPEG 后写入 `align.saveTemplate`；清除模板时同时关闭当前项目对齐开关。
- 对齐执行：`detectOmrForPaper` 在采样前调用 `align.alignDataUrls`；`status` 为 `ok` 或 `review` 时使用对齐图（review 仍采样但标记“对齐待核对”并记录相关系数）；`fallback` 时使用原图并在任务日志说明“模板对齐未生效，使用原图采样”；任何异常都降级不拦分。
- UI：机读卡页新增“模板对齐（align.js）”区：模板状态、当前页、设为空白模板/清除模板、对齐开关、相关系数阈值、仿射/透视模式；结果摘要显示“已对齐 / 对齐待核对 0.42 / 对齐降级”；启动前校验引擎与模板。
- 关键实测发现：
  - 空白模板与已填涂卡片的 ECC 相关性天然偏低（本样卡约 0.4），上游默认阈值 0.85 下若模板无左上角白色方向点，会因 `oriented=false` 而走 fallback；模板带方向点后引擎走 review 分支并返回对齐图，符合原版“低于阈值只标记、不拦分”的设计。
  - 对齐输出为模板校正后的归一化画布：本样卡（四角小定位块）为 984×1384；大定位块样卡（如 `omr-mixed-sample.png`）会被裁边为 924×1324（原图 1000×1400）。**2026-12-16 补充修复**：对齐图按定位块中心裁边后，原图归一化机读区坐标不再直接适用；`detectOmrForPaper` 现按模板/对齐图尺寸计算 `sx/sy/ox/oy`，把每个机读块映射到对齐图坐标后再采样，并在任务日志输出“对齐图已按模板裁边…机读区坐标已换算”；无裁边时保持恒等映射。修复后打包/安装版冒烟 OMR 恢复 24/30，原对齐 E2E 仍 24/30。
- 验证（最终构建；`.tmp/e2e-align-omr.cjs`）：
  - 空白卡 + 3° 倾斜填涂卡；同一机读区、同一答案键。
  - 未对齐基线：倾斜卡仅 **6/30**，错 12 题。
  - 保存空白页为模板并启用对齐后：倾斜卡 **24/30**，错题 2/7/15；`alignment={applied:true,status:'review',correlation:0.4227}`；空白卡 `status:'ok',correlation:1`，0/30。
  - 结果摘要显示“对齐待核对 0.42”与“已对齐”；`PAGE_ERRORS []`。
  - 证据：`native-cache/align-probe.log`、`e2e-align-final.log`、`e2e-align-config.png`、`e2e-align-results.png`、`omr-align-{blank,filled,skewed}.png`。
- 样卡：`.tmp/make-align-assets.cjs`（四角小定位块 + 左上白色方向点；3° 旋转用 Sharp 合成）。

## 已完成：手写答案表（omr-handwrite.js，2026-12-15）

- 配置：`mode` 支持 `bubble` / `hand`；填涂框模式隐藏版面网格，手写表格模式提示需绑定「机读与题号定位」视觉模型；`wenyan_omr_configs.mode` 已有列，无需迁移。
- 模型路由：`resolveWenyanRoleForLabel` 将 `手写答案表`、`机读定位` 与 `题号识别` 一起路由到 `omr_qid`；任务启动时仅为手写/定位模式构建 `omr_qid` 通道（未绑定时按模型中心规则回退主判分）；填涂框模式仍不要求任何模型。
- 识别：`detectOmrForPaper` 在 `mode='hand'` 时先按所选页裁切机读区（支持对齐后的图片源），调用 `omrHandwrite.recognizeHandTable`；按题号映射为 `detections`（含 `handNote`、越界/空缺原因、`handBoxes`），再复用 `buildOmrResult` 的计分/规则逻辑；结果写入 `omrMode:'hand'` 与 `handBoxes`。
- 结果显示：OMR 摘要增加“手写”标签；任务日志包含“手写答案表识别完成：x/y 题有答案”；复习/合并/导出链路不变。
- 验证（最终构建；`.tmp/e2e-hand-omr.cjs`，`qwen4-35b-a3b-20k`）：
  - 合成手写答案表（两行题号 1–8 / 9–15，蓝色手写体字母，答案 `ACCDABADABCDABB`），UI 切换“手写答案表”模式并保存，框选表格区域后开始批阅。
  - 结果：15/15 题识别，**24/30**，错题 2/7/15，与答案键及样卡一致；日志“手写答案表识别完成：15/15 题有答案”；摘要显示“手写 24/30 分”；`PAGE_ERRORS []`。
  - 证据：`native-cache/e2e-hand.log`、`e2e-hand-config.png`、`e2e-hand-results.png`、`omr-hand-sample.png`。
- 说明：手写识别失败（模型不可用、返回无法解析等）按整卷批阅失败处理；与上游“失败时保留旧成绩”的保留策略差异记入后续优化。

## 已完成：选项框自动定位（omr-locate.js，2026-12-15）

- 配置：`wenyan_omr_configs` 新增 `located_boxes_json`（`ensureColumn` 兼容旧库）；`WenyanOmrConfig.locatedBoxes` 保存 `[题][选项]` 归一化框；修改机读区时自动清空旧定位框。
- 后端：`locateOmrBoxes(projectId, {paperId})`：裁切当前机读区页面 → `omr_qid` 模型 → `omrLocate.locateOmrBoxes`（题量/选项数/列数/起始题号）→ 归一化/部分框保存 → 返回状态；模型未绑定时按回退规则走主判分。
- 采样：`detectFromCanvas` 传入 `locatedBoxes`；`locatedComplete` 为真时优先使用定位框，否则回退手动网格；日志分别写“使用视觉定位的选项框采样”/“定位框不完整，改用手动网格采样”。
- UI：机读卡页新增“选项框自动定位（omr-locate.js）”面板：自动定位/清除定位/覆盖率状态；工作台 Canvas 在机读区上叠加蓝色采样框（`RegionCanvas.locatedBoxes`）；定位/启动期间互斥。
- 验证（最终构建，`.tmp/e2e-locate-omr.cjs`，`qwen4-35b-a3b-20k`）：
  - 对 15 题/4 选项合成卡定位：**60/60 框（100%）**；首题四个框坐标覆盖约 x=0.065..0.319、y=0.048..0.152（相对机读区图像），与样卡气泡位置吻合。
  - 开始批阅：24/30，错题 2/7/15；OMR/任务日志含“使用视觉定位的选项框采样”；`PAGE_ERRORS []`。
  - 截图：`e2e-locate-overlay.png`（蓝色定位框叠加）、`e2e-locate-config.png`、`e2e-locate-results.png`；日志 `e2e-locate.log`。
  - 排查记录：首次 E2E 发现 `saveOmrDraft` 保存时 `locatedBoxes` 被 IPC zod schema 剥离，导致采样仍走网格；已在 `omrConfigSchema` 增加 `locatedBoxes` 可选校验并重跑通过。
- 说明：定位用当前选中答卷的原图裁剪（与上游一致）；启用模板对齐后定位框仍相对对齐后的机读区图像，若发现偏移可重新定位或清除。

## 已完成：半阅态与仅补判分（2026-12-15）

- 半阅判定（ResultReviewPanel，沿用上游 2.4.0 口径）：
  - 期望主观题 = 配置中存在 `ai`/`manual` 题；期望客观题 = 配置中存在其他类型题（与上游 `needSubj/needObj` 一致）。
  - 结果只有机读行且期望主观 → 标签「半阅·仅机读」；结果只有主观行且期望客观 →「半阅·仅主观」；两者齐备或都不期望 →「已批阅」。
  - 复核页标题显示“其中半阅 N 份”；半阅标签为 warning。
- 仅补判分：
  - 后端 `startGrading(..., { gradeOnly: true, paperIds })`：从 `wenyan_raw_results` 读取上一轮 `items`，构造最小 `sheet`（`reuseItems/reuseSheet/reuseRaw/reuseRegionResults/reuseUnassigned`，无裁图），调用 `analyzeSheet` 跳过识别、仅重新判分；`omr` 沿用已有客观题片段，不重跑 OMR。
  - 失败时保留上一轮抄录：`runJob` 的 catch 把 `previousRaw.items/regionResults/unassigned/raw/身份字段` 复制进 failed raw，供后续补判分复用。
  - 候选检测（前端）：某卷 raw 有 items 且配置的 AI 题号在 `finalResult.questionScores` 中缺失 → 计入候选；复核页显示“仅补判分（N 份）”。
- 验证（最终构建，`.tmp/e2e-gradeonly.cjs`，`qwen4-35b-a3b-20k`）：
  - 仅画机读区、不画题目区，开始批阅 → OMR-only 结果 24 分、15 行；复核页显示“半阅·仅机读”“其中半阅 1 份”。
  - 补画第 16 题区域 → 重新批阅 → 29 分、16 行；半阅标记消失，变为“已批阅”。
  - 删除结果记录但保留原始抄录并刷新 → 复核页出现“仅补判分（1 份）”；点击后日志显示“仅补判分：沿用上一轮抄录…不发起任何识别请求”，无“采用本地 OCR/答题区域识别”日志；结果恢复为 29 分（第 16 题 5/5），复核页恢复“已批阅”，候选按钮消失；`PAGE_ERRORS []`。
  - 证据：`native-cache/e2e-gradeonly.log`、`e2e-half-review.png`、`e2e-gradeonly-button.png`、`e2e-gradeonly-done.png`。
- 已知限制：
  - 失败保留抄录仅在“已有上一轮 raw items”时生效；首次阅卷在识别完成前失败仍无抄录可复用。
  - 候选检测只看 AI 题是否缺失；人工判分题（manual）不进入补判分候选（与上游只筛 AI 题一致）。
  - 补判分失败时 result 写成 failed，但 raw 保留抄录；页面按“失败”显示并仍可再次补判分。

## 已完成：旁批 / 人工校正（2026-12-15）

- 数据：`QuestionScore` 增加可选 `studentAnswer`、`status`、`teacherNote`、`edited`；`mapSheetResult`/`mapOmrResult` 写入原始 `studentAnswer/status`；保存复核时随 `finalResult` 持久化，原始 raw 结果保持不变（可对照“识别原文”）。
- 复核 UI（`ResultReviewPanel`）：
  - 每题新增“旁批 / 校正”展开面板：修正后的学生作答（多行文本）、判定状态（正确/错误/人工认定）、改分备注、恢复识别原文；
  - 已校正的题目显示“已人工校正”标签、学生作答“人工修正”标记，以及“识别原文：…”对照；改分备注以黄色备注框展示；
  - 题目行仍保留分数编辑；所有修改点击右上角“保存复核”统一保存；
  - `rawQuestionMap` 增加 OMR 原始结果兜底，使机读题也能显示原始作答/问题提示。
- 导出：`exportResultsExcel` 新增第二个工作表 **「逐题作答与旁批」**（答卷编号/班级/学号/姓名/题号/题目/得分/满分/判定状态/学生作答/改分备注/人工校正/判分依据）；主表“批阅成绩”仍按最终分数/总分输出。
- 验证（最终构建，`.tmp/e2e-edits.cjs`，OMR-only 无模型）：
  - 对第 2 题（原识别 C、0 分）打开旁批/校正：改为作答 B、判定“正确”、备注“按标准答案 B 改判，原识别为 C”、分数改 2；保存后总分 24→**26**，`studentAnswer/status/teacherNote/edited` 正确落盘；原始 OMR raw 仍为 C/wrong。
  - 复核页显示“已人工校正”“人工修正 B”“识别原文：C”“改分备注”；刷新后保持。
  - 调用 `results.exportExcel` 导出：存在「批阅成绩」「逐题作答与旁批」两个工作表；明细行第 2 题为 `得分2/满分2/正确/B/备注/人工校正=是`；主表最终总分 26；`PAGE_ERRORS []`。
  - 证据：`native-cache/e2e-edits.log`、`e2e-edits-open.png`、`e2e-edits-saved.png`。
- 说明：
  - 改分备注/修正作答是教师覆盖值，不重写原始识别文本；判分依据仍显示原 AI/机读依据，便于对照。
  - 只改分数不会自动把 `edited` 置真（`edited` 表示作答/状态/备注被人工修改）；如需“分数改动”标记可后续扩展。
  - 自动评分/补判分/重跑会重新生成结果行，人工校正字段是否保留取决于后续设计（当前重跑按新结果覆盖最终结果，原始 raw 不变）。

## 已完成：PreviewDisplayOptions 迁入 SQLite（2026-12-15）

- 数据：`ProjectSettings.previewDisplayOptions`（`showQuestionTags/showQuestionBoxes/showQuestionScores`）；后端 `normalizeProjectSettings` 补齐默认值；`projects:update-settings` 的 zod schema 纳入该字段（修复首次 E2E 发现被剥离的问题）；`projectsStore.updateProjectSettings` 透传。
- 前端（ProjectDetailView）：
  - 预览开关读取项目 `settings.previewDisplayOptions`；旧 `localStorage` 键 `neuromark:preview-display-options:<projectId>` 仅作一次性迁移：检测到旧键时优先采用旧值、写入项目设置成功后删除旧键；
  - 切换开关通过 `updateProjectSettings` 持久化到 SQLite；
  - “保存项目设置”按钮的 `nextSettings` 会保留 `previewDisplayOptions`，不会重置；
  - 未保存/无旧键时使用默认值（标签开、方框开、得分关）。
- 验证（最终构建，`.tmp/e2e-preview-options.cjs`，OMR-only 无模型）：
  - 预置旧键 `{tags:false,boxes:false,scores:true}` → 打开项目“批阅结果”：UI 开关为 `false/false/true`；项目设置中已迁移为相同值，旧键被清除。
  - 切换“题目方框”开 → 设置持久化为 `false/true/true`，旧键仍为空。
  - 进入“项目设置”点击“保存项目设置” → 预览选项保持 `false/true/true` 不被重置。
  - 页面刷新后 → 开关恢复 `false/true/true`，旧键未重新出现；`PAGE_ERRORS []`。
  - 证据：`native-cache/e2e-preview-options.log`、`e2e-preview-migrated.png`、`e2e-preview-reloaded.png`。
- 说明：旧 localStorage 键在迁移后会删除；若用户清空项目设置数据则回退默认值；开关切换即时写项目设置（每次切换会更新项目 manifest）。

## 已完成：OMR 多区域 / 多页（多机读块，2026-12-15）

- 数据模型：新增 `WenyanOmrBlock`（`pageIndex/x/y/width/height` + 每块 `questionCount/columns/optionCount/locatedBoxes`）；`WenyanOmrConfig.regions` 为规范数组，`region/locatedBoxes` 保留为第 1 块镜像兼容旧数据与旧接口；DB 新增 `wenyan_omr_configs.regions_json`（`ensureColumn` 兼容旧库，旧 `region_json` 自动迁移为单块）。
- 题号分配：按块顺序累加（第 1 块从第 1 题开始）；每块题数可单独设置，缺省时复用上游 `omr.js` 的 `blockQuestionRanges` 均分算法；每块 `columns` 决定块内栏数（`rowsPerColumn=ceil(count/columns)`）、`optionCount` 决定该块选项数；块题量合计与总题数不一致时日志提示，未覆盖题目按 0 分计。
- 采样/识别：
  - 填涂模式：按块裁剪区域 + 块版式采样，块内定位框优先；结果按 `start-1+local` 放入全局题号；同一页多块共用一次画布加载；支持跨页块。
  - 手写模式：按块裁剪并调用 `recognizeHandTable`（`questionStart=range.start`、`questionCount=range.count`、块选项数），手写答案按绝对题号归位；同样支持多块/跨页。
  - 模板对齐：按块涉及的不同页面分别对齐（每页只对齐一次）；单页日志/`alignment` 结构保持原样，多页输出聚合状态（`applied/status/correlation/reason/pages`）与逐页日志（`第 X 页模板对齐完成/未生效`）。
  - 自动定位：`locateOmrBoxes` 逐块定位（`questionStart=start`、块题数/栏数/选项数），部分块失败时保留失败块的网格回退并继续其他块；全部失败才抛错。
- UI：
  - 工作台“机读区”工具新增机读块条：显示各块（页码/题数），可选中替换或“+ 新增块”；在新块模式下拖动即新增（默认题数=剩余题数）。
  - 机读卡页新增“机读块（多区域 / 多页）”面板：逐块编辑题数/栏数/选项数、查看题号区间、定位/重框、删除、新增；块题量合计与总题数不一致时顶部提示“多/还差 X 题”。
  - 自动定位面板与覆盖状态改为按块汇总（已定位 X/Y 块、框数/占比）；`RegionCanvas` 支持多块叠加与逐块定位框。
  - 机读块题量/栏数/选项数改动后，启动批阅/自动定位前先自动保存草稿；`handlePickOmrRegion` 保留“替换所选块/新增块”提示。
- 验证（最终构建，`.tmp/e2e-omr-multi.cjs` + `.tmp/make-omr-multi.cjs` 两页样卡 PDF，`qwen4-35b-a3b-20k`）：
  - PDF 导入为 1 份 2 页答卷；第 1 页框选第 1 块（8 题、2 栏）、第 2 页新增第 2 块（7 题、3 栏）；保存后块配置为 `第1块 第1–8题/2栏/4选项`、`第2块 第9–15题/3栏/4选项`。
  - 自动定位：**60/60 框**（8×4 + 7×4）；批阅日志出现“第 1 块使用视觉定位的选项框采样”“第 2 块使用视觉定位的选项框采样”。
  - 结果：**24/30**，15 行；错题 2/7/15；第 8、9、14 题正确；第 15 题原始作答 B、标准 C；`PAGE_ERRORS []`。
  - 截图：`e2e-multi-workspace.png`（页 2 + 块 2 叠加 + 块条）、`e2e-multi-blocks.png`（块列表）、`e2e-multi-located.png`、`e2e-multi-results.png`；日志 `e2e-omr-multi.log`。
- 回归（最终构建）：单元 80 项通过；`e2e-align-omr`（倾斜卡 6→24、对齐待核对 0.42）、`e2e-locate-omr`（单块定位 60/60、日志“使用视觉定位的选项框采样”）、`e2e-hand-omr`（手写 24/30、错题 2/7/15）全部通过。
- 已知限制：
  - 跨多页时对齐是逐页分别与同一空白模板对齐；若模板只来自某一页，其他页通常会因相关度低回退原图（日志会逐页标注）。
  - 块题量合计不一致时不阻断，但未覆盖题目按 0 分计；多余块/题目检测会被忽略；UI 只给出提示。
  - 自动定位按块独立失败，部分失败时已定位块生效、失败块回退网格；不会保留旧的定位框。
  - 多页手写答案表的 `handBoxes` 为全局数组（相对各块裁剪图），当前 UI 未渲染手写框。

## 已完成：OMR 逐题高级规则（每题 maxSelect / correctPoint / wrongPoint，2026-12-15）

- 数据：新增 `WenyanOmrRuleOverride`（`maxSelect?/correctPoint?/wrongPoint?`）；`WenyanOmrConfig.ruleOverrides` 为逐题覆盖数组（长度=题数，无覆盖为 `{}`）；DB 新增 `wenyan_omr_configs.rule_overrides_json`（`ensureColumn` 兼容旧库）；`rules` 仍为解析后的有效规则数组（供采样判分使用）。
- 解析规则（`buildOmrRules`）：
  - `mode` 仍以 `modes[i]` 为准（单选/部分给分/全对）；
  - 多选题默认 `maxSelect = 全局 multiMaxSelect`、`wrongPoint = 全局 wrongPoint`、`correctPoint = 分值 ÷ 答案键正确选项数`；
  - 逐题覆盖仅作用于对应字段；未覆盖字段继续跟随全局/自动值；`single` 模式不使用覆盖字段。
  - 读取旧配置（无 `rule_overrides_json`）时覆盖为空，行为与之前一致。
- UI（`OmrConfigEditor`“逐题分值与判分方式”）：多选题题下展开“最多填涂 / 每项得分 / 每错扣分 / 恢复默认”；每项得分留空显示“自动”（按分值÷正确选项数），其余默认显示全局值；`恢复默认` 清空该题覆盖。
- 持久化：`saveOmrConfig` 写 `ruleOverridesJson`；`locateOmrBoxes` 保存时保留 `ruleOverrides`；`omrConfigFromRow` 读取并解析；`Workbench` 草稿读取/回写覆盖数组；`setQuestionCount` 同步截断/补齐覆盖数组。
- 验证（最终构建，`.tmp/e2e-omr-rules.cjs`，OMR-only 无模型，答案键 `1.AB ...`、第 1 题多选·部分给分、学生涂 A）：
  - 默认规则：`rules[0]={mode:'partial',maxSelect:3,correctPoint:1,wrongPoint:0}`，`ruleOverrides[0]={}`，全局 `multiMaxSelect=3/wrongPoint=0`；批阅 Q1=**1 分**，总分 23。
  - 界面覆盖 `最多填涂=2、每项得分=0.5、每错扣分=-0.25` → 保存后 `ruleOverrides[0]` 与 `rules[0]` 均为 `{2,0.5,-0.25}`，全局值不变；批阅 Q1=**0.5 分**，总分 22.5。
  - “恢复默认” → `ruleOverrides[0]={}`、`rules[0]` 回到 `{maxSelect:3,correctPoint:1,wrongPoint:0}`；批阅 Q1=**1 分**，总分恢复 23；`PAGE_ERRORS []`。
  - 截图：`native-cache/e2e-rules-overrides.png`（逐题高级字段）；日志 `e2e-omr-rules.log`。
- 回归（最终构建）：单元 80 项通过；`e2e-align-omr` 通过（6→24、错 2/7/15）。
- 已知限制：
  - 单题 `correctPoint/wrongPoint` 允许任意非负数/负数；未做总和校验（教师自行控制）。
  - 覆盖按题号索引保存；总题数变化时，超出部分截断；若先减题再加题，旧覆盖不会恢复。
  - `single` 模式的覆盖值仍会保存但会被忽略；切回多选后重新生效。
  - 人工校正字段在重跑/补判分时仍会被新结果覆盖（raw 保留）；“重跑保留人工校正”尚未实现。

## 阶段 3 收尾 / 下一步

- 阶段 3 已按计划完成（题号识别、OMR 涂卡/手写/对齐/定位/多块/逐题规则、名册、半阅/补判分、旁批校正、预览选项迁移）。
- 阶段 4：ECharts 学情分析（成绩分布/小题正确率/知识点等）、Windows NSIS 安装包构建与安装验收。
- 评估“重跑保留人工校正”是否作为阶段 4 的收尾增强。

## 已完成：名册库（roster.js，2026-12-15）

- `public/roster.js`：在 `index.cjs` 中用 `node:vm` 只读 `window` 沙箱加载，通过 `roster` 暴露 `parseCsv`、`normName`、`nameScore`、`idRescue`、`suggestFor` 等纯函数；不调用其中的 UI/`DocExtract` 代码。
- 数据层：
  - `wenyan_rosters`：全局名册库（名称、文件名、人数、students_json）；跨考试共用。
  - `wenyan_roster_project_state`：项目当前名册 + `auto_adopt`。
  - `wenyan_roster_links`：每份答卷的名册关联快照（学号/姓名/班级）。
- 导入：CSV 用上游 `parseCsv`（UTF-8 失败回退 GB18030）；XLSX 用 ExcelJS 读第一张表转 CSV 后交给 `parseCsv`；旧 `.xls` 拒绝；限制 10MB；首行需“学号/姓名”，班级可选；导入后自动设为当前项目名册。
- 匹配预览：沿上游 `preview` 规则实现（学号精确匹配 → 疑似姓名/学号形近 → 班级缩歧义；冲突/重复/缺少学号状态；疑似不静默改名；`autoAdopt` 开启时才自动预选高置信疑似）；`absent` 按当前精确学号统计（待关联的疑似学生在确认前仍算未出现，与上游一致）。
- 关联保存：`applyRoster` 校验学号存在/不重复，写 `wenyan_roster_links`，并把 `finalResult.studentInfo` 更新到结果记录（`saveFinalResult`）；不可同时关联同一学号。重新批阅时 `runJob` 会用链接覆盖学生信息，避免重跑后丢失名册身份。
- UI：工作台新增「名册」标签（`RosterPanel.vue`）：导入 CSV/XLSX、切换当前名册、重命名、删除当前名册、自动采纳开关、匹配状态/建议/逐卷下拉、确认保存、未出现学生列表。
- 验证（最终构建，`.tmp/e2e-roster.cjs`）：
  - 两卷（`omr-align-filled`、`omr-align-skewed`）先跑本地 OMR 生成结果；模拟身份：filled 学号 2026001/张三、skewed 学号 2026099/李晓明。
  - 导入 `roster-sample.csv`（3 人）：filled=学号匹配（建议 2026001），skewed=疑似·姓名命中（建议 2026002/李晓明），absent=`[2026002, 2026003]`，suspect=1。
  - 开启自动采纳 → skewed 预选 2026002 → 确认保存 → 两卷均“已关联”，结果记录学生信息更新为 2026001/张三、2026002/李晓明，absent 剩余 `[2026003]`。
  - 重新跑 OMR 后，两卷学生信息仍保持名册关联；随后重命名当前名册为“高一数学名册”；再导入 `roster-extra.xlsx`（2 人：赵六/钱七），名册库 2 份、当前切换为新名册、学生解析正确；`PAGE_ERRORS []`。
  - 证据：`native-cache/e2e-roster.log`、`e2e-roster-preview.png`、`e2e-roster-applied.png`、`e2e-roster-xlsx.png`、`roster-sample.csv`、`roster-extra.xlsx`。
  - 回归：对齐 E2E 重跑通过（倾斜卡基线 6/30 → 对齐后 24/30，错 2/7/15，`PAGE_ERRORS []`）；类型检查、构建、19 文件/80 单元测试、`sync-wenyan-core --check`（27 文件）通过。
- 已知限制：
  - `applyRoster` 不是事务：逐卷写链接并 `saveFinalResult`；若中途失败可能留下部分已关联。
  - 名册关联优先于复核页手动改名：预览与重跑以链接为准；如老师手动改学生信息，需要重新在名册页保存关联（或后续加“解除关联”）。
  - 目前没有独立的全局“名册库”页面；名册库管理入口在工作台「名册」标签，数据本身全局共享。

## 旁批与半阅态设计提示

- `public/annotator.js` 需确认其纯算法接口后再决定放主进程还是渲染层；旁批 edits 应保存到 SQLite 并进入结果/导出。

## 阶段 3 任务清单

- [x] 题号自动识别（qid-context + omr_qid 路由 + Canvas 题号区 + 确认/添加题目）
- [x] OMR 配置、涂卡采样、机读区、结果落库与主/客观题合并
- [x] OMR 模板对齐（align.js：全局空白模板、阈值/仿射透视、降级、结果标记）
- [x] OMR 手写答案表（omr-handwrite.js + omr_qid 路由 + 手写模式）
- [x] OMR 选项框自动定位（omr-locate.js + locatedBoxes 持久化 + 蓝框叠加 + 网格回退）
- [x] OMR 多区域/多页布局（多机读块、题号按块累加、逐块采样/定位/对齐、块编辑 UI）
- [x] 名册库（roster.js 沙箱 + CSV/XLSX 导入/存储/匹配/自动采纳/关联保存）
- [x] 半阅态与仅补判分（reuseItems 复用抄录、失败保留抄录、候选检测）
- [x] 旁批 edits / 人工校正（修正作答、判定状态、改分备注、识别原文对照、Excel 明细表）
- [x] PreviewDisplayOptions SQLite 迁移（旧 localStorage 一次性迁移、项目设置保存不重置、刷新恢复）
- [x] OMR 逐题高级规则（每题 maxSelect/correctPoint/wrongPoint 覆盖、恢复默认、持久化、判分验证）
- [ ] 阶段 4：ECharts 学情分析、NSIS 安装包验收
