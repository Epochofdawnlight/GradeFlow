# 第三轮：评分细则 Chatbot 主界面 + 手动网格 / 批量分值 + 去掉知识点 + 全局设置（2026-12-16）

> 后续第四轮（用户反馈：手动网格放大/去默认值、chatbot agent 自动应用、供应商去格式、侧栏折叠、去说明书化）见 `docs/superpowers/plans/2026-12-16-round4-agent-sidebar-refinement.md` 与 `.superpowers/sdd/2026-12-16-round4-agent-sidebar/progress.md`；最新安装包以第四轮 0.3.2 为准。

状态：**已按用户确认的方案完成实施与验收（2026-12-16）**。用户确认原话：“可以，动手吧，按这个改。主界面增加一个界面，全局设置，可以像文砚判一样自定义外观、加入口径统计、以及流程说明”；并明确：“chatbot 应该是绝对的主题，就是一个 chatbot 界面，你原本作为主体的评分细则则应该成为副栏……主次知识点请删掉，不需要。”

实施记录、验证证据、限制见 `.superpowers/sdd/2026-12-16-global-settings-and-rubric-workspace/progress.md`。

## 一、改动摘要

### 1. 评分细则：chatbot 主栏 + 评分细则副栏
- 「评分细则」tab 改为定高两栏：左侧 chatbot 主栏（`RubricChatPanel`，占约 2/3，填满高度、内部滚动、输入固定底部）；右侧副栏（约 380px，可收起/展开）含 `评分细则` / `上下文设置` 二级 tab 与 `保存配置` / `AI 生成细则`。
- 副栏 `上下文设置` 收 考试与学情、参考答案原文（含“从题目图片生成参考答案…”）、材料映射；`评分细则` 按题展示/编辑标准答案与评分细则。
- 讨论建议卡“应用到第 X 题”：写回草稿 → 自动保存 → 切到副栏评分细则 → 滚动并高亮该题（7 秒淡出）→ 提示“已更新右侧评分细则并自动保存（第 X 题），已定位高亮”；保存失败保留草稿并提示。
- `ExamConfigEditor` 支持 `section: 'all'|'context'|'rubric'`、`compact`、`highlightQid`，题目卡 `data-qid`/`.is-highlighted`。
- 1480×960 实测 chat 657×594、side 380×594；收起副栏后 chat 1053 宽；窄宽（≤1240）副栏 280–310px，无横向溢出。

### 2. 手动网格显性化 + 自动定位按块
- 后端：`WenyanOmrBlock` 支持逐块 `labelRatio/topSkip/bottomSkip/gapRatio`；`WenyanOmrLayout.gapRatio`（默认 0.03）；采样按每块生效布局（覆盖→全局→默认）；`rowsPerColumn` 仅兼容、不再手填/参与采样；`locateOmrBoxes` 支持 `blockIndex` 单块重定位并保留其它块定位框；异形/手写明确拒绝或跳过。
- UI：`utils/omrGrid.ts`（公式与 core/后端一致，含异形 `[5,5,5,1]` 的 q36 位于第 4 列第 1 行）；新 `OmrGridTuneModal`（整页底图、手动网格/定位框切换、题号区宽度/上留空/下留空/选项间距、实时预览、列×行派生、恢复默认/保存到本块）；`RegionCanvas` 叠加手动网格/定位框/块范围 + “显示手动网格”开关；块行定位状态 tag 与 `预览 / 调格`、`重新定位本块`、`清除本块定位`；自动定位改为可选辅助并按块说明回退。
- 机读卡块行状态：`定位 80/80 · 用定位框`、`定位 0/64 · 用手动网格`、`异形 · 手动网格`、`手写 · 视觉识别`。

### 3. 客观题批量分值
- OmrConfigEditor 顶部“批量设置”：新增题默认分值/默认判分方式；题号范围（默认全部）+ 分值 + 判分方式 `应用到范围`；`全部统一为 N 分` 快捷；非法范围不应用；总题数增加沿用默认值；逐题与 `ruleOverrides` 保留。
- `defaultScore/defaultMode` 持久化（DB `default_score/default_mode` + ensureColumn 兼容旧库）。

### 4. 去掉主/次知识点与薄弱知识点
- 题目编辑删主/次知识点；统计页删 AI 标注、薄弱知识点图/列表/空态/口径与样式；后端删 `generateKnowledgeTags` 与知识点聚合；API 不再返回 `knowledge/hasKnowledge`；旧 DB 字段与历史用量标签保留但不读/不展示。
- 统计页只读展示全局口径 + “去全局设置调整”；仅保留 总分分布、班级对比、逐题得分率三张图。

### 5. 全局设置（新主界面）
- `/settings` 真页面（原重定向 `/models` 取消）；侧栏 `项目 / 模型中心 / 全局设置`；顶栏标题“全局设置”。
- 四页：`接口`（只读 4 角色绑定、本地网关、供应商/模型/项目概况 + 跳转模型中心/用量/项目）、`外观`（5 套主题色、圆角标准/圆润、背景柔和渐变/纯白简洁、动效标准/减弱；选择即预览、保存持久化、离开回滚未保存预览、恢复默认自动保存）、`统计口径`（全局及格线/优秀线，默认 60/85，0–100 且及格<优秀；保存全局生效）、`流程说明`（推荐流程、框选套用、客观题/异形机读/手动网格/批量分值、评分细则讨论、模型费用、常见问题）。
- 新表 `app_settings` + `appSettingsService` + `app.getSettings/saveSettings`；`utils/appearance.ts` 写 CSS 变量与 `data-accent/radius/surface/motion`；`App.vue` 主题色驱动 Naive；`global.css` 变量与 data-attr 规则；13 个组件 teal 硬编码替换为变量；统计图表读 `--accent*` 变量并监听 `neuromark:appearance-changed` 重绘。
- `getAnalytics` 读全局口径；旧项目级 analytics 字段忽略；`ProjectAnalyticsPanel` 删除阈值输入与保存。

### 6. 清理
- `CreateProjectModal` 移除扫描裕度/跳过扫描/扫描后处理 UI；项目卡片移除“已扫描”指标；用量页文案去掉“知识点”；版本升 `0.3.1`。

## 二、验收结果
- 类型/构建：`tsc -p tsconfig.node.json` 0 error、`vue-tsc -p tsconfig.json` 0 error、`electron-vite build` 成功。
- 单测：19 文件 / 164 项通过（新增 `app-settings` 8、`omr-grid` 20；`rubric-chat` 35 保持）。
- E2E：`e2e-settings`、`e2e-analytics`、`e2e-workflow-api`、`e2e-workflow-ui`、`e2e-consolidation`、`e2e-omr-multi` 全通过；解包版与安装版 `e2e-packaged-smoke` 均通过（0.3.1；导航 3 项、无知识点、2 图、只读口径、全局设置 4 tabs、用量、`PAGE_ERRORS []`）。
- 安装包：`release/NeuroMark-0.3.1-windows-x64-setup.exe`，253.48 MB，SHA256 `C022D7D2B633321B5CB9FD158603205CFCD7C278B8951F59BBD9EBAF5E78B1FC`；安装版 exe 版本 0.3.1 / ProductName NeuroMark / 旧 M 标图标；`/S /D=...install-test` 安装后 smoke 通过。
- 证据清单与限制见 `.superpowers/sdd/2026-12-16-global-settings-and-rubric-workspace/progress.md`。

## 三、已知限制
- 安装包未签名；本环境默认 `%LOCALAPPDATA%\Programs` 的 0.3.0 旧安装未被静默升级（安全警告/旧卸载链路限制），需手动运行新安装包并在安全警告中点击“运行”；`install-test` 已验收并清理。
- 单块“重新定位本块”成功路径未单独跑真实模型（验证了异形拒绝、块状态与全局定位/异形 72/72）；手写答案表真实识别本轮未重跑。
- 旧字段兼容保留：`knowledgePoints`、项目级旧口径、`rowsPerColumn`、align 字段不读/不生效；历史 `wenyan-knowledge` 用量标签保留。
