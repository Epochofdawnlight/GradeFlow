import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ModelRole, WenyanExamConfigInput, WenyanQuestion } from '@preload/contracts';
import type { ServiceBundle } from '@main/services/types';
import { buildErrorClusterContext } from '@main/wenyan/errorReport';
import { getLocalOcrManagerStatus } from '@main/wenyan/localOcrManager';
import { exportProjectBundle } from '@main/services/projectBundleService';
import { exportMarkdownToFile, inspectLocalFile } from './fileSkills';

export type ActionRiskLevel = 'read' | 'write' | 'destructive';

export interface ActionDeepLink {
  label: string;
  uri: string;
}

export interface GradeflowActionResult<T = unknown> {
  ok: boolean;
  data?: T;
  summary: string;
  deepLinks?: ActionDeepLink[];
  error?: { code: string; message: string };
}

export interface GradeflowActionDefinition {
  name: string;
  description: string;
  riskLevel: ActionRiskLevel;
  /** JSON Schema (OpenAI tool parameters format) */
  parameters: Record<string, unknown>;
  execute: (
    services: ServiceBundle,
    args: Record<string, unknown>,
    ctx?: { defaultProjectId?: string },
  ) => Promise<GradeflowActionResult>;
}

function requireProjectId(
  args: Record<string, unknown>,
  ctx?: { defaultProjectId?: string },
): string {
  const pid = String(args.projectId ?? ctx?.defaultProjectId ?? '').trim();
  if (!pid) {
    throw new Error('缺少 projectId，请先选择或指定具体阅卷项目。');
  }
  return pid;
}

function workbenchLink(projectId: string, tab: string, label: string): ActionDeepLink {
  return { label, uri: `gradeflow://workbench/${projectId}?tab=${tab}` };
}

export const GRADEFLOW_ACTIONS: GradeflowActionDefinition[] = [
  {
    name: 'projects.list',
    description: '列出所有阅卷项目及其基本状态（答卷数、已批阅数、更新时间）。',
    riskLevel: 'read',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (services) => {
      const projects = await services.projects.listProjects();
      return {
        ok: true,
        data: projects.map((p) => ({
          id: p.id,
          name: p.name,
          paperCount: p.stats.importedPaperCount,
          gradedCount: p.stats.gradedPaperCount,
          updatedAt: p.updatedAt,
        })),
        summary: `共有 ${projects.length} 个阅卷项目。`,
        deepLinks: [{ label: '查看阅卷项目列表', uri: 'gradeflow://projects' }],
      };
    },
  },
  {
    name: 'projects.create',
    description: '创建一个新的阅卷项目。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '项目名称，如「高一历史12.18周练」' },
      },
      required: ['name'],
    },
    execute: async (services, args) => {
      const name = z.string().trim().min(1).max(120).parse(args.name);
      const basePath = services.app.getDefaultProjectBasePath();
      const created = await services.projects.createProject({ name, basePath });
      return {
        ok: true,
        data: { id: created.id, name: created.name },
        summary: `已创建阅卷项目「${created.name}」（ID: ${created.id}）。`,
        deepLinks: [
          workbenchLink(created.id, 'settings', `打开「${created.name}」项目设置`),
          workbenchLink(created.id, 'workspace', `前往「${created.name}」主观题框选`),
        ],
      };
    },
  },
  {
    name: 'projects.rename',
    description: '重命名指定的阅卷项目。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        name: { type: 'string', description: '新项目名称' },
      },
      required: ['name'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const name = z.string().trim().min(1).max(120).parse(args.name);
      const updated = await services.projects.updateProjectName(projectId, name);
      return {
        ok: true,
        data: { id: updated.id, name: updated.name },
        summary: `已将项目重命名为「${updated.name}」。`,
        deepLinks: [workbenchLink(updated.id, 'settings', '打开项目设置')],
      };
    },
  },
  {
    name: 'projects.delete',
    description: '【危险操作】彻底删除指定阅卷项目及其全部答卷与成绩数据（不可恢复）。',
    riskLevel: 'destructive',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '要删除的项目 ID' },
      },
      required: ['projectId'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const detail = await services.projects.getProjectDetail(projectId);
      await services.projects.deleteProject(projectId);
      return {
        ok: true,
        data: { deletedProjectId: projectId, name: detail.project.name },
        summary: `已彻底删除项目「${detail.project.name}」。`,
        deepLinks: [{ label: '返回阅卷项目列表', uri: 'gradeflow://projects' }],
      };
    },
  },
  {
    name: 'projects.workflow_status',
    description:
      '获取指定项目的全流程实时进度（模型就绪、答卷数、名册绑定、选择题配置、主观题框选、题目细则、批阅/试阅进度、待复核数），用于向老师精准引导下一步。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const detail = await services.projects.getProjectDetail(projectId);
      const papers = await services.projects.listProjectPapers(projectId);
      const state = await services.wenyan.getState(projectId);
      const modelState = services.models.getState();

      const paperCount = papers.length;
      const rosterCount = state.roster.students.length;
      const rosterLinkedCount = state.roster.preview?.rows.filter((r) => Boolean(r.linked)).length ?? 0;
      const omrEnabled = Boolean(state.omr.enabled && state.omr.regions.length > 0);
      const omrGradedCount = state.omrResults.filter((r) => r.status === 'completed').length;
      const questionRegionsCount = state.regions.filter((r) => r.kind === 'question').length;
      const questionCount = state.config.questions.length;
      const manualQuestionCount = state.config.questions.filter(
        (q) => q.type === 'manual' || q.passModeOverride === 'manual',
      ).length;
      const gradedCount = detail.results.filter((r) => Boolean(r.finalResult)).length;
      const reviewedCount = detail.results.filter((r) => Boolean(r.reviewedAt)).length;
      const hasGraderModel = Boolean(modelState.bindings?.grader);

      const steps = {
        modelsReady: hasGraderModel,
        papersImported: paperCount > 0,
        rosterReady: rosterCount > 0,
        omrConfigured: omrEnabled,
        regionsDrawn: questionRegionsCount > 0,
        questionsConfigured: questionCount > 0,
        gradedAny: gradedCount > 0,
        reviewedAny: reviewedCount > 0,
      };

      return {
        ok: true,
        data: {
          projectId,
          projectName: detail.project.name,
          subject: state.config.subject,
          stage: state.config.stage,
          passMode: state.config.passMode,
          recognitionEngine: state.config.recognitionEngine,
          counts: {
            papers: paperCount,
            rosterStudents: rosterCount,
            rosterLinked: rosterLinkedCount,
            omrQuestions: state.omr.questionCount,
            omrGraded: omrGradedCount,
            questionRegions: questionRegionsCount,
            questions: questionCount,
            manualQuestions: manualQuestionCount,
            graded: gradedCount,
            reviewed: reviewedCount,
          },
          activeJob: state.activeJob
            ? {
                id: state.activeJob.id,
                kind: state.activeJob.kind,
                status: state.activeJob.status,
                completed: state.activeJob.completed,
                total: state.activeJob.total,
              }
            : null,
          steps,
        },
        summary: `项目「${detail.project.name}」：答卷 ${paperCount} 份，题目 ${questionCount} 道（纯人工 ${manualQuestionCount} 道），已框选区域 ${questionRegionsCount} 块，已批阅 ${gradedCount} 份，已复核 ${reviewedCount} 份。`,
        deepLinks: [
          workbenchLink(projectId, 'workspace', '主观题框选'),
          workbenchLink(projectId, 'config', '评分细则'),
          workbenchLink(projectId, 'results', '结果复核'),
        ],
      };
    },
  },
  {
    name: 'models.status',
    description: '查询模型中心已配置的供应商、模型预设、各角色绑定及本地 PaddleOCR 就绪状态。',
    riskLevel: 'read',
    parameters: { type: 'object', properties: {} },
    execute: async (services) => {
      const state = services.models.getState();
      const localOcr = (() => {
        try {
          return getLocalOcrManagerStatus(false);
        } catch {
          return null;
        }
      })();
      return {
        ok: true,
        data: {
          providers: state.providers.map((p) => ({
            id: p.id,
            name: p.name,
            baseUrl: p.baseUrl,
            hasApiKey: p.hasApiKey,
          })),
          profiles: state.profiles.map((pr) => ({
            id: pr.id,
            alias: pr.alias,
            modelId: pr.modelId,
            providerId: pr.providerId,
            supportsVision: pr.supportsVision,
            contextLimit: pr.contextLimit,
          })),
          bindings: state.bindings,
          localOcr: localOcr
            ? {
                ready: localOcr.ready,
                running: localOcr.running,
                deviceMode: localOcr.settings.deviceMode,
              }
            : null,
        },
        summary: `已配置 ${state.providers.length} 个供应商、${state.profiles.length} 个模型预设；本地 PaddleOCR ${localOcr?.ready ? '已就绪' : '未安装'}。`,
        deepLinks: [
          { label: '打开模型中心（模型与预设）', uri: 'gradeflow://models?tab=models' },
          { label: '打开本地 OCR 配置', uri: 'gradeflow://models?tab=local-ocr' },
        ],
      };
    },
  },
  {
    name: 'models.bind_role',
    description: '为指定功能角色（grader 主判分 / vision 视觉识别 / omr_qid 机读题号 / rubric_assistant 阅卷助手）绑定模型预设。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ['grader', 'vision', 'omr_qid', 'rubric_assistant'],
        },
        profileId: { type: 'string', description: '模型预设 ID（留空表示解绑）' },
      },
      required: ['role'],
    },
    execute: async (services, args) => {
      const role = z
        .enum(['grader', 'vision', 'omr_qid', 'rubric_assistant'])
        .parse(args.role) as ModelRole;
      const profileId = args.profileId ? String(args.profileId).trim() : null;
      await services.models.setRoleBinding(role, profileId);
      return {
        ok: true,
        data: { role, profileId },
        summary: `已更新角色 ${role} 的模型绑定。`,
        deepLinks: [{ label: '查看模型中心', uri: 'gradeflow://models?tab=models' }],
      };
    },
  },
  {
    name: 'files.inspect',
    description:
      '读取并解析本地文件（支持 .docx 含表格、.pdf 分页预览、.xlsx/.csv 名册表格、.txt/.md/.json 及图片），用于提取试题、参考答案、评分细则或核对名册列。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '本机绝对文件路径' },
        pageStart: { type: 'number', description: 'PDF 起始页（从 1 开始，默认 1）' },
        pageEnd: { type: 'number', description: 'PDF 结束页（默认最多一次 4 页）' },
      },
      required: ['filePath'],
    },
    execute: async (_services, args) => {
      const filePath = z.string().trim().min(1).parse(args.filePath);
      const result = await inspectLocalFile(filePath, {
        pageStart: typeof args.pageStart === 'number' ? args.pageStart : undefined,
        pageEnd: typeof args.pageEnd === 'number' ? args.pageEnd : undefined,
      });
      // Avoid dumping huge base64 strings directly into JSON text summaries unless needed
      const compactData = {
        ...result,
        renderedPages: result.renderedPages?.map((p) => ({
          page: p.page,
          hasImage: true,
        })),
        imageDataUrl: result.imageDataUrl ? '[image_data_url_ready]' : undefined,
      };
      return {
        ok: true,
        data: compactData,
        summary: `已解析文件「${result.fileName}」（${result.kind}${result.pageCount ? `，共 ${result.pageCount} 页` : ''}${result.text ? `，提取 ${result.text.length} 字` : ''}）。`,
      };
    },
  },
  {
    name: 'files.list_dir',
    description:
      '列出本机指定文件夹中的文件与子目录（可按扩展名筛选，如 pdf/docx/xlsx/csv/jpg/png），方便自动发现试卷答案、名册与答卷文件。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        dirPath: { type: 'string', description: '本机文件夹绝对路径' },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: '可选扩展名白名单，如 [".pdf", ".docx", ".xlsx"]',
        },
      },
      required: ['dirPath'],
    },
    execute: async (_services, args) => {
      const dirPath = path.resolve(z.string().trim().min(1).parse(args.dirPath));
      const exts = Array.isArray(args.extensions)
        ? new Set(
            args.extensions.map((e) => {
              const s = String(e).trim().toLowerCase();
              return s.startsWith('.') ? s : `.${s}`;
            }),
          )
        : null;
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      const items = entries
        .filter((ent) => {
          if (!exts || ent.isDirectory()) return true;
          return exts.has(path.extname(ent.name).toLowerCase());
        })
        .slice(0, 120)
        .map((ent) => ({
          name: ent.name,
          fullPath: path.join(dirPath, ent.name),
          isDirectory: ent.isDirectory(),
          ext: ent.isDirectory() ? '' : path.extname(ent.name).toLowerCase(),
        }));
      return {
        ok: true,
        data: { dirPath, count: items.length, items },
        summary: `已扫描目录「${path.basename(dirPath)}」，共找到 ${items.length} 项。`,
      };
    },
  },
  {
    name: 'papers.list',
    description: '列出指定项目的答卷清单（答卷编号、页数、已绑定学生姓名/学号/班级、批阅与复核状态）。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        limit: { type: 'number', description: '最多返回条数，默认 60' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const detail = await services.projects.getProjectDetail(projectId);
      const papers = await services.projects.listProjectPapers(projectId);
      const state = await services.wenyan.getState(projectId);
      const limit = Math.max(1, Math.min(200, Math.round(Number(args.limit) || 60)));
      const resultMap = new Map(detail.results.map((r) => [r.paperId, r]));
      const rosterRowMap = new Map(
        (state.roster.preview?.rows ?? []).map((r) => [r.paperId, r]),
      );
      const list = papers.slice(0, limit).map((p) => {
        const res = resultMap.get(p.id);
        const rr = rosterRowMap.get(p.id);
        const info = res?.finalResult?.studentInfo ?? res?.modelResult?.studentInfo;
        return {
          paperId: p.id,
          paperCode: p.paperCode,
          pageCount: p.pageCount,
          gradingStatus: p.gradingStatus,
          reviewed: Boolean(res?.reviewedAt),
          totalScore: res?.finalResult?.totalScore ?? res?.modelResult?.totalScore ?? null,
          studentName: rr?.current?.studentName || info?.name || '',
          studentId: rr?.current?.studentId || info?.studentId || '',
          className: rr?.current?.className || info?.className || '',
          rosterStatus: rr?.status || 'unmatched',
        };
      });
      return {
        ok: true,
        data: { total: papers.length, shown: list.length, papers: list },
        summary: `项目共 ${papers.length} 份答卷（展示前 ${list.length} 份）。`,
        deepLinks: [workbenchLink(projectId, 'papers', '打开答卷管理')],
      };
    },
  },
  {
    name: 'roster.status',
    description: '查询项目名册绑定统计、待核对/未匹配答卷列表与缺考/未出现学生清单。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const rows = state.roster.preview?.rows ?? [];
      const unmatched = rows
        .filter((r) => !r.linked || r.status !== 'matched')
        .slice(0, 50)
        .map((r) => ({
          paperId: r.paperId,
          paperCode: r.paperCode,
          status: r.status,
          recognizedName: r.current?.studentName || '',
          recognizedId: r.current?.studentId || '',
          recognizedClass: r.current?.className || '',
          suggestedName: r.suggest?.studentName || '',
          suggestedId: r.suggest?.studentId || '',
        }));
      const absent = (state.roster.preview?.absent ?? []).slice(0, 50);
      return {
        ok: true,
        data: {
          studentCount: state.roster.students.length,
          totalRows: rows.length,
          matchedCount: rows.filter((r) => Boolean(r.linked)).length,
          unmatchedCount: unmatched.length,
          absentCount: state.roster.preview?.absent?.length ?? 0,
          unmatched,
          absent,
        },
        summary: `名册共 ${state.roster.students.length} 人；已匹配 ${rows.filter((r) => Boolean(r.linked)).length}/${rows.length} 份，未匹配/待核对 ${unmatched.length} 份，未出现 ${state.roster.preview?.absent?.length ?? 0} 人。`,
        deepLinks: [workbenchLink(projectId, 'roster', '前往名册识别与核对')],
      };
    },
  },
  {
    name: 'identity.start_batch',
    description: '对已框选身份区的全部答卷启动批量身份识别与名册自动匹配任务。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        force: { type: 'boolean', description: '是否强制重新识别已识别过的答卷' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const job = await services.wenyan.startIdentityTask(projectId, {});
      return {
        ok: true,
        data: { jobId: job.id, status: job.status, total: job.total },
        summary: `已启动批量身份识别任务（共 ${job.total} 份答卷）。`,
        deepLinks: [workbenchLink(projectId, 'roster', '前往名册识别查看进度')],
      };
    },
  },
  {
    name: 'roster.import_file',
    description: '从本地 Excel (.xlsx) 或 CSV (.csv) 文件直接导入学生名册到指定项目。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        filePath: { type: 'string', description: '本机名册文件路径（.xlsx 或 .csv）' },
        name: { type: 'string', description: '名册名称（可选，默认取文件名）' },
      },
      required: ['filePath'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const filePath = path.resolve(z.string().trim().min(1).parse(args.filePath));
      const buf = await fs.readFile(filePath);
      const fileName = path.basename(filePath);
      const rosterName = String(args.name ?? '').trim() || fileName.replace(/\.[^.]+$/, '');
      const state = await services.wenyan.importRoster(projectId, {
        fileName,
        contentBase64: buf.toString('base64'),
      });
      const count = state.roster.students.length;
      return {
        ok: true,
        data: { rosterName, totalStudents: count, rosterCount: state.roster.rosters.length },
        summary: `已导入名册「${rosterName}」，当前项目名册共 ${count} 名学生。`,
        deepLinks: [workbenchLink(projectId, 'roster', '前往名册识别')],
      };
    },
  },
  {
    name: 'papers.import',
    description: '从本机文件路径导入答卷（支持单图、逐生 PDF 或批量扫描 PDF）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        filePaths: {
          type: 'array',
          items: { type: 'string' },
          description: '本机图片或 PDF 文件绝对路径列表',
        },
      },
      required: ['filePaths'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const filePaths = z
        .array(z.string().trim().min(1))
        .min(1)
        .max(200)
        .parse(args.filePaths)
        .map((p) => path.resolve(p));
      const imported = await services.projects.importOriginalImages(projectId, filePaths);
      return {
        ok: true,
        data: { importedCount: imported.addedPaperCount, addedPageCount: imported.addedPageCount },
        summary: `已向项目导入 ${imported.addedPaperCount} 份答卷（共 ${imported.addedPageCount} 页）。`,
        deepLinks: [
          workbenchLink(projectId, 'roster', '去名册识别'),
          workbenchLink(projectId, 'workspace', '去主观题框选'),
        ],
      };
    },
  },
  {
    name: 'exam.get_config',
    description: '读取指定项目的考试配置、题目列表、标准答案、评分细则与材料映射。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      return {
        ok: true,
        data: {
          config: state.config,
          omr: {
            enabled: state.omr.enabled,
            questionCount: state.omr.questionCount,
            optionCount: state.omr.optionCount,
            answerKey: state.omr.answerKey,
            regionCount: state.omr.regions.length,
          },
        },
        summary: `已读取考试配置：${state.config.stage || ''}${state.config.subject || ''}，共 ${state.config.questions.length} 道主观题，批阅模式 ${state.config.passMode}，识别引擎 ${state.config.recognitionEngine}。`,
        deepLinks: [workbenchLink(projectId, 'config', '查看评分细则')],
      };
    },
  },
  {
    name: 'exam.update_config',
    description:
      '更新项目考试配置（学科、学段、全局说明、参考答案原文、材料映射、批阅模式 two-pass/single、识别方式 cloud/local、忽略红笔、并发数等）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        subject: { type: 'string' },
        stage: { type: 'string' },
        notes: { type: 'string' },
        referenceText: { type: 'string' },
        materials: { type: 'object' },
        passMode: { type: 'string', enum: ['two-pass', 'single'] },
        recognitionEngine: { type: 'string', enum: ['cloud', 'local'] },
        ignoreRedInk: { type: 'boolean' },
        confidenceThreshold: { type: 'number' },
        rounding: { type: 'number' },
        gradingConcurrency: { type: 'number', description: '批阅并行数 1–8' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const current = state.config;
      const next: WenyanExamConfigInput = {
        subject: args.subject !== undefined ? String(args.subject) : current.subject,
        stage: args.stage !== undefined ? String(args.stage) : current.stage,
        notes: args.notes !== undefined ? String(args.notes) : current.notes,
        referenceText:
          args.referenceText !== undefined
            ? String(args.referenceText)
            : current.referenceText,
        materials:
          args.materials && typeof args.materials === 'object'
            ? (args.materials as Record<string, unknown>)
            : current.materials,
        questions: current.questions,
        confidenceThreshold:
          typeof args.confidenceThreshold === 'number'
            ? args.confidenceThreshold
            : current.confidenceThreshold,
        rounding: typeof args.rounding === 'number' ? args.rounding : current.rounding,
        ignoreRedInk:
          typeof args.ignoreRedInk === 'boolean'
            ? args.ignoreRedInk
            : current.ignoreRedInk,
        recognitionEngine:
          args.recognitionEngine === 'local' || args.recognitionEngine === 'cloud'
            ? args.recognitionEngine
            : current.recognitionEngine,
        passMode:
          args.passMode === 'single' || args.passMode === 'two-pass'
            ? args.passMode
            : current.passMode,
      };
      await services.wenyan.saveConfig(projectId, next);
      if (typeof args.gradingConcurrency === 'number') {
        const detail = await services.projects.getProjectDetail(projectId);
        await services.projects.updateProjectSettings(projectId, {
          ...detail.project.settings,
          gradingConcurrency: Math.max(1, Math.min(8, Math.round(args.gradingConcurrency))),
        });
      }
      return {
        ok: true,
        data: {
          subject: next.subject,
          stage: next.stage,
          passMode: next.passMode,
          recognitionEngine: next.recognitionEngine,
        },
        summary: `已更新项目考试配置（${next.stage || ''}${next.subject || ''}，模式：${next.passMode}，识别：${next.recognitionEngine}）。`,
        deepLinks: [workbenchLink(projectId, 'settings', '查看项目设置')],
      };
    },
  },
  {
    name: 'exam.upsert_questions',
    description:
      '新增或更新指定项目的题目配置（题号、题型、满分、标准答案、评分细则，以及单题独立覆盖 passModeOverride / graderProfileId / ocrProfileId）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '题号，如 21(1)' },
              label: { type: 'string' },
              type: { type: 'string', description: 'ai / exact / numeric / multi / keyword / manual' },
              points: { type: 'number' },
              standard: { type: 'string' },
              rubricText: { type: 'string', description: '评分细则文本' },
              passModeOverride: { type: 'string', enum: ['inherit', 'manual', 'two-pass', 'single'] },
              graderProfileId: { type: 'string' },
              ocrProfileId: { type: 'string' },
            },
            required: ['id'],
          },
        },
      },
      required: ['questions'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const incoming = z
        .array(
          z.object({
            id: z.string().trim().min(1),
            label: z.string().optional(),
            type: z.string().optional(),
            points: z.number().optional(),
            standard: z.string().optional(),
            rubricText: z.string().optional(),
            rubric: z
              .union([z.string(), z.object({ text: z.string().optional() })])
              .optional(),
            passModeOverride: z.enum(['inherit', 'manual', 'two-pass', 'single']).optional(),
            graderProfileId: z.string().optional(),
            ocrProfileId: z.string().optional(),
          }),
        )
        .min(1)
        .parse(args.questions);

      const list: WenyanQuestion[] = JSON.parse(JSON.stringify(state.config.questions));
      for (const item of incoming) {
        const idx = list.findIndex((q) => String(q.id).trim() === item.id);
        const existing = idx >= 0 ? list[idx] : null;
        const isManual = item.passModeOverride === 'manual' || item.type === 'manual';
        const merged: WenyanQuestion = {
          ...(existing ?? {
            id: item.id,
            label: '',
            type: 'ai',
            points: 10,
            standard: '',
            rubric: { text: '' },
          }),
          id: item.id,
          label: item.label !== undefined ? item.label : (existing?.label ?? ''),
          type: isManual ? 'manual' : (item.type ?? existing?.type ?? 'ai'),
          points: item.points !== undefined ? item.points : (existing?.points ?? 10),
          standard: item.standard !== undefined ? item.standard : (existing?.standard ?? ''),
          rubric: {
            text:
              item.rubricText !== undefined
                ? item.rubricText
                : typeof item.rubric === 'string'
                  ? item.rubric
                  : typeof item.rubric?.text === 'string'
                    ? item.rubric.text
                    : (existing?.rubric?.text ?? ''),
          },
          passModeOverride:
            item.passModeOverride === 'inherit'
              ? undefined
              : (item.passModeOverride ?? existing?.passModeOverride),
          graderProfileId:
            item.graderProfileId !== undefined
              ? (item.graderProfileId || undefined)
              : existing?.graderProfileId,
          ocrProfileId:
            item.ocrProfileId !== undefined
              ? (item.ocrProfileId || undefined)
              : existing?.ocrProfileId,
        };
        if (idx >= 0) {
          list[idx] = merged;
        } else {
          list.push(merged);
        }
      }

      await services.wenyan.saveConfig(projectId, {
        ...state.config,
        questions: list,
      });
      return {
        ok: true,
        data: { updatedIds: incoming.map((q) => q.id), totalQuestions: list.length },
        summary: `已更新 ${incoming.length} 道题目（当前共 ${list.length} 道题）。`,
        deepLinks: [
          workbenchLink(projectId, 'config', '查看评分细则'),
          workbenchLink(projectId, 'workspace', '去主观题框选'),
        ],
      };
    },
  },
  {
    name: 'exam.delete_questions',
    description: '【危险操作】删除指定项目中的若干题目配置。',
    riskLevel: 'destructive',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        questionIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['questionIds'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const ids = new Set(z.array(z.string().trim().min(1)).min(1).parse(args.questionIds));
      const state = await services.wenyan.getState(projectId);
      const nextQuestions = state.config.questions.filter((q) => !ids.has(String(q.id).trim()));
      await services.wenyan.saveConfig(projectId, {
        ...state.config,
        questions: nextQuestions,
      });
      return {
        ok: true,
        data: { removedCount: state.config.questions.length - nextQuestions.length },
        summary: `已删除 ${state.config.questions.length - nextQuestions.length} 道题目。`,
        deepLinks: [workbenchLink(projectId, 'config', '查看评分细则')],
      };
    },
  },
  {
    name: 'exam.generate_rubrics',
    description: '调用 AI 根据当前项目的参考答案原文与题目列表自动生成评分细则。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const result = await services.wenyan.generateRubrics(projectId, {});
      return {
        ok: true,
        data: { questionCount: result.config.questions.length },
        summary: `已为 ${result.config.questions.length} 道题自动生成并保存评分细则。`,
        deepLinks: [workbenchLink(projectId, 'config', '查看生成的评分细则')],
      };
    },
  },
  {
    name: 'omr.update_config',
    description: '更新选择题（机读）基础配置：启用状态、题量、答案键与每题默认分值。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        enabled: { type: 'boolean' },
        questionCount: { type: 'number' },
        optionCount: { type: 'number' },
        answerKey: { type: 'string', description: '如 ABCDABCD...' },
        defaultPoint: { type: 'number', description: '每题统一分值（可选）' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const cur = state.omr;
      const questionCount =
        typeof args.questionCount === 'number' ? args.questionCount : cur.questionCount;
      const scores =
        typeof args.defaultPoint === 'number'
          ? Array.from({ length: questionCount }, () => args.defaultPoint as number)
          : cur.scores;
      await services.wenyan.saveOmrConfig(projectId, {
        ...cur,
        enabled: typeof args.enabled === 'boolean' ? args.enabled : cur.enabled,
        questionCount,
        optionCount:
          typeof args.optionCount === 'number' ? args.optionCount : cur.optionCount,
        answerKey:
          args.answerKey !== undefined ? String(args.answerKey) : cur.answerKey,
        scores,
      });
      return {
        ok: true,
        data: { questionCount, answerKeyLen: String(args.answerKey ?? cur.answerKey).length },
        summary: `已更新选择题配置（共 ${questionCount} 题）。`,
        deepLinks: [workbenchLink(projectId, 'omr', '前往选择题批阅（画分区/采样）')],
      };
    },
  },
  {
    name: 'grading.start',
    description: '启动阅卷/试阅/仅补判分/选择题批改任务（异步执行，立即返回任务状态）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        kind: { type: 'string', enum: ['grading', 'trial'] },
        paperIds: { type: 'array', items: { type: 'string' } },
        gradeOnly: { type: 'boolean' },
        omrOnly: { type: 'boolean' },
        forceOcr: { type: 'boolean' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const job = await services.wenyan.startGrading(projectId, {
        kind: args.kind === 'trial' ? 'trial' : 'grading',
        paperIds: Array.isArray(args.paperIds)
          ? args.paperIds.map((x) => String(x))
          : undefined,
        gradeOnly: Boolean(args.gradeOnly),
        omrOnly: Boolean(args.omrOnly),
        forceOcr: Boolean(args.forceOcr),
      });
      return {
        ok: true,
        data: { jobId: job.id, kind: job.kind, status: job.status, total: job.total },
        summary: `已启动${job.kind === 'trial' ? '抽样试阅' : '批阅'}任务（共 ${job.total} 份）。`,
        deepLinks: [
          workbenchLink(projectId, job.kind === 'trial' ? 'trial' : 'results', '查看实时进度与结果'),
        ],
      };
    },
  },
  {
    name: 'grading.status',
    description: '查询当前项目的批阅任务状态、已完成/失败数及最新日志。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const job = state.activeJob ?? state.resumableJob ?? state.recentJobs[0] ?? null;
      return {
        ok: true,
        data: job
          ? {
              id: job.id,
              kind: job.kind,
              status: job.status,
              completed: job.completed,
              failed: job.failed,
              total: job.total,
              progress: job.progress,
              summary: job.summary,
              recentLogs: (job.logs ?? []).slice(-8),
            }
          : null,
        summary: job
          ? `任务状态：${job.status}（已完成 ${job.completed}/${job.total}，失败 ${job.failed}）。`
          : '当前项目尚无批阅任务记录。',
        deepLinks: [workbenchLink(projectId, 'results', '打开结果复核')],
      };
    },
  },
  {
    name: 'grading.pause',
    description: '暂停正在运行的阅卷任务。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        mode: { type: 'string', enum: ['now', 'after-current'] },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      if (!state.activeJob) {
        return { ok: false, summary: '当前没有正在运行的任务。', error: { code: 'NO_ACTIVE_JOB', message: '当前没有正在运行的任务。' } };
      }
      const job = await services.wenyan.pauseTask(projectId, state.activeJob.id, {
        mode: args.mode === 'after-current' ? 'after-current' : 'now',
      });
      return { ok: true, data: { jobId: job.id, status: job.status }, summary: '已请求暂停当前任务。' };
    },
  },
  {
    name: 'grading.resume',
    description: '继续之前暂停或中断的阅卷/试阅/机读/身份识别任务（断点续跑，不重做已完成部分）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        jobId: { type: 'string', description: '可选，留空自动续跑最近可恢复的任务' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const targetJobId = String(args.jobId ?? state.resumableJob?.id ?? '').trim();
      if (!targetJobId) {
        return {
          ok: false,
          summary: '当前没有可续跑的暂停/中断任务。',
          error: { code: 'NO_RESUMABLE_JOB', message: '没有可续跑的任务。' },
        };
      }
      const job = await services.wenyan.resumeTask(projectId, targetJobId);
      return {
        ok: true,
        data: { jobId: job.id, status: job.status, completed: job.completed, total: job.total },
        summary: `已继续任务 ${job.id}（进度 ${job.completed}/${job.total}）。`,
        deepLinks: [workbenchLink(projectId, 'results', '查看进度与结果')],
      };
    },
  },
  {
    name: 'grading.cancel',
    description: '取消当前运行中或暂停中的任务（已完成的答卷结果会保留）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        jobId: { type: 'string', description: '可选，留空自动取消当前活跃或可恢复任务' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const state = await services.wenyan.getState(projectId);
      const targetJobId = String(
        args.jobId ?? state.activeJob?.id ?? state.resumableJob?.id ?? '',
      ).trim();
      if (!targetJobId) {
        return {
          ok: false,
          summary: '当前没有可取消的任务。',
          error: { code: 'NO_CANCELABLE_JOB', message: '没有可取消的任务。' },
        };
      }
      const job = await services.wenyan.cancelGrading(projectId, targetJobId);
      return {
        ok: true,
        data: { jobId: job.id, status: job.status },
        summary: `已取消任务 ${job.id}（已完成答卷结果已保留）。`,
      };
    },
  },
  {
    name: 'results.summary',
    description: '获取项目的成绩统计摘要（均分、最高/最低分、各题得分率、待复核数与标杆例卷数）。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const analytics = await services.wenyan.getAnalytics(projectId);
      return {
        ok: true,
        data: analytics,
        summary: `已统计 ${analytics.summary.count} 份答卷，均分 ${analytics.summary.average.toFixed(1)}，最高 ${analytics.summary.max}，最低 ${analytics.summary.min}。`,
        deepLinks: [
          workbenchLink(projectId, 'analytics', '打开统计与导出'),
          workbenchLink(projectId, 'results', '打开结果复核'),
        ],
      };
    },
  },
  {
    name: 'results.error_cluster_data',
    description:
      '聚合全班各题失分统计、客观题高频错题、主观题高频失分得分点及匿名高/低分典型作答样本，供阅卷助手生成定制化的讲评课错因分析报告、讲评 PPT 大纲或针对性练习。',
    riskLevel: 'read',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const detail = await services.projects.getProjectDetail(projectId);
      const papers = await services.projects.listProjectPapers(projectId);
      const state = await services.wenyan.getState(projectId);
      const ctxData = buildErrorClusterContext({
        projectName: detail.project.name,
        config: state.config,
        papers,
        results: detail.results,
        rawResults: state.results,
      });
      return {
        ok: true,
        data: ctxData,
        summary: `已聚合 ${ctxData.studentCount} 份答卷的错因与匿名样本（主观题 ${ctxData.subjectiveQuestionCount} 道，客观题 ${ctxData.objectiveQuestionCount} 道）。`,
        deepLinks: [workbenchLink(projectId, 'analytics', '查看统计与导出')],
      };
    },
  },
  {
    name: 'results.review_question',
    description: '单题原子改分、写教师备注或标记/取消标杆例卷（isAnchor），不误标同卷其他题目。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        paperId: { type: 'string' },
        questionId: { type: 'string' },
        score: { type: 'number' },
        teacherNote: { type: 'string' },
        isAnchor: { type: 'boolean' },
      },
      required: ['paperId', 'questionId', 'score'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const updated = await services.wenyan.reviewQuestionScore(projectId, {
        paperId: z.string().min(1).parse(args.paperId),
        questionId: z.string().min(1).parse(args.questionId),
        score: z.number().min(0).parse(args.score),
        teacherNote: typeof args.teacherNote === 'string' ? args.teacherNote : undefined,
        isAnchor: typeof args.isAnchor === 'boolean' ? args.isAnchor : undefined,
      });
      return {
        ok: true,
        data: {
          paperId: updated.paperId,
          totalScore: updated.finalResult?.totalScore ?? 0,
        },
        summary: `已更新答卷 ${updated.paperId} 第 ${String(args.questionId)} 题为 ${String(args.score)} 分。`,
        deepLinks: [workbenchLink(projectId, 'results', '打开结果复核')],
      };
    },
  },
  {
    name: 'files.export_markdown',
    description: '将生成的讲评课报告、错因分析或教学大纲保存为本机 Markdown (.md) 文件。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: '目标 .md 文件绝对路径' },
        content: { type: 'string', description: 'Markdown 正文内容' },
      },
      required: ['outputPath', 'content'],
    },
    execute: async (_services, args) => {
      const outputPath = z.string().trim().min(1).parse(args.outputPath);
      const content = z.string().min(1).parse(args.content);
      const saved = await exportMarkdownToFile(outputPath, content);
      return {
        ok: true,
        data: saved,
        summary: `已保存 Markdown 文档至 ${saved.outputPath}。`,
      };
    },
  },
  {
    name: 'export.excel',
    description: '导出项目成绩 Excel 表格到指定本机路径。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        outputPath: { type: 'string', description: '目标 .xlsx 绝对路径' },
      },
      required: ['outputPath'],
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const targetPath = path.resolve(z.string().trim().min(1).parse(args.outputPath));
      const outPath = await services.projects.exportResultsExcel(projectId, {
        targetPath,
      });
      return {
        ok: true,
        data: { outputPath: outPath },
        summary: `已导出成绩 Excel 至 ${outPath}。`,
        deepLinks: [workbenchLink(projectId, 'analytics', '打开统计与导出')],
      };
    },
  },
  {
    name: 'export.diagnostic_cards_pdf',
    description:
      '导出横向 A4 按班成绩与失分反馈表 PDF（默认仅显示学号以保护隐私，可传 includeStudentName: true 显示姓名；留空 outputPath 则弹出保存对话框）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        outputPath: { type: 'string', description: '目标 .pdf 绝对路径（可选）' },
        includeStudentName: {
          type: 'boolean',
          description: '是否在反馈表中显示学生姓名（默认 false，仅显示学号）',
        },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const outputPath = typeof args.outputPath === 'string' && args.outputPath.trim()
        ? path.resolve(args.outputPath.trim())
        : undefined;
      const includeStudentName = Boolean(args.includeStudentName);
      const res = await services.wenyan.exportDiagnosticCardsPdf(projectId, outputPath, {
        includeStudentName,
      });
      if (res.canceled) {
        return { ok: false, summary: '用户已取消导出。', error: { code: 'CANCELED', message: '用户已取消导出。' } };
      }
      return {
        ok: true,
        data: res,
        summary: `已导出 ${res.cardCount} 名学生的横向 A4 班级成绩与失分反馈表（共 ${res.pageCount} 页${includeStudentName ? '，含姓名' : '，仅学号'}）至 ${res.outputPath}。`,
        deepLinks: [workbenchLink(projectId, 'analytics', '打开统计与导出')],
      };
    },
  },
  {
    name: 'bundle.export',
    description:
      '将当前项目打包导出为 .gfproj 项目分享包，方便传给同组老师直接导入复用（mode: template 仅含配置/细则/框选模板，full 含全部答卷与成绩）。',
    riskLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        mode: { type: 'string', enum: ['template', 'full'], description: '默认 full' },
        outputPath: { type: 'string', description: '目标 .gfproj 路径（留空弹出保存框）' },
      },
    },
    execute: async (services, args, ctx) => {
      const projectId = requireProjectId(args, ctx);
      const includePapers = args.mode !== 'template';
      const res = await exportProjectBundle(services.projects, projectId, {
        includePapers,
      });
      if (res.canceled) {
        return { ok: false, summary: '用户已取消导出项目包。', error: { code: 'CANCELED', message: '用户已取消导出。' } };
      }
      return {
        ok: true,
        data: res,
        summary: `已导出${includePapers ? '完整项目包' : '配置模板包'}（含 ${res.fileCount} 个文件）至 ${res.outputPath}。`,
        deepLinks: [workbenchLink(projectId, 'settings', '打开项目设置')],
      };
    },
  },
];

const ACTION_MAP = new Map(GRADEFLOW_ACTIONS.map((a) => [a.name, a]));

export function listGradeflowActions(): Array<{
  name: string;
  description: string;
  riskLevel: ActionRiskLevel;
  parameters: Record<string, unknown>;
}> {
  return GRADEFLOW_ACTIONS.map(({ name, description, riskLevel, parameters }) => ({
    name,
    description,
    riskLevel,
    parameters,
  }));
}

export function getGradeflowAction(name: string): GradeflowActionDefinition | null {
  return ACTION_MAP.get(name) ?? null;
}

export async function executeGradeflowAction(
  services: ServiceBundle,
  name: string,
  args: Record<string, unknown> = {},
  ctx?: { defaultProjectId?: string; allowDestructive?: boolean },
): Promise<GradeflowActionResult> {
  const action = ACTION_MAP.get(name);
  if (!action) {
    return {
      ok: false,
      summary: `未知动作：${name}`,
      error: { code: 'UNKNOWN_ACTION', message: `未注册的动作名称：${name}` },
    };
  }
  if (action.riskLevel === 'destructive' && !ctx?.allowDestructive) {
    return {
      ok: false,
      summary: `操作「${name}」属于不可逆危险操作，需要用户二次确认后才能执行。`,
      error: {
        code: 'APPROVAL_REQUIRED',
        message: `操作 ${name} 需要用户二次确认（CLI 请传入 --yes）。`,
      },
    };
  }
  try {
    return await action.execute(services, args ?? {}, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      summary: `执行 ${name} 失败：${message}`,
      error: { code: 'ACTION_FAILED', message },
    };
  }
}
