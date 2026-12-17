# 第九轮：阅流（GradeFlow）品牌升级 + 批量 PDF 分卷导入 + 导航/位置记忆 + 项目级设置（2026-12-16 晚）

用户需求（第八轮后）：
1. 答题卡输入多形态落地：一张图片=一个学生（现状）；文印室扫描 PDF（一个班/年级一个或多个 PDF，>100 人拆多个 PDF）；答题卡可多页（每份固定页数，姓名在第一页，单面扫描）；**学生连续**与**按页先扫（先所有第 1 页再第 2 页…）两种页序都要支持**。
2. 导入答卷后可手动删除部分答卷（支持勾选批量删除）。
3. 顶级菜单：`流程说明` 放第一位；`项目` → `阅卷项目`；流程说明增加“先到模型中心配置 API”。
4. 模型中心：实时监控提到二级菜单首位（`实时监控 / 模型与预设 / 用量与费用`，默认实时监控）。
5. 切换顶级菜单记住上次位置：如 阅卷项目-抽样试阅 → 模型中心-实时监控 → 阅卷项目 回到上次项目/页签/答卷（必要时含所选答卷/页）。
6. 评分细则的“上下文设置”拆成各小项（考试与学情 / 参考答案原文 / 材料映射）放到「项目设置」；评分细则副栏只保留题目与细则。
7. 全局设置「统计口径」移到「项目设置」，每个项目单独设置；全局设置页签改为 `接口 / 外观 / 提示词 / 关于本程序`。
8. 品牌：整程序改名 **阅流（GradeFlow）**，使用用户提供的新 logo；去掉程序里原有「文砚判」「NeuroMark」文案（关于页致谢除外）；全局设置新增「关于本程序」：致谢 NeuroMark 与文砚判 + GitHub 链接、当前版本（沿用 NeuroMark 版本序列 0.3.7）、检查更新接口（GitHub Release + 国内镜像，链接后续添加）、提交反馈接口（链接后续添加）。
9. 继续以真实项目/真实卡验证；交付 0.3.7 安装包与文档。

## 设计摘要

### A. 批量扫描导入（多页 / 多 PDF）
- 后端新增 `previewImport` / `commitImport`（新 `src/main/services/batchImportService.ts` + `ipc/projects.ts`；纯分卷规划可单测）：
  * 输入：`filePaths`（PDF/图片）+ `pagesPerPaper`（固定每份页数）+ `order`（`student-major` 学生连续 / `page-major` 按页先扫）+ `scope`（`per-file` 每个 PDF 独立分卷 / `combined` 全部合并为一个页流）。
  * 分卷：`student-major` 连续 N 页一组；`page-major` 总页数 P、学生数 M=P/N，学生 i = 第 i、M+i、2M+i… 页；P%N≠0 给出 warning、`canCommit=false`（页面仍可预览）。`scope=per-file` 对每个 PDF 独立分卷（一个 PDF 一批学生）；`combined` 将所有 PDF 按文件名排序后拼接再分卷。
  * 预览：源列表、页标签（`文件名 · 第 N 页`）、分组（paperCode、页引用）、warning、summary；不落盘。
  * 提交：按预览分组渲染/落盘为 `Paper` 目录（多页 `originalPages`，`pageIndex` 顺序即组内顺序）；PDF 页用 `pdf-to-img`（2.5x PNG）渲染到暂存目录再按组拷贝；图片直接拷贝；paperCode 自动唯一（`批次-001` / `源名-01`），同 code 追加/去重；返回 addedPaperCount/PageCount/paperCodes。
  * 删除：复用 `projects.removePaper`（服务已清理目录/区域/结果）；UI 管理弹窗多选批量删除。
- 前端：`ImportEntitiesModal.vue`：
  * `导入答卷` 按钮打开；选择文件（`app.selectImages()`，E2E 下用 `NEUROMARK_E2E_SELECT_FILES`）；模式：`每个文件一份卷（单图 / 逐生 PDF）` / `批量扫描分卷`；批量选项：每份页数、扫描页序（学生连续 / 按页先扫）、多个 PDF（分别分卷 / 合并后分卷）；`预览分卷` → 分组卡片（序号、页数、每页来源标签、warning）；`确认导入` → commit；成功 emit `imported`（父组件刷新/自动套用区域）。
  * `PaperManagerModal.vue`：列出当前全部答卷（序号、paperCode、页数、结果/区域摘要），支持全选/多选、确认删除；emit `deleted`；父组件刷新并维持选中。
  * Workbench 集成：`导入答卷` 打开导入弹窗；`管理答卷` 打开管理弹窗；导入后沿用原自动套用区域逻辑；删除后刷新并重新选卷。
- 命名：批量导入 `paperCode` 自动生成；身份仍由姓名在首页的身份区读取；阅卷助手/材料等不变。

### B. 导航 / 位置记忆 / 设置重构
- 顶级导航顺序：`流程说明 / 阅卷项目 / 模型中心 / 全局设置`；`阅卷项目` 图标/链接：
  * 当前在阅卷项目/工作台区域时点击 → 项目列表 `/projects`；在其他顶级区域点击 → 上次的阅卷项目位置（工作台含 `?tab=` 与所选答卷；无则 `/projects`）。
  * 模型中心/全局设置同理：从别处点回 → 上次的 tab（`?tab=`）；无则默认（模型中心默认实时监控；全局设置默认接口）。
- `utils/lastLocation.ts`（root 已建）：router.afterEach 记录各区域 fullPath；NavSidebar 使用。
- Workbench：`activeTab` 与 `route.query.tab` 同步（`settings/roster/omr/workspace/config/trial/results/analytics`），进入时按 query 恢复（默认 roster）；所选答卷/页持久化（sessionStorage），回来恢复；`阅卷助手` 快捷入口等不变。
- 模型中心：页签顺序 `实时监控 / 模型与预设 / 用量与费用`；无 `?tab=` 默认 `monitor`；`?tab=models|usage|monitor` 同步；监控 pane 仅激活时挂载；`添加供应商` 仅在模型与预设页签。
- 全局设置：`接口 / 外观 / 提示词 / 关于本程序`；`?tab=about`；无/非法默认 `接口`；旧 `?tab=analytics`/`?tab=workflow` 处理（workflow → /workflow；analytics → interface）。
- 抽样试阅/结果复核：选中答卷按 project+mode 持久化（sessionStorage），回来恢复（样本变化时校验存在）。
- 项目设置 Tab：`ProjectSettingsPanel`（项目名/并发/删除）+ 独立卡片：考试与学情、参考答案原文、材料映射（复用 ExamConfigEditor 新分节 `exam/reference/materials`，各带保存配置入口/统一保存按钮）+ 项目统计口径（AnalyticsSettingsPanel 改造为按项目）；材料非法仍阻止保存。
- 评分细则副栏：去掉「上下文设置」；只保留「题目与细则」；`ExamConfigEditor section="rubric"`；`AI 生成细则` 等不变。
- 统计口径：`wenyanService.getAnalytics` 改用 `project.settings.analytics`（默认 0.6/0.85）；`ProjectAnalyticsPanel` 只读展示项目口径，提示「去项目设置调整」并可跳转；`AnalyticsSettingsPanel` 按项目保存到 `ProjectSettings.analytics`（保留校验/UI，scope chip 改 `本项目`）；全局设置不再有统计口径；`AppAnalyticsSettings` 全局字段保留兼容但 UI 不再使用。

### C. 品牌：阅流（GradeFlow）
- 资产：用户提供的 logo（蓝白文件+波浪+对勾）生成 `src/renderer/src/assets/logo.png`、`build/icons/*`（512/256/128/64/48/32/24/16 + @2x）与 `icon.ico`；`build/icons/source-logo.png` 留档；Brand 组件/侧栏/关于页/登录前页面用新 logo。
- 包/构建：`package.json name: gradeflow-client`、`description`、版本 0.3.7；`electron-builder.yml` productName `阅流`、appId `cn.bit-helper.gradeflow`、artifactName `阅流-${version}-windows-${arch}-setup.${ext}`（mac/linux 同步）；`afterPack.cjs` 嵌入 阅流/GradeFlow 图标与版本信息；`mainWindow` 标题 `阅流 GradeFlow`；`app.setName('阅流')`、AppUserModelId `cn.bit-helper.gradeflow`；userData：老用户已有 `%APPDATA%/NeuroMark/neuromark.db` 则继续用旧目录（数据不丢），新用户 `%APPDATA%/阅流`；默认项目目录 `文档/阅流项目`；内部 DB/环境变量/`window.neuromark` API 名保持兼容。
- 文案：用户可见「文砚判」「NeuroMark」全部改为「阅流」/「GradeFlow」（品牌名、窗口标题、侧栏、工作台头部/空态、聊天与提示词、用量来源标签 `阅流 · 主判分` 等、导出 creator、流程说明、设置、页面标题、安装包）；**关于本程序**保留对 NeuroMark 与文砚判的致谢及 GitHub 链接 `https://github.com/BobH233/NeuroMark`；内部标识（wenyan 文件名/类型、`window.neuromark`、DB、环境变量）不改。
- 关于本程序（`AboutPanel.vue`）：新 logo、`阅流`/`GradeFlow`、版本号（`app.getVersion()`）、致谢（NeuroMark/文砚判 + GitHub 链接）、项目 GitHub/Releases（尚未发布时显示“尚未公开/待配置”）、检查更新按钮与结果（未配置更新源时说明；已配置时显示最新版/下载 GitHub/国内镜像、发布说明）、提交反馈按钮（未配置时说明；已配置打开链接）、MIT/版权。
- 后端：`aboutService.ts`（已由 root 新建；`GRADE_FLOW_LINKS` 空默认 + 环境变量覆盖 `GRADEFLOW_*`；`getAboutInfo/checkForUpdates/getFeedbackInfo`；GitHub+镜像检查、版本比较、Windows 资产挑选、失败回退/错误）；`AppService` 方法 + IPC `app:get-about-info / app:check-for-updates / app:get-feedback-info / app:open-feedback`；`app:get-version` 改 `app.getVersion()`；反馈未配置返回 `{opened:false,message}` 不报错；单测 `about-service.test.ts`。
- 流程说明：首位醒目提示“先到模型中心配置 API”；更新为：新品牌、导航顺序、模型中心三页签（实时监控首位/默认）、批量 PDF 两种扫描顺序 + 每份页数 + 多 PDF + 删除答卷、上下文/统计口径进项目设置、记忆/背景等；去掉「文砚判/NeuroMark」；保留既有 E2E 关键词 + 新关键词。

## 分工
- root：contracts/preload、lastLocation、logo/图标、package/build/index 品牌、aboutService/AppService/IPC、about 单测、E2E 更新/新增、最终品牌文案清扫、打包/验收/文档。
- `import-core`：`batchImportService.ts` + `ipc/projects.ts` + 纯分卷单测（预览/提交/删除仍用现有 removePaper）；不改 Workbench/UI。
- `import-ui`：`ImportEntitiesModal.vue` + `PaperManagerModal.vue`（仅组件；props/emits 见任务）；不改 Workbench/后端。
- `settings-core`：`ExamConfigEditor.vue` 分节（exam/reference/materials/rubric/context/all）、`AnalyticsSettingsPanel.vue`→按项目、`ProjectAnalyticsPanel.vue`、`ProjectSettingsPanel.vue`（如需）、`wenyanService.getAnalytics` 用项目口径 + 单测；不改 Workbench/GlobalSettings。
- `workbench-r9`：仅 `WenyanWorkbenchView.vue`：route/tab 恢复 + 选中答卷/页持久化、项目设置 Tab 重构（含三张上下文卡片 + 统计口径）、评分细则副栏去上下文、导入/管理弹窗集成、删除/刷新、品牌文案；保留所有 round6-8 行为/hooks。
- `nav-state`：`NavSidebar.vue`（顺序/阅卷项目/品牌/logo/位置记忆）、`router/index.ts`（afterEach 记忆 + 旧链接）、`ModelsView.vue`（实时监控首位/默认 + 品牌）、`ResultReviewPanel.vue`（选中答卷记忆）、`AppShell.vue`/`TopContextBar.vue`（标题/品牌）。
- `about-settings`：`GlobalSettingsView.vue`（4 tabs 去掉统计口径 + 关于）、`AboutPanel.vue`、`InterfaceOverviewPanel.vue`、`AppearanceSettingsPanel.vue`、`WorkflowGuidePanel.vue`、`GlobalModelSwitcher.vue`（品牌/流程/位置提示）。
- 其他文件品牌文案（PromptMemory/RubricChat/Trial/ProviderEditor/Usage/ModelMonitor/Omr/Roster/ProjectAnalytics/ExamConfigEditor 等）由各自 owner 或 root 终检替换。

## 交付结果（2026-12-17 凌晨）

已交付 **阅流（GradeFlow）0.3.7**：`release/阅流-0.3.7-windows-x64-setup.exe`（254.42 MB，SHA256 `1084CAFE9C0136D152C35F575C33A63BB67FA6A48D990D3DB15CCC715BC737DC`）。全量单测 30 文件/419 项通过；真实卡/真实多页 PDF E2E（`e2e-round9-import`、`e2e-round9-nav-about`、`e2e-round9-settings`）+ 全量回归 + 打包 unpacked/installed smoke 均通过。完整证据、真实数据口径与已知限制见 `.superpowers/sdd/2026-12-16-round9-gradeflow-import-about/progress.md`。

## 验收
- 单测（含 about、批量导入纯函数、analytics 项目口径）+ tsc/vue-tsc 0。
- 真实 multi-page PDF E2E：用真实卡图片合成 student-major 与 page-major PDF（每份 2 页、姓名在首页），验证预览分卷、提交后 paper 页序/页数、两种顺序结果不同且正确；多 PDF 分别/合并；错误整除 warning；导入后管理弹窗删除部分答卷；真实 fixture 回归。
- 导航/记忆 E2E：流程说明第一位、阅卷项目；模型中心默认实时监控、三页签顺序；抽样试阅→模型中心→阅卷项目回到抽样试阅（含所选答卷）；工作台 tab query；全局设置 4 tabs；项目设置上下文卡片 + 项目统计口径（不同项目独立）；评分细则无上下文设置。
- 品牌 E2E：侧栏/工作台/关于页/版本/GitHub 链接/检查更新接口（未配置说明）/反馈接口（未配置说明）；全站无 文砚判/NeuroMark 文案（关于页致谢除外）；安装包名/图标/版本 0.3.7；真实卡与回归全部通过；0.3.7 安装包 + 文档。
