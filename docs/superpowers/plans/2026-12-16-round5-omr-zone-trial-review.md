# 第五轮：选择题批阅专区 + 复核原卷 + 抽样试阅（2026-12-16）

> 用户第五轮反馈（原文要点）：
> 1. 填涂式机读卡识别几乎不可用；像文砚判一样把选择题批阅做成专区，参考其布局查看分区、细致调整；机读复核也放专区。
> 2. 主观题阅卷后复核看不到答题卡原图；必须在版面最大最主要位置显示原卡。
> 3. 正式阅卷前加“抽样试阅”，根据试阅结果与 chatbot 沟通修改细则；试阅显示与复核一致。

## 1. 选择题批阅专区（OMR Zone）

### 入口与布局
- 工作台页签 **选择题批阅**（原“机读卡”）；点击页签自动打开全屏 `.omr-zone`；`← 返回工作台` 关闭并回到“框选与批阅”；页签内保留 launcher 与入口按钮。
- 参照文砚判“选择题批改”：
  - 顶栏：返回、标题、`填涂框 / 手写表格`、答卷选择（`第 N 份 · paperCode`）、`+ 新增分区`、`删除选中`、`清除全部区域`、`开始识别并批改`、`批改全部`、保存状态、缩放 `− / 100% / + / 适应`。
  - 左栏：分区列表（`填涂区 N（第 a-b 题·c 选项）`）；选中块设置（题数/栏数/每列题量/选项数/作答方式/`调格`）；`自动定位选中/全部`；题量与答案键；统一分值/判分方式 + 逐题分值与判分方式。
  - 中间大图：整页答题卡 contain；1–4x 缩放（Ctrl+滚轮/按钮）、放大后拖动平移、适应复位；分区框带题号区间标签；**所有填涂块绘制采样框**（`locatedBoxes` 完整时用视觉定位框，否则 `computeOmrManualCells` 手动网格；3×5 题×4 项 = 60 个 `.omr-zone-sample`）；选中块加深；手写块不画采样框；多页切页。
  - `+ 新增分区`：在图片上拖拽框选 → 小窗确认题数/栏数/每列题量/选项数/作答方式；默认题数 `max(1, min(5, 剩余未分配))`、栏数 1、选项数当前值；这正是常见“每块 5 题×4 选项 / 8 块”答题卡的最快路径；加完自动保存。
  - 底部识别结果：题卡（题号 + 识别答案 + 得分/满分；颜色区分对/错/未认到/需留意/人工改判）；筛选 `全部 / 错题 / 需留意`；汇总 `得分 X/Y · 答对 · 答错 · 需留意 · 人工改判`；点击题卡出现改判条（A–H 按当前选项数；单选点选替换、多选切换、`未作答`）。
- 自动保存：配置变更防抖 650ms；定位/识别/改判/返回前 flush；`.omr-zone-save-state` 显示 `已保存/保存中…/有未保存修改/保存失败`。
- 识别：`开始识别并批改` 调 `startGrading(projectId, { paperIds:[当前卷], omrOnly:true })`；`批改全部` 跑全部答卷的 `omrOnly`；每 600ms 轮询 `getState` 的 `activeJob/recentJobs`；结束后刷新 state 与项目详情；失败显示 `.omr-zone-error`。

### 后端
- `startGrading` 新增 `omrOnly?: boolean`：只跑机读（填涂/手写），**不调用主观题模型**；保留已有主观题分数（`readExistingSubjectiveModel`）；`subjectiveRequested=false`，不要求模型角色绑定；仍走同一 job/进度/日志/取消。
- 新增 `wenyan:review-omr-answer` → `reviewOmrAnswer(projectId,{paperId,qid,answer})`：
  - 校验答卷/题号/字母（按选项数 A–H）与留空；
  - 用 `core.omr.scoreChoice` 按当前规则（single/partial/exact，含 maxSelect/correctPoint/wrongPoint）重算该题；
  - 更新 `wenyan_omr_results.raw_json` 中 `studentAnswer/score/status/edited/teacherNote/needsAttention=false/reason`，重算整卷 `total/fullScore/counts/wrong`；同步 `model_result_json`（`edited/teacherNote`）；
  - 若已有最终成绩：替换 `机读第 N 题` 行（分数/答案/状态/人工校正/原因），重算 `totalScore` 并 `saveFinalResult`；无最终成绩则用 OMR model 新建；返回完整 `state`。
  - 规则：改判后再改答案键不会改变已识别题的标准（`standard` 取识别结果快照）；重新识别会覆盖人工改判（已知限制）。
- 读接口/校验：`wenyan.ts` `startGradingSchema.omrOnly`、`reviewOmrAnswerSchema`、`review-omr-answer` handler；`preload`/`contracts`/store 类型同步。

## 2. 复核原卷（大图原卡 + 评分侧栏）

- 新建 `OriginalCardViewer.vue`：
  - 原卡 contain 大图（`originalPath` 优先，`toImageSrc`）；多页 tabs；缩放 1–4x（`缩小原卷/放大原卷/适应窗口`，Ctrl+滚轮/拖动平移；`data-zoom/data-pan-x/y`）。
  - 叠加题目区域 `.q-region[data-qid]`（题号 + 得分徽标；正确/错误/需留意/已改色；选中高亮；点击选中）；OMR 块 `.omr-block` 淡色框 + `机读 a–b 题`；无图/失败空态。
  - `selectedQid` 变化自动切到对应页；点击区域 → 右侧题卡滚动并选中；点击题卡 → 原卷高亮。
- `ResultReviewPanel.vue`：
  - 新增 props `regions`、`omrBlocks`、`mode: 'review' | 'trial'`；保留全部既有能力（学生信息、逐题改分/旁批/校正/备注、分项、判据、保存复核、导出 Excel/JSON、仅补判分、打开导出、空态/错误）。
  - 布局：顶部标题+操作；答卷选择改为顶部横向 chips（`.paper-item`）；主体 `.review-workspace` 两栏：左原卡（`.review-original`，桌面约 60% 宽、≥600px 高）右评分侧栏（`.review-side`）；≤1180 上下堆叠；原卡列 sticky（`top` 约 88px），向下看长评分列表时原卡保持可见。
  - `mode='trial'`：标题 `抽样试阅`，隐藏导出/仅补判分/打开导出；保留保存复核与全部评分交互；显示与复核一致。
- 工作台：`结果复核` 页签传 `:regions="wenyan.state?.regions"`、`:omr-blocks="wenyan.state?.omr.regions"`，并加 `display-directive="if"`（切走卸载，避免与试阅/隐藏页签重复 DOM）。

## 3. 抽样试阅（正式批阅前）

- 新工作台页签 **抽样试阅**（`display-directive="if"`，位于“评分细则”与“选择题批阅”之间）。
- `TrialReviewPanel.vue`：
  - 顶部试阅条：标题 `抽样试阅` + 短说明；`试阅份数`（默认 `min(3, 答卷数)`）；`重新抽样`（默认均匀抽样，重抽随机避开已有样本）；样本 chips（`第 N 份 · paperCode · 状态/得分`）；`开始试阅/重新试阅`；试阅中 `取消`；`正式批阅全部`；`和细则助手讨论`。
  - 试阅：`startGrading(projectId,{paperIds: samplePaperIds})`（只批样卷，含机读与主观）；轮询 `getState` 直到完成；显示进度/失败/取消；结束后重拉 `projects.getDetail` + `getState` 并 `emit('updated')`。
  - 主体复用 `ResultReviewPanel mode="trial"`，只传样本 papers/results/raw/omr + 全项目 regions/omrBlocks：原卡大图、区域叠加、逐题评分侧栏、区域↔题卡联动、保存复核，与复核完全一致；上方无结果时引导“开始试阅”。
  - 讨论抽屉：固定右侧 `.trial-chat-drawer`（约 420px），内嵌 `RubricChatPanel`，传 `:sample-paper-ids="samplePaperIds"`；短提示“试阅结果已带入对话；应用后的修改已保存，可重新试阅验证。”；`apply-suggestions` 交给工作台现有 `handleApplyRubricSuggestions`（自动应用 + 自动保存 + 高亮）；`重新试阅` 重跑样本；`正式批阅全部` → `handleStartGrading`（全部答卷）；切回“结果复核”可看正式结果。
- 后端试阅上下文：
  - `sendRubricChat(projectId,{message, samplePaperIds?})`；`wenyanService.buildTrialReviewSummary` 读取样本最终成绩，输出每份 `总分 X/Y` + 逐题 `得分/满分｜作答（≤100字）｜问题（issues/教师备注/已人工改判）｜依据（≤140字）`；最多 8 份、约 6500 字；注入 `rubricChat` system prompt 的【抽样试阅结果（正式批阅前的试阅，不是最终成绩）】；自动执行规则新增“先诊断试阅中的误判/过严过松/步骤分不清/边界未约定，再改标准答案或细则；修改自动应用，可重新试阅验证”。
  - `RubricChatPanel` 新增 `samplePaperIds?: string[]`，非空时随消息发送；`contracts`/`rubricChatSendSchema` 同步。

## 4. 验证

- 单测：`rubric-chat.test.ts` 新增“抽样试阅结果注入 system prompt；未附带时给出占位”（36 项）；`local-gateway`、`omr-grid` 等纯函数通过。
- 新 E2E：
  - `e2e-omr-zone.cjs`：真实卡 `omr-sample-filled.png` 上拖拽 3 块（各 5 题/1 栏/4 选项，默认 5/1/4），60 个采样框，保存块坐标；`开始识别并批改` → 24/30；错题筛选 `[2,7,15]`；改判 Q2 C→B → 26/30（OMR 原始 + 最终成绩同步）；返回工作台 → 复核页原卡 + 3 个机读块 + Q2 已人工校正。
  - `e2e-trial-review.cjs`：2 份答卷 × 2 主观题；抽样 2 份；试阅后原卡 649×628 vs 侧栏 377；区域/题卡联动；聊天上下文被模型实际引用（回复 16/17 各 0 分、无意义字符）；自动应用 q16/q17、0 按钮、`✓ 已自动应用`；重新试阅；结果复核原卡/区域/缩放；`PAGE_ERRORS []`。
  - `e2e-round5-api.cjs`：`omrOnly` 只出 15 机读行、不判主观、24/30；改判 → OMR 26 + 最终 26；留空 → 0；非法题号/字母拒绝。
  - `e2e-round5-locate.cjs`：2 页 2 块视觉自动定位 60/60；`omrOnly` 日志两块均“使用视觉定位的选项框采样”；24/30；Q2 C / Q7 A / Q15 B。
- 回归：`e2e-workflow-ui`（tabs 8 项、OMR 专区入口、agent 自动应用 16/17、qid 批量）、`e2e-analytics`（OMR 经 header 开始批阅 → 24 + 主观注入 27）、`e2e-consolidation`（8 tabs、模型/用量/设置）、`e2e-round4`、`e2e-settings`、`e2e-packaged-smoke`(unpacked/installed)。
- 版本 **0.3.3**；打包/安装/冒烟记录见 `.superpowers/sdd/2026-12-16-round5-omr-zone-trial-review/progress.md`。

## 5. 已知限制

- 分区仍需框选（未做空白模板自动对齐/全自动分区发现）；优势是默认 5 题/1 栏、可视化采样框、视觉自动定位、就地改判；识别精度仍取决于块区域/栏数/选项数与采样框是否套准。
- 改判后再改答案键不回溯已识别标准；重新识别会覆盖人工改判（改判前请确认区域/答案键；改判后不要再点识别，除非接受重来）。
- 模板对齐（空白卡）与扫描预处理仍不在本轮范围。
- 试阅样本默认均匀抽样/重抽随机；未支持手动勾选某几份（可用重抽）。
- 试阅聊天抽屉覆盖右侧部分原卡（打开时）；关闭后恢复完整视图；原卡在滚动时 sticky 保持可见。
- 安装包未签名；本机默认安装目录旧版 0.3.0 静默升级仍失败，需手动运行新安装包并在安全警告点“运行”。
