# 阶段 2：文砚判核心阅卷闭环（工作台）

日期：2026-12-15
状态：核心闭环已实现并验证；阶段 3 接续 OMR（含 Wenyan align.js 模板对齐）、qid 自动识别、名册、旁批；PreviewDisplayOptions SQLite 迁移留作清理项
关联计划：`2026-12-15-neuromark-wenyan-stage0-stage1.md`

## 目标

在 NeuroMark 中提供一条可实际使用的文砚判核心阅卷流程：

`创建/选择考试 → 导入图片或 PDF → 扫描/对齐 → 多页框选身份区和题目区 → 配置题目并生成细则 → 并发批阅（实时进度、可取消）→ 人工复核改分 → 导出 Excel`

阶段 2 只使用统一模型中心：
- 判分、扣分：`grader` 角色（主判分）
- 区域/身份文字识别：`vision` 角色（视觉识别 / OCR）
- 参考答案整理评分细则：`rubric_assistant` 角色（细则生成与教研助手）
- 未绑定时按模型中心现有规则回退到主判分

不接入 Anthropic/Claude。文砚判算法继续复用 `packages/wenyan-core`，只通过宿主传输层接入模型。

## 关键设计决定

1. **考试与答卷复用 NeuroMark 数据**
   - 考试 = `projects` 行；答卷 = `paper_records` / 项目答卷目录。
   - 导入图片/PDF、创建项目、扫描/对齐继续使用现有 `ProjectService`、`AppService.selectImages()` 和扫描任务。
2. **文砚判专用数据独立建表**
   - `wenyan_exam_configs`：学科、学段、备注、参考答案原文、材料、题目与细则、置信阈值、取整、忽略红笔、识别引擎、判分模式。
   - `wenyan_regions`：按项目/答卷/页保存归一化矩形（0–1），`kind` 为 `identity` 或 `question`，题目区带 `qid`。
   - `wenyan_raw_results`：保存文砚判引擎原始结果（含识别原文、日志、逐题明细），按 `(project_id, paper_id)` 唯一。
   - `wenyan_grading_jobs`：批阅任务、进度、失败数、当前答卷、活动槽位、日志、取消标记。
3. **评分结果双写，复用现有结果中心**
   - 引擎结果转换为 NeuroMark `ModelResult` / `FinalResult` 后，调用 `ProjectService.saveComputedResult` 写入现有结果文件/表，从而复用：
     - 项目详情、统计、结果中心；
     - 现有 Excel 导出（`ProjectService.exportResultsExcel`）；
     - 现有 `saveFinalResult` 人工改分链路。
   - 原始引擎结果只用于工作台展示识别原文、异常提示和更细的明细。
4. **区域裁剪在后端完成**
   - 每个区域保存 `pageIndex + x/y/width/height`（归一化）。
   - 批阅时由主进程用 Sharp 从该页的扫描图（无扫描图则原图）裁剪，生成 data URL 交给引擎。
   - 页面图片在框选与批阅时使用同一优先级（扫描图优先），避免坐标错位。
5. **批阅任务独立于旧 `tasks` 表**
   - 阶段 2 工作台内显示进度、槽位、取消，不依赖 `TasksView`。
   - 任务记录持久化到 `wenyan_grading_jobs`，重启后仍可读取最近任务状态；进程中断时会把未完成任务标成失败/中断。
6. **原生视觉角色路由**
   - `buildWenyanChannel` 同时解析 `vision` 快照，填入引擎的 `channel.recognition`。
   - 桥接传输层按上游 OCR 调用标签（`区域识别…`、`单图抄录…`）把角色覆盖为 `vision`；判分、扣分仍走 `grader`。
   - `LlmClient` 记录进行中的 `(provider, role)`，供顶部状态灯和工作台槽位显示。
   - 说明：上游 `recognitionChannel` 会基于主通道浅拷贝并覆盖 baseUrl/model/apiKey；自定义请求体、reasoning_effort 等最终仍由模型预设通过 `LlmClient` 注入，不依赖上游拷贝。

## 数据形状（摘要）

- `WenyanQuestion`：`id/label/type/points/standard/rubric:{text}`；保留额外字段透传（keyword/tolerance/pointPlan 等）。
- `WenyanExamConfig`：项目配置 + `questions`。
- `WenyanRegion`：`id/projectId/paperId/pageIndex/kind/qid/x/y/width/height/sortOrder`。
- `WenyanGradingJob`：`id/projectId/status/total/completed/failed/progress/currentPaperId/currentPaperLabel/summary/logs/slots/timestamps`。
- `WenyanRawResult`：`projectId/paperId/status/result/errorMessage/updatedAt`。

## 实现任务

### T1 数据层与契约
- 新增 `src/main/database/wenyanSchema.ts`，并在 `client.ts` 初始化时调用。
- `schema.ts` 增加 Drizzle 表。
- `contracts.ts` 增加阶段 2 DTO 与 `NeuromarkApi.wenyan`。

### T2 模型接线与运行跟踪
- `buildWenyanChannel` 支持 `recognition` 角色快照。
- `createWenyanTransport` 对 OCR 标签使用 `vision` 角色。
- `LlmClient.sendOnceForWenyan` 支持角色覆盖；`performRequest` 接入 `RuntimeTracker`。
- `RuntimeTracker` 暴露活动槽位快照。
- `main/index.ts` 调整 `RuntimeTracker`/`LlmClient` 构造顺序。

### T3 后端服务
- `wenyanService.ts`：
  - 配置读写、题目/细则规范化；
  - 区域增删查；
  - 生成评分细则（`reference.generateReferenceRubrics`，`rubric_assistant` 通道）；
  - 裁图与 sheet 组装；
  - 并发批阅、进度/日志/槽位更新、取消（AbortController）；
  - 原始结果保存、`FinalResult` 映射、写入现有结果中心；
  - 人工复核改分（更新现有 finalResult）；
  - 最近任务恢复。
- `wenyanIpc.ts` + `preload`：配置、区域、细则生成、启动/取消/查询任务、读取结果/保存复核。
- `main/index.ts` 注册。

### T4 工作台界面
- 路由 `/workbench/:projectId?`，侧栏「智能阅卷」。
- 状态 store + 页面：
  - 项目选择/新建、导入图片/PDF、扫描/对齐、刷新；
  - 考试信息与题目/细则编辑、AI 生成细则；
  - 多页 Canvas 预览与框选（身份区、题目区）、区域列表/删除、当前题号；
  - 开始批阅、取消、进度、槽位、日志；
  - 结果复核：逐题分数编辑、学生信息编辑、保存、导出 Excel。
- 项目详情页提供进入工作台的入口。

### T5 验证
- 类型检查、`npm run build`。
- 用模拟 OpenAI 兼容服务跑通“框选→细则→批阅→改分→导出”的关键路径；至少验证一次真实 Strata 调用（可复用阶段 1 的本地网关验收方式）。
- 阶段 2 验收记录写入 ledger。

## 环境备注

- 本机没有 Git，不创建 worktree，不提交 commit；以 ledger 和构建产物为准。
- `npm run build:native` 已通过缓存命中复用与当前源码一致的预编译 scancpp 产物（原生输入经换行归一化后 178/178 匹配）；`npm run build` 可通过。
- 本机 `bad` SQLite 原生二进制在 Node 单测和 Electron 运行间需切换；阶段 2 的验证优先保证 Electron 运行链路。

## 非目标（留给后续阶段）

- OMR 机读卡、手写表、题号自动识别、名册库（阶段 3）。
- Wenyan `align.js` 的空白模板对齐（原版用于机读卡 OMR，随阶段 3 接入，不用于本次主观题答卷的通用扫描）。
- 半阅态/仅补判、旁批 edits、ECharts 分析、最终 NSIS 安装包（阶段 3/4）。
- 上游文砚判前端页面级功能的逐项复刻（以 NeuroMark 工作台承载核心闭环）。
- `PreviewDisplayOptions` localStorage 迁移为 SQLite 的清理项（不影响当前阅卷功能）。
