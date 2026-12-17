# vendor 原生资源

- `ocr/`：从本机 `D:\Program Files\wenyan-pan\resources\ocr\` 复制的 RapidOCR-json 与 PP-OCRv4 模型。
- `align/`：从本机 `D:\Program Files\wenyan-pan\resources\align\align_engine.exe` 复制的 OpenCV ECC 对齐引擎。

这些文件是运行时二进制，不参与手写算法实现；打包时由 electron-builder 的
`extraResources` 投放到安装目录的 `resources/ocr`、`resources/align`。

注意：PyInstaller 打包的 `align_engine.exe` 在某些 Windows 环境无法在共享的
用户 Temp 目录解压（弹窗 `Could not create temporary directory!`）。主进程在启动
对齐 sidecar 前应给子进程准备一个干净、可写的临时目录并设置 `TEMP`/`TMP`。
