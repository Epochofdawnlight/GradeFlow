# 阶段 4：ECharts 学情分析与 Windows NSIS 打包验收

状态：已完成；学情分析（ECharts 图表 + 知识点统计 + 阈值 + AI 知识点标注）与 Windows NSIS 打包/安装冒烟均已完成并真实验收。默认 `%LOCALAPPDATA%\Programs` 安装与卸载注册在当前 DSH 沙箱环境中受限，已用 `/D=` 自定义目录完成安装版完整冒烟并如实记录（见文末）。

目标：在阶段 3 已完成的阅卷/机读/名册/复核能力之上，补齐原版 2.8.1 的学情统计与 Windows 桌面交付，使 NeuroMark 可作为独立安装包交付。

## 已完成：ECharts 学情分析（2026-12-15）

### 数据与指标（`wenyan.getAnalytics`）

- 数据源：项目最终结果（`finalResult`）、Wenyan 考试配置（题目/知识点）、项目 settings（学情口径）、名册预览（缺考人数）。
- 汇总：有效答卷数、排除数、缺考数、平均分、最高/最低分、及格率、优秀率（按整卷得分率与及格/优秀线）。
- 分数分布：按整数总分分桶计数（续用现有总分分布折线图）。
- 班级对比：按 `studentInfo.className` 分组（未填归“未分班”），统计人数、平均分、最高/最低、平均得分率、及格率、优秀率、客观均分、主观均分。
- 逐题：客观/主观分类（`机读第 ` 标题为客观）；平均分、满分、得分率（难度 = 总得分 ÷ 总满分）、区分度（总分前 27% 与后 27% 得分率之差；两组总分重叠时为空）、样本数。
- 知识点（复用上游 `public/knowledge-stats.js` 的 `aggregate`）：
  - 仅主观题参与；主知识点按“总得分 ÷ 总满分”加权；至少 `minQuestions` 道主知识点题才判定；得分率低于 `weakThreshold` 标记薄弱；
  - 次知识点只统计关联次数与关联题号，不参与得分率/薄弱判定；
  - 与上游 reports.js 口径一致：传入的是逐题汇总后的 `got/full`，`count` 为主知识点题数而非人数。
- 学情口径：`ProjectSettings.analytics = { passLine, excellentLine, weakThreshold, minQuestions }`，默认 `0.6 / 0.85 / 0.6 / 2`；后端 normalize + zod 校验；统计页可修改并保存，实时重算；保存项目设置表单不会重置。
- AI 知识点标注：`wenyan.generateKnowledgeTags` 复用上游 `src/knowledge.js`，以题目 `label + rubric` 作材料、`standard` 作答案，经 `rubric_assistant` 角色（未绑定时回退 grader）调用模型，写回 `question.knowledgePoints`；`ExamConfigEditor` 也可手动填写主/次知识点。

### 界面（`ProjectDetailView` → 统计与导出）

- 原有：指标卡、总分分布（ECharts 折线）、小题正确率列表、导出入口。
- 新增：
  - “学情口径”卡：及格线/优秀线/薄弱阈值（%）/最少判定题数 + 刷新学情 + 保存口径；
  - “班级对比（ECharts）”分组柱状图（平均分/客观均分/主观均分）；
  - “各题得分率与区分度（ECharts）”柱状图（按薄弱阈值/75% 着色）+ 区分度 chips；
  - “薄弱知识点（ECharts）”横向柱状图（薄弱红、正常青、样本不足灰）+ 主/次知识点行（得分率、得分/满分、关联题号）+ “AI 标注知识点”按钮；
  - 加载/错误状态；图表 resize/dispose 生命周期。
- `ExamConfigEditor`：每题新增“主知识点 / 次知识点”输入，随配置保存。

### 验证

- 最终构建，`.tmp/e2e-analytics.cjs`（OMR-only + 注入 q16/q17 结果作为学情数据；`qwen4-35b-a3b-20k` 用于 AI 知识点标注）：
  - 数据：1 份有效答卷、总分 27/40；班级“高一(1)班”平均 27、客观均分 24、主观均分 3；默认及格率 1、优秀率 0；q16 得分率 0.4、q17 0.2；主知识点“函数单调性”`count=2, got=3, full=10, rate=0.3, enough=true, weak=true`；次知识点“二次函数最值”`relatedCount=1`。
  - UI：3 个新增 ECharts canvas 渲染；页面含“班级对比/薄弱知识点/函数单调性”；截图 `e2e-analytics-charts.png`、`e2e-analytics-knowledge.png`。
  - 阈值：及格线 70%、薄弱阈值 20% → 保存后 `passLine=0.7, weakThreshold=0.2`，`passRate=0`，主知识点 `weak=false`；截图 `e2e-analytics-thresholds.png`。
  - AI 标注：`generateKnowledgeTags` 经 qwen4 返回 q16 `函数单调性 / 单调性的定义证明`、q17 `二次函数的最值 / 配方法`；刷新学情后知识点更新；`e2e-analytics-ai-tags.png`；`PAGE_ERRORS []`。
  - 排查记录：保存口径首次报 “An object could not be cloned.”，原因是把 Pinia 响应式 `project.settings` 展开后经 IPC 传递（嵌套 `previewDisplayOptions/analytics` 为 Proxy）；已在 `projectsStore.updateProjectSettings` 入口做 `JSON` 深拷贝修复，并回归预览选项 E2E 通过。
- 回归：单元 80 项通过；预览选项 E2E 通过（旧键迁移/开关持久化/保存项目设置不重置/刷新恢复）。
- 证据：`native-cache/e2e-analytics.log`、`e2e-analytics-*.png`。

### 已知限制

- “排除/缺考”口径与上游略有简化：排除=无有效结果答卷数；缺考取当前名册预览的 absent；未匹配名册但无答卷的班级不参与班级对比。
- 区分度在样本量 <2 或前后两组总分重叠时为空；仅 1 份答卷时全部为空。
- 知识点只统计主观题；机读客观题不参与知识点薄弱分析（与上游 reports.js 一致）。
- AI 知识点标注使用 `rubric_assistant` 角色（无该角色绑定时回退 grader），没有独立 `analysis` 角色；材料来源为题目 label+rubric 而非助手草稿。
- 学情口径保存在项目 settings；修改后所有学情判定即时生效，但不改成绩。

## 已完成：Windows NSIS 打包与安装验收（2026-12-16）

### 构建与产物

- 配置：`build/electron-builder.yml` — `appId cn.bit-helper.neuromark`、`productName NeuroMark`、asar 开启并解包 sharp/@img/@napi-rs；`extraResources` 投放 `build/native → native`、`src-native/scancpp/models → models`、`packages/wenyan-core → wenyan-core`、`vendor/ocr → ocr`、`vendor/align → align`；Windows 目标 NSIS，`win.signAndEditExecutable:false`、`win.icon: build/icons/512x512.png`。
- 构建命令（无 Visual Studio，跳过 native 重编译；Electron 使用 `node_modules/electron/dist`）：
  `node ./node_modules/electron-builder/out/cli/cli.js --win nsis --x64 --publish never -c.electronDist=<repo>/node_modules/electron/dist -c.npmRebuild=false`
- 产物：
  - `release/NeuroMark-0.3.0-windows-x64-setup.exe`（约 256.25 MB）
  - `release/NeuroMark-0.3.0-windows-x64-setup.exe.blockmap`
  - `release/win-unpacked/`（`NeuroMark.exe` 212.43 MB；`resources/app.asar` 371.86 MB；`resources/{wenyan-core,ocr,align,native,models}`；`app.asar.unpacked` 含 better-sqlite3/sharp/@img/@napi-rs）
- better-sqlite3：打包使用 Electron ABI 145 的预编译 `better_sqlite3.node`（`native-cache/electron-v145`，SHA256 `6CF467E3…`），已在安装版冒烟中真实加载数据库。
- 安装器定制（`build/installer.nsh` + `nsis.guid`）：
  - 新 GUID `{A8E6D4C2-7B3F-4E1A-9C5D-2F8B6A1E3D7C}`：旧 0.3.0（`db370fec…`）卸载器返回 2 且旧注册损坏；新 GUID 让 0.3.0 作为独立产品安装，避免升级链路被旧卸载器卡死。
  - `customCheckAppRunning`：只按镜像名 `taskkill /F /IM NeuroMark.exe`，替代 electron-builder 默认的 PowerShell 全路径扫描（旧路径 `/Programs/neuromark-client` 下存在无关进程时会误报“无法关闭”）。
  - `customUnInstallCheck` / `customUnInstallCheckCurrentUser`：旧卸载器返回 2（文件已不存在）时继续覆盖安装；其他非 0 仍报错。
- 修复：模板对齐对机读坐标的换算（打包冒烟暴露）。
  - 现象：使用带大号四角定位块的 `omr-mixed-sample.png` 作模板时，对齐输出按定位块中心裁边为 `924×1324`（原图 `1000×1400`），机读区仍按原图归一化坐标采样，导致 OMR 仅 12/30（应为 24/30）。
  - 修复：`detectOmrForPaper` 读取模板尺寸与对齐图尺寸，计算 `sx=outW/tplW, sy=outH/tplH, ox=(1-sx)/2, oy=(1-sy)/2`，把每个机读块矩形映射到对齐图坐标（`mapBlockRect`），气泡/手写裁剪与网格检测都用映射后的矩形；无裁边时保持恒等映射。
  - 日志：`对齐图已按模板裁边（924×1324，模板 1000×1400），机读区坐标已换算`；对旧小定位块样卡（`984×1384`）同样生效。
  - 回归：`e2e-align-omr` 仍为 24/30（`e2e-align-final.log`）；打包/安装版冒烟 OMR 24/30 + q16 5/5 = 29。

### 冒烟验收（`qwen4-35b-a3b-20k`，隔离 userData/临时目录）

- 解包版 `release/win-unpacked/NeuroMark.exe`（`.tmp/e2e-packaged-smoke.cjs`，端口 9354，日志 `e2e-packaged-unpacked.log`、截图 `e2e-unpacked-analytics.png`）：
  - 模型中心：保存 Strata provider（`/v1`）→ `fetchRemoteModels` 找到 qwen4 → profile → 绑定 grader/omr_qid → `testProfile` 连接成功。
  - 项目：导入 `omr-mixed-sample.png`；配置 q16（AI，5 分，知识点 函数单调性/二次函数最值）；OMR 15 题（3 列×5 行，单块，对齐开启）；保存 q16 区域；保存对齐模板；导入 3 人名册并自动匹配。
  - 批阅：`startGrading` 完成，总分 **29**（OMR 24 + q16 5）；`alignment={applied:true,status:'ok',correlation:1}`；日志含“模板对齐完成”“对齐图已按模板裁边…”“采用本地 OCR 引擎识别（RapidOCR-json / PP-OCRv4）”；`PAGE_ERRORS []`。
  - 学情：`getAnalytics` → 有效 1 份、平均 29、逐题 16、知识点“函数单调性”主知识点 `count=1, got=5, full=5, enough=false`、次知识点“二次函数最值” `relatedCount=1`；统计页 3 个 ECharts canvas 渲染并截图。
  - Excel：`exportExcel` 产出 `批阅成绩`（总分 29）+ `逐题作答与旁批`（q16 行 5/5、作答原文、评语）。
- 安装版 `native-cache/install-test/NeuroMark.exe`（NSIS 安装到自定义目录；端口 9356，日志 `e2e-packaged-installed.log`、截图 `e2e-installed-analytics.png`）：
  - 与解包版同一套完整冒烟全部通过：模型连接/远程模型、对齐+裁边换算、本地 OCR、OMR 24 + 主观 5 = 29、3 人名册、学情（平均 29、16 题、知识点）、Excel 两张表、`PAGE_ERRORS []`。
  - 安装目录含完整 Electron/asar/resources/`Uninstall NeuroMark.exe`（0.13 MB）；`NeuroMark/0.3.0` UA 证实为安装版。

### 安装/卸载验收限制（环境问题，需在真实桌面复核）

- 当前 DSH 执行环境对安装器子进程有系统级写入限制：安装器静默 `/S` 安装到默认 `%LOCALAPPDATA%\Programs\neuromark-client` 时，包体只能解到 `Temp\Low\ns*.tmp`，写入安装目录失败（对话框“不能打开要写入的文件 …\Uninstall NeuroMark.exe”），退出码仍为 0，看似成功但未安装；`Start-Process -Wait` 会因残留弹窗卡住。
- 因此安装验收采用 `cmd /c "…setup.exe" /S /D=<workspace>\native-cache\install-test"`（`/D=` 为 NSIS 最后一个参数），安装文件写入工作区成功；但该受限环境下安装器**未写入卸载注册表/开始菜单/桌面快捷方式**，随后运行 `Uninstall NeuroMark.exe /currentuser /S` 也未能完成清理（无注册信息/受限），卸载未验证。
- 结论：安装包与安装后的应用本体已验证；**默认路径安装、快捷方式/卸载注册与卸载流程**需在普通 Windows 用户桌面（非 DSH 沙箱）执行一次复核。安装器定制已针对旧版卸载失败与误报“无法关闭”做了容错。

### 证据与环境

- 构建/安装日志：`native-cache/nsis-build.log`、`e2e-packaged-unpacked.log`、`e2e-packaged-installed.log`、`e2e-align-final.log`、`unit-final.log`。
- 截图：`e2e-unpacked-analytics.png`、`e2e-installed-analytics.png`。
- 最终校验：typecheck（vue-tsc + tsc）通过；单元 19 文件/80 项通过；`sync-wenyan-core --check` 28 文件一致；解包版/安装版真实模型+OCR+对齐冒烟通过。
- 说明：未安装 Git，未做提交；`release/`、`native-cache/` 为构建与验收产物目录。
