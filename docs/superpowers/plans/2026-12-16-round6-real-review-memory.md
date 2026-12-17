# 第六轮：真实项目复核修复 + 选择题批阅内嵌/标签 + 8 步重构 + 提示词管理（2026-12-16）

> 用户第六轮反馈：
> 1. OMR 分区标签随缩放变大盖住真卡第 1–3 题；希望标签随缩放调整/可隐藏区域；选择题批阅不应像新窗口；旧“框选与批阅”去掉客观题画区；流程改为 项目设置→名册识别→选择题批阅→主观题框选→评分细则→抽样试阅→结果复核→统计与导出（栏目同步改名）。
> 2. 结果复核“什么都看不见”。
> 3. 全局设置加“提示词管理”：老师个人阅卷习惯的长期记忆（Markdown），作为每次模型阅卷的可复用前缀；同页 chatbot 管理长期记忆。
> 4. 以后测试使用用户真实项目的答题卡。

## 根因与方案摘要

### 图二：结果复核空白（真实 40 份卷复现）
- 根因：`.workbench-page` 是 `.page-stack` grid；`.workbench-tabs` 为 grid item 默认 `min-width:auto`，40 个答卷 chips 的 min-content 把 tabs / `.review-panel` / `.review-workspace` 撑到 **10,764px**；原卡视口 10,734px、图居中到 x≈5,220、侧栏在 x≈6,947/下方；`.shell-content overflow-x:hidden` 裁掉溢出，屏幕只见薄荷色视口背景。图实际已加载（3293×2344、8 区域 + 8 OMR 块）。
- 修复：① 答卷选择改原生下拉（`第 N/40 份 · paperCode · 已批阅 X 分 · 错 Y 题`）+ `‹ 上一份` / `下一份 ›` + `第 N/40 份`；② `.review-panel` `container-type:inline-size` + 全链 `min-width:0; max-width:100%` + 长文本 `overflow-wrap:anywhere`；Workbench/global `.page-stack > *` 与 tabs/pane 链 min-width 0；③ 断点 1180→900（1052@2x 仍两栏）；④ 原卡列 sticky 钉在顶栏下，进入结果复核自动滚到面板；⑤ 矮窗口原卡高度自适应；真实 8 个紧凑 OMR 块用紧凑题号、右缘题框标签贴右向左展开。
- 验证：真实 40 份 fixture，1467/1052@2x/820 三视口无溢出；原卡 665/365、侧栏 360/310；图在视口内；切卷/上一份/下一份/区域↔题卡正常。

### 图一：选择题批阅
- **内嵌**：去掉全屏 Teleport/fixed 覆盖/返回工作台/自动弹层；`选择题批阅` 页签内直接渲染 `<OmrWorkspace>`（侧栏、顶栏、页签保留；整页自然滚动）。
- **标签**：真实 8 块上下/左右间隙仅 2–5px，没有长标签空间 → 题面上不放长文字；每块细边框 + 18px 序号徽标（`scale(1/zoom)` 恒 18px，块外上方/下方自动避让其他块）；选中 2px 高亮；完整信息在画布上方 `当前分区：填涂区 1 · 第 1–5 题 · 4 选项 · 手动网格`、左栏、title；`分区`/`采样框` 开关 + `H` 一键全隐；隐藏后左栏选块/题卡改判仍可用。1x/2x 实测徽标与任何采样框/块交叠 0。
- **画区归属**：旧“框选与批阅”拆分——`名册识别` = 名册 + 身份区（画框/识别/匹配/批量/套用）；`主观题框选` = 题号区 + 主观题区（移除 客观题区、OMR 块绘制/新增块/套用/参数条）；`选择题批阅` = 全部客观题分区/定位/识别/复核改判。
- **8 步**：项目设置 → 名册识别 → 选择题批阅 → 主观题框选 → 评分细则 → 抽样试阅 → 结果复核 → 统计与导出；删除顶部 5 步条；默认落点名册识别；全局设置流程说明同步。
- 验证：真实 8 块/144 采样；1x/2x 标签审计；隐藏开关；真实卡识别结果与真实存储一致；OMR 改判同步最终成绩；tabs/身份区/主观题工具断言。

### 提示词管理（长期阅卷记忆）
- 存储：`app_settings` key=`prompt-memory`（docs + messages；不碰 global）。Markdown 文档标题 1–80、正文 ≤20000、≤30 篇；消息最近 40；历史 12。
- API：`app.getPromptMemory / savePromptMemoryDocument / deletePromptMemoryDocument / clearPromptMemoryMessages / sendPromptMemoryChat`。
- 记忆助手：`rubric_assistant` 角色；读当前文档 JSON + 历史，输出 `{reply, operations}`；后端宽松解析并**自动应用** create/update/delete（create 缺省启用；update 保留；仅明确要求才删除）；落 user+assistant；失败不落库。
- 可复用前缀：仅启用且非空文档、createdAt 稳定排序；`【教师长期阅卷习惯 · 长期记忆（长期有效，Markdown 文档）】…【长期记忆结束】`，放在 system prompt 最前（保持前缀缓存布局）。
- 注入：批阅（`grading.memoryPrefix` → analyzeSheet 4 站点：单次 joint/判分分组/复评/扣分；job 日志 `已注入长期阅卷记忆（可复用前缀，N 篇）`）；细则讨论（system 最前）；参考答案生成（ANSWER prompt 前）。不含 OCR/视觉/OMR/题号、generateRubrics、advice、知识点、记忆助手自身。
- UI：全局设置 tabs `接口 / 外观 / 统计口径 / 提示词 / 流程说明`（`?tab=prompt`）；文档列表/新建/导入 .md/两步删除/启用即时保存；Markdown 编辑/预览（MarkdownRenderer）；`查看前缀` 只读预览；右侧长期记忆助手（建议/输入/发送/清空/自动应用摘要/错误保留输入）。
- 验证：真实 qwen4 记忆助手合并更新文档；前缀预览；细则助手按长期记忆回答；真实卡批阅日志 1 篇；设置页真实 IPC 冒烟 26 项 + mock 72 项。

## 验证与打包

- 单测 21 文件 / 216 项（`prompt-memory` 44、`rubric-chat` 39、core-bridge 5）；tsc/vue-tsc 0；`electron-vite build` 成功。
- E2E：`e2e-round6-real`（真实 40 份项目：8 步/身份拆分/内嵌 OMR/标签/隐藏/真实识别/改判/复核 3 视口）、`e2e-round6-trial-real`（真实卡试阅+真实历史细则+助手引用试阅/自动改/重试/复核）、`e2e-round6-memory`（提示词页+记忆助手+细则讨论+真实批阅日志）、`e2e-round6-analytics-real`（真实 40 份学情+全局阈值重算）；回归 `e2e-settings`（5 tabs、新流程说明）、`e2e-consolidation`（8 tabs）、`e2e-round4`；打包 unpacked/installed smoke 均通过。
- 真实 fixture：`native-cache/real-fixture`（40 份真实卷/40 结果/8 OMR 块/360 regions）+ `native-cache/real-cards`。
- 0.3.4 安装包：`NeuroMark-0.3.4-windows-x64-setup.exe`（253.52 MB，SHA256 `AACE2FDD224D41CDB614DACC0E0C4FCFD1B0DEFA4F350F57BDBC7C5334363FCA`）；自定义目录安装 0.3.4、ProductName/图标正常。
- 旧合成卡 E2E（workflow-ui/analytics/omr-zone/trial-review/omr-multi）退役，由真实卡 E2E 取代（详见 progress）。

## 已知限制

- 前缀不截断；记忆助手 maxTokens 3000 合并超长文档可能截断；同名文档 applied 只带标题；未保存草稿切走会丢；applied 仅当次会话显示。
- 复核 1052 侧栏宽度取决于侧栏展开状态；初始自动滚到复核面板；紧凑 OMR 题号仅 `1–5` 等（完整在 title/data-range）。
- OMR 分区仍需框选（默认 5 题/1 栏/4 选项）；改判后改答案键需重识别；重识别覆盖人工改判；隐藏分区一并隐藏采样框。
- 安装包未签名；默认目录静默升级仍不可靠，需手动运行安装包并点「运行」。
- `packages/wenyan-core/src/prompts.js`、`pipeline.js` 有意偏离上游；不要无 `--check` 运行 `sync-wenyan-core.mjs`。

详细记录与证据见 `.superpowers/sdd/2026-12-16-round6-real-review-memory/progress.md`。
