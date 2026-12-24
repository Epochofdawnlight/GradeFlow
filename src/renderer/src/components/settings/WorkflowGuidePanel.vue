<script setup lang="ts">
/**
 * 流程说明（顶层页面 /workflow 的内容面板）：用醒目前置提示、步骤卡、短句与机读示意
 * 讲清阅流（GradeFlow）第九轮的完整流程。
 * 纯说明页，只描述当前流程；第九轮同步：先到模型中心配置 API（前置）、顶级导航顺序与
 * 位置记忆、批量扫描分卷导入与删除答卷、上下文 / 统计口径进入项目设置、评分细则副栏只留
 * 题目与细则、模型中心三页签（实时监控首位/默认）、关于本程序 / 检查更新 / 提交反馈。
 */
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { NButton } from 'naive-ui';

const router = useRouter();
const guideMode = ref<'beginner' | 'expert'>('beginner');

interface FlowStep {
  index: number;
  title: string;
  description: string;
}

const flowSteps: FlowStep[] = [
  {
    index: 1,
    title: '设置',
    description: '项目名、并发、批阅模式（两步/单次）、参考答案原文、材料映射与本项目统计口径',
  },
  {
    index: 2,
    title: '答卷',
    description: '独立答卷管理页签：支持单图/PDF 或批量扫描自动分卷导入、搜索与批量删除',
  },
  {
    index: 3,
    title: '名册',
    description: '左右分栏：左侧直接框选身份区并一键识别，右侧可折叠名册栏聚焦核对异常项',
  },
  {
    index: 4,
    title: '选择题',
    description: '分区与机读改判；点选题卡自动放大选择题区，支持 A-H / Enter / ←→ / [] 极速快捷键复核',
  },
  {
    index: 5,
    title: '主观题',
    description: '三栏锁屏框选：题号区批量建题 + 主观题作答区画框，自动套用全部答卷',
  },
  {
    index: 6,
    title: '细则',
    description: '左侧全权限阅卷助手 + 右侧题目与评分细则；支持按题单独指定模型或设为仅人工批改',
  },
  {
    index: 7,
    title: '试阅',
    description: '先抽几份试阅，左原卷大图 + 右独立滑动评分详情 + 助手讨论校准后再正式批阅',
  },
  {
    index: 8,
    title: '复核',
    description: '默认按题横向流水线（可一键切换按卷复核），支持快捷键打分与 ★ 标杆例卷校准',
  },
  {
    index: 9,
    title: '统计',
    description: '导出成绩 Excel、横向 A4 按班成绩与失分反馈表 PDF，或在阅卷助手生成个性化讲评课提纲',
  },
];

function goAssistant(): void {
  void router.push('/assistant');
}

function goProjects(): void {
  void router.push('/projects');
}

function goModels(): void {
  void router.push('/models');
}

function goModelSetup(): void {
  // 模型中心默认落在「实时监控」；配置 API 直达「模型与预设」。
  void router.push({ path: '/models', query: { tab: 'models' } });
}

function goLocalOcr(): void {
  void router.push({ path: '/models', query: { tab: 'local-ocr' } });
}

function goPromptMemory(): void {
  void router.push({ path: '/settings', query: { tab: 'prompt' } });
}

function goAppearance(): void {
  void router.push({ path: '/settings', query: { tab: 'appearance' } });
}

function goAbout(): void {
  void router.push({ path: '/settings', query: { tab: 'about' } });
}
</script>

<template>
  <div class="settings-workflow">
    <!-- 顶部模式切换：小白模式 / 专家模式 ------------------------------------------ -->
    <div class="guide-mode-bar glass-panel">
      <div class="guide-mode-copy">
        <strong>选择上手方式</strong>
        <span>零基础推荐用「小白模式」，全程跟着 AI 阅卷助手对话推进；熟悉流程可切「专家模式」查阅完整参数与快捷键。</span>
      </div>
      <div class="guide-mode-switch" role="tablist" aria-label="流程说明模式">
        <button
          type="button"
          role="tab"
          class="guide-mode-btn"
          :class="{ 'is-active': guideMode === 'beginner' }"
          :aria-selected="guideMode === 'beginner'"
          @click="guideMode = 'beginner'"
        >
          小白模式（推荐）
        </button>
        <button
          type="button"
          role="tab"
          class="guide-mode-btn"
          :class="{ 'is-active': guideMode === 'expert' }"
          :aria-selected="guideMode === 'expert'"
          @click="guideMode = 'expert'"
        >
          专家模式
        </button>
      </div>
    </div>

    <!-- 小白模式：极简 3 步直达 ---------------------------------------------------- -->
    <template v-if="guideMode === 'beginner'">
      <section class="glass-panel beginner-hero">
        <div class="beginner-step-grid">
          <div class="beginner-step-card">
            <div class="beginner-step-badge">第 1 步</div>
            <h3>到模型中心填好 API Key</h3>
            <p>
              阅流不内置模型账号。前往「模型中心 → 模型与预设」添加你的服务商与 API Key，并新建 1–2 个模型预设（复杂主观题用强模型，OCR/身份识别用轻量 Flash 即可）。
            </p>
            <div class="beginner-step-actions">
              <n-button type="primary" size="small" @click="goModelSetup">
                去配置 API →
              </n-button>
              <n-button size="small" secondary @click="goLocalOcr">
                本地 OCR（可选）
              </n-button>
            </div>
          </div>

          <div class="beginner-step-card is-highlight">
            <div class="beginner-step-badge">第 2 步</div>
            <h3>打开「阅卷助手」，像聊天一样配完全部</h3>
            <p>
              在左侧菜单点击「阅卷助手」，选中（或新建）本次考试项目。直接把<strong>参考答案 Word/PDF、学生名册 Excel、扫描答卷</strong>拖进输入框，告诉助手“帮我建题配细则并准备阅卷”，它会自动读文件、建题目、设参数。
            </p>
            <div class="beginner-step-actions">
              <n-button type="primary" size="small" @click="goAssistant">
                打开阅卷助手 →
              </n-button>
              <n-button size="small" secondary @click="goProjects">
                去新建项目
              </n-button>
            </div>
          </div>

          <div class="beginner-step-card">
            <div class="beginner-step-badge">第 3 步</div>
            <h3>跟着助手给的直达链接，完成人工框选与复核</h3>
            <p>
              涉及必须人工把关的环节（画身份区/主观题区、核对选择题、按题流水线复核），助手会在对话里直接发给你<strong>跳转按钮</strong>，点一下直达对应页面；批完后也能直接让助手生成讲评课提纲、导出横向 A4 按班反馈表 PDF 或 .gfproj 分享包。
            </p>
            <div class="beginner-step-actions">
              <n-button size="small" secondary @click="guideMode = 'expert'">
                查看完整 9 步专家说明 →
              </n-button>
            </div>
          </div>
        </div>
      </section>
    </template>

    <!-- 专家模式：完整前置说明 + 9 步工作台 + 进阶技巧 ------------------------------- -->
    <template v-else>
    <!-- 首位醒目前置：先配置 API -------------------------------------------------- -->
    <section
      class="glass-panel workflow-prereq workflow-prereq--wide"
      aria-labelledby="workflow-prereq-title"
    >
      <div class="prereq-head">
        <span class="prereq-badge">开始前</span>
        <div class="prereq-copy">
          <h3 id="workflow-prereq-title" class="card-title">
            先到模型中心配置 API
          </h3>
          <p class="card-copy">
            阅流不内置密钥与模型；先配好模型再开始阅卷。
          </p>
        </div>
      </div>

      <ol class="prereq-steps">
        <li class="prereq-step">
          <span class="prereq-index" aria-hidden="true">1</span>
          <div class="prereq-step-copy">
            <strong>添加供应商</strong>
            <span>「模型与预设」→ 添加供应商：OpenAI 兼容 Base URL + API Key。</span>
          </div>
        </li>
        <li class="prereq-step">
          <span class="prereq-index" aria-hidden="true">2</span>
          <div class="prereq-step-copy">
            <strong>拉取或填写模型</strong>
            <span>拉取模型列表，或直接填写模型 ID。</span>
          </div>
        </li>
        <li class="prereq-step">
          <span class="prereq-index" aria-hidden="true">3</span>
          <div class="prereq-step-copy">
            <strong>新建模型预设</strong>
            <span>按用途建预设（视觉 / 主判分等）。</span>
          </div>
        </li>
        <li class="prereq-step">
          <span class="prereq-index" aria-hidden="true">4</span>
          <div class="prereq-step-copy">
            <strong>即用即选</strong>
            <span>功能旁下拉选中即保存；未单独选择时跟随主判分。</span>
          </div>
        </li>
      </ol>

      <div class="prereq-advice-grid">
        <div class="prereq-advice-card">
          <div class="prereq-advice-head">
            <span class="prereq-advice-tag prereq-advice-tag--pro">高级模型</span>
            <strong>复杂主观题判分 &amp; 评分细则</strong>
          </div>
          <p>
            开放论述、多要点采分、材料分析与打磨细则建议选强推理 / Pro 档模型，把握尺度更稳。
          </p>
        </div>
        <div class="prereq-advice-card">
          <div class="prereq-advice-head">
            <span class="prereq-advice-tag prereq-advice-tag--flash">轻量 Flash</span>
            <strong>OCR 抄录 &amp; 身份 / 题号识别</strong>
          </div>
          <p>
            手写抄录、名册身份区、题号定位、手写答案表及标准明确的填空题用 Flash 档即可，更快更省。
          </p>
        </div>
        <div class="prereq-advice-card">
          <div class="prereq-advice-head">
            <span class="prereq-advice-tag prereq-advice-tag--local">本地 PaddleOCR</span>
            <strong>离线隐私 / 零视觉 API 费用</strong>
          </div>
          <p>
            原图不出本机、批量大卷省识别费，且本机有独显（或较好 CPU）与 2–3 GB 空间时推荐安装；严重连笔或数理图形题仍建议云端视觉模型。
          </p>
        </div>
      </div>

      <div class="prereq-foot">
        <p class="prereq-tabs-line">
          模型中心：<strong>实时监控 / 模型与预设 / 本地 OCR / 用量与费用</strong>
        </p>
        <div class="prereq-actions">
          <n-button size="small" secondary @click="goLocalOcr">
            配置本地 OCR
          </n-button>
          <n-button type="primary" size="small" @click="goModelSetup">
            去配置 API
          </n-button>
        </div>
      </div>
    </section>

    <!-- 推荐阅卷流程 -------------------------------------------------------------- -->
    <section
      class="glass-panel settings-card workflow-card workflow-card--wide"
      aria-labelledby="workflow-flow-title"
    >
      <div class="section-head">
        <span class="section-mark" aria-hidden="true" />
        <div>
          <h3 id="workflow-flow-title" class="card-title">推荐阅卷流程（9 步顶栏直达）</h3>
          <p class="card-copy">
            工作台顶栏固定 9 个流程页签，从左到右推进；程序同时内置 <code>gradeflow</code> CLI，支持外部 Agent 直接调用。
          </p>
        </div>
      </div>

      <ol class="flow-grid">
        <li v-for="step in flowSteps" :key="step.index" class="flow-step">
          <span class="flow-index" aria-hidden="true">{{ step.index }}</span>
          <div class="flow-copy">
            <div class="flow-title">{{ step.title }}</div>
            <p class="flow-desc">{{ step.description }}</p>
          </div>
        </li>
      </ol>
    </section>

    <div class="workflow-grid">
      <!-- 导入答卷与删除 -------------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-import-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-import-title" class="card-title">导入答卷与删除</h3>
            <p class="card-copy">
              单图、逐生 PDF 与文印室批量扫描都从「导入答卷」进入。
            </p>
          </div>
        </div>
        <ul class="guide-list">
          <li>
            <strong>每个文件一份卷：</strong>单图 = 一个学生；逐生多页 PDF 一个文件一份。
          </li>
          <li>
            <strong>批量扫描分卷：</strong>每份固定页数；页序可选「学生连续」（连续 N 页一份）或「按页先扫」（先所有第 1 页再第 2 页…）；多个 PDF 可分别或合并分卷。
          </li>
          <li>
            <strong>先预览再导入：</strong>「预览分卷」核对分组、页序与 warning；页数不能整除时只预览；确认导入后才写入答卷。
          </li>
          <li>
            <strong>管理答卷：</strong>导入后勾选答卷（可全选 / 多选）删除；同时移除对应结果与区域；新导入答卷自动套用已有区域。
          </li>
        </ul>
      </section>

      <!-- 导航与位置记忆 -------------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-nav-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-nav-title" class="card-title">导航与位置记忆</h3>
            <p class="card-copy">
              切换顶级菜单会记住上次位置，回来接着做。
            </p>
          </div>
        </div>
        <div class="nav-flow" aria-hidden="true">
          <span class="nav-chip nav-chip--first">流程说明</span>
          <span class="nav-arrow">→</span>
          <span class="nav-chip">阅卷项目</span>
          <span class="nav-arrow">→</span>
          <span class="nav-chip">模型中心</span>
          <span class="nav-arrow">→</span>
          <span class="nav-chip">全局设置</span>
        </div>
        <ul class="guide-list">
          <li>
            <strong>顺序与首位：</strong>流程说明固定在首位；「阅卷项目」汇总项目列表与工作台。
          </li>
          <li>
            <strong>位置记忆：</strong>如抽样试阅 → 模型中心 → 点回「阅卷项目」，仍回原项目、抽样试阅页签与所选答卷；模型中心 / 全局设置同理，默认实时监控 / 接口。
          </li>
          <li>
            <strong>回项目列表：</strong>已在阅卷项目 / 工作台时再点它回到列表。
          </li>
        </ul>
      </section>

      <!-- 项目设置与评分细则 ---------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card workflow-card--wide"
        aria-labelledby="workflow-project-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-project-title" class="card-title">
              项目设置、评分细则与阅卷助手
            </h3>
            <p class="card-copy">
              上下文与统计口径收进「项目设置」；评分细则副栏只留题目与细则。
            </p>
          </div>
        </div>
        <div class="omr-grid">
          <div class="omr-block">
            <h4 class="sub-title">项目设置</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                <strong>项目与并发：</strong>项目名、批阅并发、删除项目。
              </li>
              <li>
                <strong>考试与学情 / 参考答案原文：</strong>随项目保存；上下文设置已从评分细则副栏移到项目设置。
              </li>
              <li>
                <strong>材料映射：</strong>JSON <code>{"题号":"材料内容"}</code>，如 <code>{"16":"材料内容"}</code>；非法 JSON 保留原文并阻止保存。
              </li>
              <li>
                <strong>统计口径：</strong>项目级「及格线 / 优秀线」，按项目单独保存；「统计与导出」只读，可跳回这里调整。
              </li>
            </ul>
          </div>
          <div class="omr-block">
            <h4 class="sub-title">评分细则与阅卷助手</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                <strong>评分细则：</strong>副栏维护题号、分值、标准答案与细则；AI 生成、保存配置不变。
              </li>
              <li>
                <strong>评分细则讨论：</strong>主栏「阅卷助手」直接说要求或贴参考答案；试阅得分与问题带入对话，改完可重新试阅；参考答案可由题目图片生成。
              </li>
              <li>
                <strong>阅卷助手：</strong>通用 agent，可改全部项目设置（题目、分值、答案、细则、考试配置、材料映射等）；自动应用并保存，右侧定位高亮。
              </li>
              <li>
                <strong>附件：</strong>支持图片、PDF、Word 与文本；图片走视觉模型，文档提取文字作为依据。
              </li>
              <li>
                <strong>同一助手：</strong>工作台头部、试阅抽屉与提示词页同一助手；提示词页可把口述习惯写成长期记忆。
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 选择题批阅（机读） ---------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card workflow-card--wide"
        aria-labelledby="workflow-omr-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-omr-title" class="card-title">选择题批阅（机读）</h3>
            <p class="card-copy">
              分区、采样、识别改判都在「选择题批阅」；需复核清单与模型即用即选同页。
            </p>
          </div>
        </div>
        <div class="omr-grid">
          <div class="omr-block">
            <h4 class="sub-title">需复核清单</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                跨答卷汇总需复核的学生与题号（如「某学生 · 第 2 题」）；点选自动切卷改判。
              </li>
              <li>
                改判后移出；答卷下拉与汇总条同步「需复核 N 题」，改完即清零。
              </li>
            </ul>
          </div>
          <div class="omr-block">
            <h4 class="sub-title">多块与题号</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                题号按块累加（第 1 块从第 1 题起）；总题数 = 各块合计，保存前校验。
              </li>
              <li>
                填涂本地逐格采样、不调用模型；手写答案表由视觉模型整块识别，先用样卡验证。
              </li>
            </ul>
            <div class="range-flow" aria-hidden="true">
              <span class="range-chip">1–20</span>
              <span class="range-arrow">→</span>
              <span class="range-chip">21–36</span>
              <span class="range-arrow">→</span>
              <span class="range-chip range-chip--total">1–36</span>
            </div>
          </div>
          <div class="omr-block">
            <h4 class="sub-title">异形机读</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                「每列题量」按列填写：1–20 题填
                <code>5,5,5,5</code>，21–36 题填 <code>5,5,5,1</code>；留空按栏数均分。
              </li>
              <li>
                异形与手写不支持自动定位；每块「预览 / 调格」微调；点底部题卡直接改判。
              </li>
            </ul>
            <div class="omr-shape" aria-hidden="true">
              <div class="omr-shape-card">
                <div class="omr-shape-head">
                  <span>1–20 题</span>
                  <code>5,5,5,5</code>
                </div>
                <div class="omr-shape-cols">
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                </div>
              </div>
              <div class="omr-shape-card">
                <div class="omr-shape-head">
                  <span>21–36 题</span>
                  <code>5,5,5,1</code>
                </div>
                <div class="omr-shape-cols">
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i /><i /><i /><i /><i />
                  </span>
                  <span class="omr-shape-col">
                    <i />
                  </span>
                </div>
              </div>
            </div>
          </div>
          <div class="omr-block">
            <h4 class="sub-title">批量与改判</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                统一分值一键批量应用；逐题分值 / 判分方式在左栏调整；区间覆盖保留逐题设置。
              </li>
              <li>
                改判只替换当前题答案并重算该题与总分；改答案键后需重新识别。
              </li>
              <li>
                <strong>模型即用即选：</strong>工具栏下拉选本次识别模型；选中即保存、下次生效；未选时跟随主判分（顶栏胶囊可切换）。
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 抽样试阅与结果复核 ---------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card workflow-card--wide"
        aria-labelledby="workflow-review-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-review-title" class="card-title">
              抽样试阅与结果复核
            </h3>
            <p class="card-copy">
              试阅复用复核视图：原卷大图在主要位置。
            </p>
          </div>
        </div>
        <div class="omr-grid">
          <div class="omr-block">
            <h4 class="sub-title">抽样试阅</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                先抽 1–N 份（默认 3 份）试阅，可「重新抽样」；「开始试阅 / 重新试阅」只批样卷。
              </li>
              <li>
                试阅得分与问题带入「评分细则讨论」；改完重新试阅，确认后「正式批阅全部」。
              </li>
              <li>
                复用复核视图与需复核清单，隐藏导出与「仅补判分」；选中答卷按项目 + 模式恢复。
              </li>
            </ul>
          </div>
          <div class="omr-block">
            <h4 class="sub-title">结果复核</h4>
            <ul class="guide-list guide-list--tight">
              <li>
                原卷 ↔ 题卡联动：点区域选题、点题卡原卷高亮；缩放 1–4x、拖动平移。
              </li>
              <li>
                主观题默认逐题评分；机读题收进「客观题（已复核）」二级菜单。
              </li>
              <li>
                需复核清单（未作答 / 缺分 / 评分存疑）点选跳卷；改分、旁批或保存后移出，答卷下拉显示「需复核 N 题」。
              </li>
              <li>
                支持逐题分数 / 旁批 / 校正 / 状态 / 备注；保存复核、导出 JSON / Excel。
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- 模型与费用 ------------------------------------------------------------ -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-models-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-models-title" class="card-title">模型与费用</h3>
            <p class="card-copy">
              功能旁下拉即用即选；模型中心三页：实时监控 / 模型与预设 / 用量与费用。
            </p>
          </div>
        </div>
        <ul class="guide-list">
          <li>
            <strong>即用即选：</strong>名册识别、框选、选择题批阅、评分细则、试阅与开始批阅旁都有模型下拉；选中即保存；未选时跟随主判分。
          </li>
          <li>
            <strong>模型与预设：</strong>维护供应商、API、预设与参数（含计费方式）；顶栏胶囊切换主判分；本机地址自动识别为网关。
          </li>
          <li>
            <strong>用量与费用：</strong>按来源统计每次调用，记录带学生与题号；语义日志显示「评分细则讨论」「长期记忆」「参考答案生成」，不套「第…题」。
          </li>
          <li>
            <strong>计费：</strong>按 Token 单价估算；本地模型可选电费：电价（元/度）× 平均功耗（W）× 调用时长；未设价格只统计 Token。
          </li>
          <li>
            <strong>实时监控：</strong>默认首页：预填充 / 解码速度、缓存命中与活跃 / 最近调用；数据来自本机网关 <code>/metrics</code> 与调用追踪。
          </li>
        </ul>
      </section>

      <!-- 长期记忆与提示词 ------------------------------------------------------ -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-memory-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-memory-title" class="card-title">长期记忆与提示词</h3>
            <p class="card-copy">把阅卷习惯写成 Markdown，作为每次阅卷的可复用前缀。</p>
          </div>
        </div>
        <ul class="guide-list">
          <li>
            <strong>提示词页：</strong>「全局设置 → 提示词」维护 Markdown 文档：新建、导入 .md、编辑 / 预览、启用；启用且正文非空才进入前缀。
          </li>
          <li>
            <strong>阅卷助手：</strong>提示词页右侧聊天区；说出习惯或附文档，助手自动新建 / 更新 / 删除文档并保存。
          </li>
          <li>
            <strong>可复用前缀：</strong>启用文档按时间排序，拼成「长期记忆」前缀放在 system prompt 最前，便于缓存；与细则冲突时以细则为准。
          </li>
          <li>
            <strong>注入范围：</strong>评分 / 扣分 / 复评、评分细则讨论、参考答案生成与提示词页；不注入 OCR / 视觉 / OMR / 题号。
          </li>
        </ul>
      </section>

      <!-- 外观、背景与可调侧栏 -------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-appearance-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-appearance-title" class="card-title">
              外观、背景与可调侧栏
            </h3>
            <p class="card-copy">
              主题、背景与侧栏宽度都保存在本机；选完即预览，保存后生效。
            </p>
          </div>
        </div>
        <ul class="guide-list">
          <li>
            <strong>主题与风格：</strong>「全局设置 → 外观」选主题色 / 圆角 / 背景氛围 / 动效；预览即时生效，点「保存外观」写入。
          </li>
          <li>
            <strong>自定义背景：</strong>选图压缩到最长边 1920px 并预览；「背景遮罩」0–90%，越大文字越清晰；「移除背景」清空；「恢复默认外观」清除背景并回默认主题。
          </li>
          <li>
            <strong>仅本机：</strong>不改项目成绩；背景层铺满视口，面板始终在背景之上。
          </li>
          <li>
            <strong>可调侧栏：</strong>拖拽边线调宽，<code>←</code> / <code>→</code> 微调，双击复位；支持导航、身份区、答卷轨道、细则副栏、试阅抽屉、批阅左栏、复核侧栏、记忆栏与模型中心供应商列；宽度存本机。
          </li>
        </ul>
      </section>

      <!-- 关于本程序 ------------------------------------------------------------ -->
      <section
        class="glass-panel settings-card workflow-card"
        aria-labelledby="workflow-about-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-about-title" class="card-title">关于本程序</h3>
            <p class="card-copy">
              版本、致谢、检查更新与提交反馈都在「全局设置 → 关于本程序」。
            </p>
          </div>
        </div>
        <ul class="guide-list">
          <li>
            <strong>品牌与版本：</strong>展示阅流 / GradeFlow 标识、当前版本（0.3.14，沿用既有版本序列）、致谢、MIT 许可与版权。
          </li>
          <li>
            <strong>检查更新：</strong>GitHub Release + 国内镜像；未配置时说明「发布后启用」；配置后显示最新版本、发布说明（过长截断可展开）、GitHub / 国内镜像下载按钮与发布页链接。
          </li>
          <li>
            <strong>提交反馈：</strong>尚未开放时点击「提交反馈」查看说明；开放后一键打开反馈链接（或直接点反馈地址）。
          </li>
        </ul>
      </section>

      <!-- 常见问题 -------------------------------------------------------------- -->
      <section
        class="glass-panel settings-card workflow-card workflow-card--wide"
        aria-labelledby="workflow-faq-title"
      >
        <div class="section-head">
          <span class="section-mark" aria-hidden="true" />
          <div>
            <h3 id="workflow-faq-title" class="card-title">常见问题</h3>
            <p class="card-copy">几个容易卡住的点。</p>
          </div>
        </div>
        <ul class="guide-list faq-list">
          <li>
            <strong>模型调用失败：</strong>先确认模型中心已配置供应商 / 预设并选好模型；未配置时无法调用。
          </li>
          <li>
            <strong>需复核没清零：</strong>选择题改判后移出；主观题改分 / 旁批 / 保存复核后移出；仍旧时重新保存。
          </li>
          <li>
            <strong>长期记忆 / 背景没生效：</strong>确认文档已启用且正文非空、已点「保存外观」；提示词页顶部计数可核对。
          </li>
        </ul>
      </section>
    </div>

    <section class="glass-panel workflow-cta" aria-label="下一步">
      <div class="cta-copy">
        <h3 class="cta-title">准备好开始了吗？</h3>
        <p class="cta-desc">
          先配置 API，再按完整流程完成阅卷；阅卷助手、项目分享包、长期记忆与统计导出都在手边。
        </p>
      </div>
      <div class="cta-actions">
        <n-button type="primary" @click="goProjects">去项目开始阅卷</n-button>
        <n-button secondary @click="goModels">打开模型中心</n-button>
        <n-button secondary @click="goPromptMemory">管理长期记忆</n-button>
        <n-button secondary @click="goAppearance">设置外观与背景</n-button>
        <n-button secondary @click="goAbout">关于本程序</n-button>
      </div>
    </section>
    </template>
  </div>
</template>

<style scoped>
.guide-mode-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  padding: 14px 18px;
  border-radius: 16px;
}

.guide-mode-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.guide-mode-copy strong {
  font-size: 14.5px;
  font-weight: 800;
  color: #0f172a;
}

.guide-mode-copy span {
  font-size: 12.5px;
  color: #64748b;
}

.guide-mode-switch {
  display: inline-flex;
  padding: 3px;
  border-radius: 11px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.1);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.25);
}

.guide-mode-btn {
  padding: 6px 14px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: #334155;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.14s ease;
}

.guide-mode-btn.is-active {
  background: var(--accent, #0e7a7c);
  color: #ffffff;
  box-shadow: 0 2px 6px rgba(var(--accent-rgb, 14, 122, 124), 0.26);
}

.beginner-hero {
  padding: 18px;
  border-radius: 18px;
}

.beginner-step-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.beginner-step-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 18px;
  border-radius: 15px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(255, 255, 255, 0.9);
}

.beginner-step-card.is-highlight {
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.35);
  background: linear-gradient(
    180deg,
    rgba(var(--accent-rgb, 14, 122, 124), 0.06),
    rgba(255, 255, 255, 0.96)
  );
}

.beginner-step-badge {
  align-self: flex-start;
  padding: 2px 10px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 14, 122, 124), 0.12);
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 800;
}

.beginner-step-card h3 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 800;
  color: #0f172a;
}

.beginner-step-card p {
  margin: 0;
  flex: 1 1 auto;
  font-size: 13px;
  line-height: 1.7;
  color: #475569;
}

.beginner-step-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

@media (max-width: 960px) {
  .beginner-step-grid {
    grid-template-columns: 1fr;
  }
}

.settings-workflow {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.workflow-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 14px;
  min-width: 0;
}

.settings-card {
  min-width: 0;
  padding: 16px 18px;
}

.workflow-card--wide {
  grid-column: 1 / -1;
}

.section-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.section-mark {
  flex: none;
  width: 4px;
  height: 17px;
  margin-top: 2px;
  background: linear-gradient(
    180deg,
    var(--accent, #0e7a7c),
    var(--accent-bright, #0f8b8d)
  );
  border-radius: 999px;
}

.card-title {
  margin: 0;
  color: #0f172a;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.4;
}

.card-copy {
  margin: 4px 0 0;
  max-width: 780px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

/* 前置：先到模型中心配置 API ------------------------------------------------ */
.workflow-prereq {
  display: grid;
  gap: 11px;
  min-width: 0;
  padding: 18px 20px;
  background:
    radial-gradient(
      110% 150% at 0% 0%,
      rgba(var(--accent-rgb, 14, 122, 124), 0.16),
      transparent 58%
    ),
    linear-gradient(135deg, rgba(255, 255, 255, 0.95), rgba(240, 253, 250, 0.88));
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.3);
  box-shadow: 0 12px 28px rgba(20, 56, 76, 0.08);
}

.prereq-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.prereq-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  margin-top: 1px;
  padding: 2px 10px;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
  letter-spacing: 0.04em;
  background: linear-gradient(
    135deg,
    var(--accent, #0e7a7c),
    var(--accent-bright, #0f8b8d)
  );
  border-radius: 999px;
  box-shadow: 0 4px 12px rgba(var(--accent-rgb, 14, 122, 124), 0.24);
}

.prereq-copy {
  min-width: 0;
}

.prereq-copy .card-title {
  font-size: 17px;
}

.prereq-steps {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin: 2px 0 0;
  padding: 0;
  list-style: none;
}

.prereq-step {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 9px 10px;
  background: rgba(255, 255, 255, 0.82);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 13px;
}

.prereq-index {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.18);
  border-radius: 50%;
}

.prereq-step-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.prereq-step-copy strong {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.45;
}

.prereq-step-copy span {
  color: #475569;
  font-size: 12px;
  line-height: 1.6;
}

.prereq-advice-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 2px;
}

.prereq-advice-card {
  display: grid;
  gap: 5px;
  padding: 9px 11px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.78);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
}

.prereq-advice-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.prereq-advice-head strong {
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 700;
}

.prereq-advice-card p {
  margin: 0;
  color: #475569;
  font-size: 11.8px;
  line-height: 1.55;
}

.prereq-advice-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
}

.prereq-advice-tag--pro {
  background: rgba(99, 102, 241, 0.12);
  color: #4338ca;
}

.prereq-advice-tag--flash {
  background: rgba(14, 165, 233, 0.12);
  color: #0369a1;
}

.prereq-advice-tag--local {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}

@media (max-width: 900px) {
  .prereq-advice-grid {
    grid-template-columns: 1fr;
  }
}

.prereq-warn {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0;
  padding: 7px 10px;
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.65;
  background: rgba(245, 158, 11, 0.11);
  border: 1px solid rgba(217, 119, 6, 0.2);
  border-radius: 11px;
}

.prereq-warn-mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-top: 1px;
  color: #ffffff;
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
  background: #d97706;
  border-radius: 50%;
}

.prereq-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}

.prereq-tabs-line {
  flex: 1 1 360px;
  min-width: 0;
  margin: 0;
  color: #475569;
  font-size: 12px;
  line-height: 1.65;
}

.prereq-tabs-line strong {
  color: var(--accent-ink, #0f5661);
  font-weight: 700;
}

.prereq-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

/* 推荐阅卷流程：编号步骤卡 ------------------------------------------------ */
.flow-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.flow-step {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
  padding: 9px 11px;
  background: rgba(248, 250, 252, 0.8);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 13px;
}

.flow-index {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 23px;
  height: 23px;
  color: var(--accent-ink, #0f5661);
  font-size: 12px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.16);
  border-radius: 50%;
}

.flow-copy {
  min-width: 0;
}

.flow-title {
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
}

.flow-desc {
  margin: 2px 0 0;
  color: #475569;
  font-size: 12px;
  line-height: 1.6;
}

/* 导航顺序 ---------------------------------------------------------------- */
.nav-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 11px;
}

.nav-chip {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 2px 9px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 999px;
}

.nav-chip--first {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.2);
}

.nav-arrow {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1;
}

/* 短要点列表 -------------------------------------------------------------- */
.guide-list {
  display: grid;
  gap: 7px;
  margin: 11px 0 0;
  padding: 0;
  list-style: none;
}

.guide-list--tight {
  gap: 6px;
  margin-top: 7px;
}

.guide-list li {
  position: relative;
  padding-left: 13px;
  color: #475569;
  font-size: 12.5px;
  line-height: 1.65;
}

.guide-list li::before {
  content: '';
  position: absolute;
  top: 8px;
  left: 2px;
  width: 5px;
  height: 5px;
  background: var(--accent, #0e7a7c);
  border-radius: 50%;
}

.guide-list strong {
  color: #0f172a;
  font-weight: 700;
}

.guide-list code {
  display: inline-block;
  padding: 0 5px;
  color: var(--accent-ink, #0f5661);
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.65;
  background: var(--accent-soft, #e6f6f4);
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.14);
  border-radius: 5px;
}

.faq-list {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 20px;
}

/* 选择题批阅：机读与需复核 ------------------------------------------------- */
.omr-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 10px;
  margin-top: 12px;
}

.omr-block {
  min-width: 0;
  padding: 10px 11px;
  background: rgba(248, 250, 252, 0.8);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 14px;
}

.omr-block--wide {
  grid-column: 1 / -1;
}

.sub-title {
  margin: 0;
  color: #0f172a;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
}

/* 多块题号累加示意：1–20 → 21–36 → 1–36。 */
.range-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 9px;
}

.range-chip {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 1px 8px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 999px;
}

.range-chip--total {
  color: var(--accent-ink, #0f5661);
  background: var(--accent-soft, #e6f6f4);
  border-color: rgba(var(--accent-rgb, 14, 122, 124), 0.16);
}

.range-arrow {
  color: #94a3b8;
  font-size: 12px;
  line-height: 1;
}

/* 异形分栏示意：用 4 列圆点解释 5,5,5,5 / 5,5,5,1。 */
.omr-shape {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 9px;
}

.omr-shape-card {
  min-width: 0;
  padding: 7px 8px 8px;
  background: #ffffff;
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 11px;
}

.omr-shape-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
  color: #64748b;
  font-size: 12px;
  line-height: 1.4;
}

.omr-shape-head code {
  padding: 0 5px;
  color: var(--accent-ink, #0f5661);
  font-family: 'SF Mono', 'JetBrains Mono', 'Consolas', monospace;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.6;
  background: var(--accent-soft, #e6f6f4);
  border-radius: 5px;
}

.omr-shape-cols {
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

.omr-shape-col {
  display: grid;
  gap: 4px;
}

.omr-shape-col i {
  display: block;
  width: 7px;
  height: 7px;
  background: var(--accent, #0e7a7c);
  border-radius: 2px;
  opacity: 0.62;
}

.omr-shape-col:last-child i {
  opacity: 0.95;
}

/* 底部 CTA ---------------------------------------------------------------- */
.workflow-cta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 20px;
}

.cta-copy {
  min-width: 0;
}

.cta-title {
  margin: 0;
  color: #0f172a;
  font-size: 15.5px;
  font-weight: 700;
  line-height: 1.45;
}

.cta-desc {
  margin: 4px 0 0;
  max-width: 680px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.6;
}

.cta-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

/* 圆角与纯白模式下的内部小卡。 */
:global(html[data-radius='round']) .flow-step,
:global(html[data-radius='round']) .omr-block,
:global(html[data-radius='round']) .omr-shape-card,
:global(html[data-radius='round']) .prereq-step,
:global(html[data-radius='round']) .workflow-prereq {
  border-radius: 18px;
}

:global(html[data-surface='plain']) .flow-step,
:global(html[data-surface='plain']) .omr-block,
:global(html[data-surface='plain']) .omr-shape-card,
:global(html[data-surface='plain']) .prereq-step,
:global(html[data-surface='plain']) .workflow-prereq {
  background: #ffffff;
}

@media (max-width: 1180px) {
  .prereq-steps {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 1100px) {
  .workflow-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .workflow-card--wide {
    grid-column: auto;
  }

  .faq-list {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 860px) {
  .flow-grid,
  .omr-grid,
  .omr-shape {
    grid-template-columns: minmax(0, 1fr);
  }

  .omr-block--wide {
    grid-column: auto;
  }
}

@media (max-width: 620px) {
  .prereq-steps {
    grid-template-columns: minmax(0, 1fr);
  }

  .workflow-prereq {
    padding: 15px;
  }
}
</style>
