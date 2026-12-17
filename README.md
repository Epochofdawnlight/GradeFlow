# 阅流 · GradeFlow

<img src="./build/icons/256x256.png" alt="阅流 GradeFlow logo" width="96" height="96" />

**阅流（GradeFlow）** 是一款本地优先的 AI 辅助阅卷桌面端（Electron + Vue 3 + TypeScript + SQLite），面向真实中学阅卷流程打造，当前源码版本 **`v0.4.0`**。

> **说明**：本仓库目前作为日常开发与迭代的源码仓库使用，暂不作为对外发布页或安装包分发站。

## 核心功能

- **答卷导入与分卷**：支持单图、逐生 PDF 与文印室批量扫描 PDF（支持连续页序 / 按页先扫预览分卷）。
- **名册识别与关联**：身份区框选与自动识别，结合学号、班级、姓名多信号自动匹配学生名册。
- **客观题（选择题）批阅与复核**：支持涂卡机读与手写答案表识别，提供跨答卷需复核清单、一键「确认无误」与自动连续跳转。
- **主观题框选与灵活阅卷引擎**：
  - **两步阅卷（先 OCR 再判分）**：按题号记录 OCR 指纹，修改评分细则或更换判分模型重批时自动复用已有抄录，跳过重复识别；
  - **单题独立覆盖**：支持对个别题目单独指定「仅人工批改（彻底跳过 OCR 与 AI 判分）」、单独切换「两步阅卷 / 单次调用（图片直发判分模型）」以及单独指定识别/判分模型；
  - **按大题/同材料分组**：自动结合上下文与思考预算拆分请求，大题级失败隔离与重试。
- **模型中心与本地 OCR**：统一管理 OpenAI 兼容供应商、模型预设、实时监控与用量/电费估算；内置「本地 OCR」二级页签按需管理本机 PaddleOCR-VL-1.8（llama.cpp）引擎。
- **阅卷助手与长期记忆**：支持拖拽图片、PDF、Word 等附件讨论评分细则并自动应用，支持沉淀长期阅卷偏好。
- **结果复核与学情导出**：原卷大图对照复核、班级学情统计与 Excel / JSON 导出。

## 开发与构建

环境要求：Node.js `>= 22`。

```bash
# 安装依赖
npm install

# 开发模式启动
npm run dev

# 类型检查
npm run typecheck

# 单元测试
npm run test:unit

# 生产构建与 Windows 打包
npm run build
npm run package
```

## 目录概览

- `src/main/`：Electron 主进程、SQLite 数据层、统一模型网关与阅卷调度服务
- `src/preload/`：Preload 桥接与 IPC 类型契约
- `src/renderer/`：Vue 3 + Naive UI 工作台与模型中心前端
- `packages/wenyan-core/`：核心识别、分组、评分与 OMR 流水线
- `tests/`：单元测试与端到端测试

## 致谢

阅流由 **NeuroMark** 与 **文砚判** 演进而来，感谢 [NeuroMark](https://github.com/BobH233/NeuroMark) 提供的开源阅卷工程基础。
