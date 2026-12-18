# 阅流（GradeFlow）CLI 使用手册

`gradeflow` CLI 专为外部 AI Agent（Antigravity / Codex / Claude Code 等）及自动化脚本设计，无需 Computer Use 点击界面即可直接调用阅流全部核心能力。

## 运行原理（双模自动切换）

1. **桌面端已运行（推荐）**：CLI 自动连接 `127.0.0.1` 随机端口的本地控制桥（带随机 256-bit Bearer Token，写入 `%APPDATA%\gradeflow-client\.cli-bridge.json`），零锁冲突且外部 Agent 的修改会实时同步到桌面端界面。
2. **桌面端未运行（无头模式）**：CLI 自动拉起 `阅流.exe --headless-cli` 无窗口执行单条命令后退出（可通过环境变量 `GRADEFLOW_EXE` 指定自定义路径）。

## 输出与退出码约定

- 传入 `--json` 时，`stdout` 仅输出单条结构化 JSON：`{ "ok": true|false, "data": ..., "summary": "...", "deepLinks": [...] }`。
- 退出码：`0` 成功、`1` 运行失败、`2` 参数错误、`4` 危险操作缺少 `--yes` 确认。

## 常用命令

```bash
# 查看项目与流程进度
scripts/gradeflow.cmd projects list --json
scripts/gradeflow.cmd projects create --name "高一历史周练" --json
scripts/gradeflow.cmd projects status --project <projectId> --json

# 查看/切换模型与本地 OCR 状态
scripts/gradeflow.cmd models status --json
scripts/gradeflow.cmd models bind --role grader --profile <profileId> --json

# 办公文件技能（DOCX 含表格 / PDF 分页 / XLSX / CSV）
scripts/gradeflow.cmd files inspect --file "D:\exams\答案.docx" --json

# 导入名册与答卷
scripts/gradeflow.cmd roster import --project <projectId> --file "D:\exams\名册.xlsx" --json
scripts/gradeflow.cmd papers import --project <projectId> --files "D:\exams\答题卡.pdf" --json

# 读取/配置考试与题目
scripts/gradeflow.cmd exam get --project <projectId> --json
scripts/gradeflow.cmd exam set --project <projectId> --subject 历史 --stage 高一 --pass-mode two-pass --json
scripts/gradeflow.cmd questions upsert --project <projectId> --file questions.json --json

# 启动与监控批阅任务
scripts/gradeflow.cmd grading start --project <projectId> [--trial] [--force-ocr] --json
scripts/gradeflow.cmd grading status --project <projectId> --json

# 聚合错因数据与导出（Excel / 10生一页 A4 诊断卡 PDF）
scripts/gradeflow.cmd results summary --project <projectId> --json
scripts/gradeflow.cmd results error-cluster --project <projectId> --json
scripts/gradeflow.cmd export excel --project <projectId> --out "D:\exams\成绩.xlsx" --json
scripts/gradeflow.cmd export diagnostic-cards --project <projectId> --out "D:\exams\诊断卡.pdf" --json

# 万能直通接口（可调用全部 24 个注册 Action）
scripts/gradeflow.cmd action projects.delete --args '{"projectId":"..."}' --yes --json
```
