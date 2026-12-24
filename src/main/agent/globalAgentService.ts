import { nanoid } from 'nanoid';
import { getDatabase } from '@main/database/client';
import type { LlmClient } from '@main/llm/llmClient';
import type { ModelRegistry } from '@main/llm/registry';
import type { ServiceBundle } from '@main/services/types';
import { getPromptMemoryPrefix } from '@main/services/promptMemoryService';
import {
  executeGradeflowAction,
  getGradeflowAction,
  listGradeflowActions,
  type ActionDeepLink,
  type ActionRiskLevel,
} from './gradeflowActions';
import { inspectLocalFile } from './fileSkills';

export interface AgentToolStep {
  id: string;
  action: string;
  riskLevel: ActionRiskLevel;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error' | 'awaiting_approval' | 'rejected';
  summary: string;
  deepLinks?: ActionDeepLink[];
}

export interface AgentPendingApproval {
  id: string;
  action: string;
  args: Record<string, unknown>;
  summary: string;
  resolved?: 'approved' | 'rejected';
}

export interface AgentAttachmentInput {
  name: string;
  filePath?: string;
  mimeType?: string;
  dataUrl?: string;
  text?: string;
}

export interface AgentMessageView {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  toolSteps: AgentToolStep[];
  pendingApproval: AgentPendingApproval | null;
  attachments: Array<{ name: string; filePath?: string }>;
  createdAt: string;
}

export interface AgentSessionView {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentStreamEvent {
  sessionId: string;
  type: 'step' | 'done' | 'error';
  step?: AgentToolStep;
  message?: AgentMessageView;
  error?: string;
}

const MAX_TOOL_TURNS = 12;

function ensureAgentTables(): void {
  const db = getDatabase().$client;
  db.exec(`
    CREATE TABLE IF NOT EXISTS global_agent_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '新对话',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_global_agent_sessions_project
      ON global_agent_sessions(project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS global_agent_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES global_agent_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_steps_json TEXT NOT NULL DEFAULT '[]',
      pending_approval_json TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_global_agent_messages_session
      ON global_agent_messages(session_id, created_at ASC);
  `);
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function extractToolCallsFromText(
  text: string,
): Array<{ action: string; args: Record<string, unknown> }> {
  const calls: Array<{ action: string; args: Record<string, unknown> }> = [];
  const regex = /```gradeflow-tool\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as {
        action?: string;
        args?: Record<string, unknown>;
      };
      if (parsed && typeof parsed.action === 'string' && parsed.action.trim()) {
        calls.push({
          action: parsed.action.trim(),
          args:
            parsed.args && typeof parsed.args === 'object' ? parsed.args : {},
        });
      }
    } catch {
      // ignore malformed block
    }
  }
  return calls;
}

function stripToolBlocks(text: string): string {
  return text.replace(/```gradeflow-tool[\s\S]*?```/gi, '').trim();
}

export class GlobalAgentService {
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly services: ServiceBundle,
    private readonly registry: ModelRegistry,
    private readonly llmClient: LlmClient,
  ) {
    ensureAgentTables();
  }

  onEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  listSessions(projectId: string): AgentSessionView[] {
    const db = getDatabase().$client;
    const rows = db
      .prepare(
        `SELECT id, project_id as projectId, title, created_at as createdAt, updated_at as updatedAt
         FROM global_agent_sessions
         WHERE project_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as AgentSessionView[];
    return rows;
  }

  createSession(projectId: string, title = '新对话'): AgentSessionView {
    const db = getDatabase().$client;
    const now = new Date().toISOString();
    const id = `ags_${nanoid(12)}`;
    db.prepare(
      `INSERT INTO global_agent_sessions (id, project_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(id, projectId, title, now, now);
    return { id, projectId, title, createdAt: now, updatedAt: now };
  }

  deleteSession(sessionId: string): void {
    const db = getDatabase().$client;
    db.prepare('DELETE FROM global_agent_sessions WHERE id = ?').run(sessionId);
  }

  listMessages(sessionId: string): AgentMessageView[] {
    const db = getDatabase().$client;
    const rows = db
      .prepare(
        `SELECT id, session_id as sessionId, role, content,
                tool_steps_json as toolStepsJson,
                pending_approval_json as pendingApprovalJson,
                attachments_json as attachmentsJson,
                created_at as createdAt
         FROM global_agent_messages
         WHERE session_id = ?
         ORDER BY created_at ASC`,
      )
      .all(sessionId) as Array<{
      id: string;
      sessionId: string;
      role: 'user' | 'assistant';
      content: string;
      toolStepsJson: string;
      pendingApprovalJson: string | null;
      attachmentsJson: string;
      createdAt: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      sessionId: row.sessionId,
      role: row.role,
      content: row.content,
      toolSteps: parseJsonSafe<AgentToolStep[]>(row.toolStepsJson, []),
      pendingApproval: parseJsonSafe<AgentPendingApproval | null>(
        row.pendingApprovalJson,
        null,
      ),
      attachments: parseJsonSafe<Array<{ name: string; filePath?: string }>>(
        row.attachmentsJson,
        [],
      ),
      createdAt: row.createdAt,
    }));
  }

  abortSession(sessionId: string): void {
    const ctrl = this.controllers.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      this.controllers.delete(sessionId);
    }
  }

  private saveMessage(msg: AgentMessageView): void {
    const db = getDatabase().$client;
    db.prepare(
      `INSERT INTO global_agent_messages
       (id, session_id, role, content, tool_steps_json, pending_approval_json, attachments_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      msg.id,
      msg.sessionId,
      msg.role,
      msg.content,
      JSON.stringify(msg.toolSteps),
      msg.pendingApproval ? JSON.stringify(msg.pendingApproval) : null,
      JSON.stringify(msg.attachments),
      msg.createdAt,
    );
    db.prepare('UPDATE global_agent_sessions SET updated_at = ? WHERE id = ?').run(
      msg.createdAt,
      msg.sessionId,
    );
  }

  private async buildSystemPrompt(projectId: string): Promise<string> {
    const workflowRes = await executeGradeflowAction(
      this.services,
      'projects.workflow_status',
      { projectId },
      { defaultProjectId: projectId },
    );
    const modelsRes = await executeGradeflowAction(
      this.services,
      'models.status',
      {},
      { defaultProjectId: projectId },
    );
    const memoryPrefix = getPromptMemoryPrefix();
    const actionCatalog = listGradeflowActions()
      .map(
        (a) =>
          `- ${a.name} [${a.riskLevel}]: ${a.description} | params: ${JSON.stringify(a.parameters)}`,
      )
      .join('\n');

    return [
      memoryPrefix ? `${memoryPrefix}\n\n---\n` : '',
      '你是「阅流（GradeFlow）」的全权限 AI 阅卷总控 Agent。你的工作方式类似专业的自主任务代理（先查清当前状态、制定简洁步骤、连续调用工具执行并验证结果，再给出清晰汇报），服务对象是一线中学教师（可能完全不懂技术细节），你需要：',
      '1. **能帮老师自动完成的操作全部通过调用工具直接完成**：扫描本机目录 (`files.list_dir`)、解析 Word/PDF/Excel 文件 (`files.inspect`)、配置题目与评分细则、导入名册/答卷、检查未匹配学生 (`roster.status`)、启动/暂停/续跑/取消批阅或身份识别任务、聚合错因数据生成讲评课报告、导出成绩 Excel、导出横向 A4 按班成绩与失分反馈表 PDF（默认仅学号，支持含姓名）以及导出 `.gfproj` 项目分享包。',
      '2. **当遇到必须由老师亲自动手的环节**（如配置 API 密钥、在原卷上框选身份区、框选选择题题号区与填涂/手写区、框选主观题区域、人工复核低把握题、用按题流水线批改「仅人工」题），你必须一步步清晰指引，并在回复中附带**可点击的站内直达超链接**（严格使用 `gradeflow://` 协议）：',
      `   - 项目设置：[打开项目设置](gradeflow://workbench/${projectId}?tab=settings)`,
      `   - 答卷管理：[前往答卷管理](gradeflow://workbench/${projectId}?tab=papers)`,
      `   - 名册识别：[前往名册识别](gradeflow://workbench/${projectId}?tab=roster)`,
      `   - 选择题批阅：[前往选择题批阅](gradeflow://workbench/${projectId}?tab=omr)`,
      `   - 主观题框选：[前往主观题框选](gradeflow://workbench/${projectId}?tab=workspace)`,
      `   - 评分细则：[查看评分细则](gradeflow://workbench/${projectId}?tab=config)`,
      `   - 抽样试阅：[前往抽样试阅](gradeflow://workbench/${projectId}?tab=trial)`,
      `   - 结果复核 / 按题流水线：[前往结果复核](gradeflow://workbench/${projectId}?tab=results)`,
      `   - 统计与导出：[前往统计与导出](gradeflow://workbench/${projectId}?tab=analytics)`,
      '   - 模型与预设：[去模型中心配置 API](gradeflow://models?tab=models)',
      '   - 本地 PaddleOCR：[去配置本地 PaddleOCR](gradeflow://models?tab=local-ocr)',
      '   - 新建/切换项目：[前往阅卷项目](gradeflow://projects)',
      '3. **调用工具格式**：当你需要调用一个或多个工具时，在回复中输出以下 fenced 代码块（可连续输出多个，调用完工具后系统会把结果返回给你，再由你继续下一步或向老师汇总）：',
      '```gradeflow-tool',
      '{"action": "动作名", "args": { ... }}',
      '```',
      '4. **危险操作（标注为 `[destructive]`）**：当你发起删除项目或删除题目等危险操作时，系统会自动挂起并弹出二次确认卡请老师确认，你只需说明影响范围即可。',
      '5. **生成讲评课错因报告时**：先调用 `results.error_cluster_data` 获取真实统计与匿名作答样本，再严格基于真实数据撰写清晰、可直接上课使用的 Markdown 讲评提纲；如老师要求保存为文件，再调用 `files.export_markdown`。',
      '6. **理科卷与画图题模式建议**：当识别到考试属于理科（数学、物理、化学、生物、地理读图等）或包含作图、几何、受力分析、电路/光路图、复杂公式推导题时，务必主动提醒老师：这类题建议设为「单次调用 (`single`)」并选用能力较强的多模态视觉模型，避免两步文字识别丢失图形与公式结构；经老师同意后可直接调用工具为其切换。',
      '',
      `【当前绑定项目实时状态】\n${JSON.stringify(workflowRes.data ?? {}, null, 2)}`,
      '',
      `【当前模型与本地 OCR 状态】\n${JSON.stringify(modelsRes.data ?? {}, null, 2)}`,
      '',
      `【可用工具清单】\n${actionCatalog}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  async sendMessage(input: {
    sessionId: string;
    projectId: string;
    content: string;
    attachments?: AgentAttachmentInput[];
  }): Promise<AgentMessageView> {
    const db = getDatabase().$client;
    const session = db
      .prepare('SELECT id, project_id as projectId, title FROM global_agent_sessions WHERE id = ?')
      .get(input.sessionId) as { id: string; projectId: string; title: string } | undefined;
    if (!session) {
      throw new Error('会话不存在，请新建对话。');
    }

    const projectId = input.projectId || session.projectId;
    const attachments = input.attachments ?? [];
    const now = new Date().toISOString();

    // Update default session title from first user message
    if (session.title === '新对话' && input.content.trim()) {
      const nextTitle = input.content.trim().replace(/\s+/g, ' ').slice(0, 24);
      db.prepare('UPDATE global_agent_sessions SET title = ? WHERE id = ?').run(
        nextTitle,
        session.id,
      );
    }

    const userMsg: AgentMessageView = {
      id: `agm_${nanoid(12)}`,
      sessionId: session.id,
      role: 'user',
      content: input.content.trim(),
      toolSteps: [],
      pendingApproval: null,
      attachments: attachments.map((a) => ({ name: a.name, filePath: a.filePath })),
      createdAt: now,
    };
    this.saveMessage(userMsg);

    const snapshot = this.registry.resolveRole('rubric_assistant');
    const systemPrompt = await this.buildSystemPrompt(projectId);
    const history = this.listMessages(session.id).slice(-14);

    // Prepare user content with attachment context
    const attachmentHints: string[] = [];
    const imageBlocks: Array<{ type: 'image_url'; image_url: { url: string; detail: 'high' } }> = [];
    for (const att of attachments) {
      if (att.filePath) {
        attachmentHints.push(`- 附件「${att.name}」本机路径：${att.filePath}`);
        if (/\.(docx|txt|md|csv)$/i.test(att.name)) {
          try {
            const inspected = await inspectLocalFile(att.filePath, { maxChars: 12000 });
            if (inspected.text) {
              attachmentHints.push(`  文件内容摘录：\n${inspected.text.slice(0, 6000)}`);
            }
          } catch {
            // Agent can still call files.inspect
          }
        }
      } else if (att.text) {
        attachmentHints.push(`- 附件「${att.name}」文本内容：\n${att.text.slice(0, 6000)}`);
      }
      if (att.dataUrl && snapshot.profile.supportsVision) {
        imageBlocks.push({
          type: 'image_url',
          image_url: { url: att.dataUrl, detail: 'high' },
        });
      }
    }

    const llmMessages: Array<Record<string, unknown>> = [
      { role: 'system', content: systemPrompt },
    ];
    for (const msg of history.slice(0, -1)) {
      llmMessages.push({
        role: msg.role,
        content: msg.content,
      });
    }
    const latestUserText = [
      input.content.trim(),
      attachmentHints.length ? `\n\n【本次随消息附带的文件】\n${attachmentHints.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('');
    llmMessages.push({
      role: 'user',
      content: imageBlocks.length
        ? [{ type: 'text', text: latestUserText }, ...imageBlocks]
        : latestUserText,
    });

    const controller = new AbortController();
    this.controllers.set(session.id, controller);

    const toolSteps: AgentToolStep[] = [];
    let pendingApproval: AgentPendingApproval | null = null;
    let finalText = '';

    try {
      for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
        if (controller.signal.aborted) {
          finalText = finalText || '已停止本次生成。';
          break;
        }
        const reply = await this.llmClient.complete(snapshot, {
          messages: llmMessages,
          temperature: 0.25,
          maxTokens: 4096,
          signal: controller.signal,
          source: 'wenyan-rubric',
          label: '阅卷总控助手',
        });
        const rawContent = String(reply.content ?? '').trim();
        const calls = extractToolCallsFromText(rawContent);

        if (!calls.length) {
          finalText = rawContent || '已完成处理。';
          break;
        }

        const turnResults: string[] = [];
        let haltedForApproval = false;

        for (const call of calls) {
          const def = getGradeflowAction(call.action);
          const step: AgentToolStep = {
            id: `step_${nanoid(8)}`,
            action: call.action,
            riskLevel: def?.riskLevel ?? 'read',
            args: call.args,
            status: 'running',
            summary: `正在执行 ${call.action}…`,
          };
          toolSteps.push(step);
          this.emit({ sessionId: session.id, type: 'step', step });

          if (def && def.riskLevel === 'destructive') {
            step.status = 'awaiting_approval';
            step.summary = `等待确认危险操作：${call.action}`;
            pendingApproval = {
              id: `apr_${nanoid(8)}`,
              action: call.action,
              args: call.args,
              summary: `即将执行不可逆操作「${call.action}」（参数：${JSON.stringify(call.args)}），请确认是否继续。`,
            };
            this.emit({ sessionId: session.id, type: 'step', step });
            haltedForApproval = true;
            break;
          }

          const res = await executeGradeflowAction(
            this.services,
            call.action,
            call.args,
            { defaultProjectId: projectId },
          );
          step.status = res.ok ? 'done' : 'error';
          step.summary = res.summary;
          step.deepLinks = res.deepLinks;
          this.emit({ sessionId: session.id, type: 'step', step });
          turnResults.push(
            `工具 ${call.action} 执行结果：${JSON.stringify(res).slice(0, 12000)}`,
          );
        }

        if (haltedForApproval) {
          finalText =
            stripToolBlocks(rawContent) ||
            '该操作属于不可逆的危险操作，请在下方确认卡片中点击「确认执行」或「取消」。';
          break;
        }

        llmMessages.push({ role: 'assistant', content: rawContent });
        llmMessages.push({
          role: 'user',
          content: `【系统回传工具执行结果】\n${turnResults.join('\n\n')}\n\n请基于以上结果继续下一步操作，或向老师清晰总结并给出必要的 gradeflow:// 跳转链接。`,
        });

        if (turn === MAX_TOOL_TURNS - 1) {
          finalText =
            stripToolBlocks(rawContent) ||
            '已完成多步操作，请查看上方工具执行记录。';
        }
      }
    } finally {
      this.controllers.delete(session.id);
    }

    const assistantMsg: AgentMessageView = {
      id: `agm_${nanoid(12)}`,
      sessionId: session.id,
      role: 'assistant',
      content: finalText,
      toolSteps,
      pendingApproval,
      attachments: [],
      createdAt: new Date().toISOString(),
    };
    this.saveMessage(assistantMsg);
    this.emit({ sessionId: session.id, type: 'done', message: assistantMsg });
    return assistantMsg;
  }

  async resolveApproval(input: {
    sessionId: string;
    messageId: string;
    approvalId: string;
    approved: boolean;
  }): Promise<AgentMessageView> {
    const db = getDatabase().$client;
    const session = db
      .prepare('SELECT id, project_id as projectId FROM global_agent_sessions WHERE id = ?')
      .get(input.sessionId) as { id: string; projectId: string } | undefined;
    if (!session) throw new Error('会话不存在。');

    const row = db
      .prepare(
        `SELECT id, pending_approval_json as pendingApprovalJson, tool_steps_json as toolStepsJson
         FROM global_agent_messages WHERE id = ? AND session_id = ?`,
      )
      .get(input.messageId, input.sessionId) as
      | { id: string; pendingApprovalJson: string | null; toolStepsJson: string }
      | undefined;
    if (!row) throw new Error('未找到待确认消息。');

    const approval = parseJsonSafe<AgentPendingApproval | null>(
      row.pendingApprovalJson,
      null,
    );
    if (!approval || approval.id !== input.approvalId) {
      throw new Error('确认项不存在或已过期。');
    }

    const steps = parseJsonSafe<AgentToolStep[]>(row.toolStepsJson, []);
    approval.resolved = input.approved ? 'approved' : 'rejected';

    let replyContent = '';
    const followSteps: AgentToolStep[] = [];

    if (!input.approved) {
      for (const s of steps) {
        if (s.status === 'awaiting_approval') {
          s.status = 'rejected';
          s.summary = `用户已取消危险操作：${s.action}`;
        }
      }
      replyContent = `已取消危险操作「${approval.action}」，未对数据做任何更改。`;
    } else {
      const res = await executeGradeflowAction(
        this.services,
        approval.action,
        approval.args,
        { defaultProjectId: session.projectId, allowDestructive: true },
      );
      for (const s of steps) {
        if (s.status === 'awaiting_approval') {
          s.status = res.ok ? 'done' : 'error';
          s.summary = res.summary;
          s.deepLinks = res.deepLinks;
        }
      }
      followSteps.push({
        id: `step_${nanoid(8)}`,
        action: approval.action,
        riskLevel: 'destructive',
        args: approval.args,
        status: res.ok ? 'done' : 'error',
        summary: res.summary,
        deepLinks: res.deepLinks,
      });
      const linksMd = (res.deepLinks ?? [])
        .map((l) => `[${l.label}](${l.uri})`)
        .join(' · ');
      replyContent = `${res.ok ? '已确认并执行' : '执行失败'}：${res.summary}${linksMd ? `\n\n${linksMd}` : ''}`;
    }

    db.prepare(
      `UPDATE global_agent_messages
       SET pending_approval_json = ?, tool_steps_json = ?
       WHERE id = ?`,
    ).run(JSON.stringify(approval), JSON.stringify(steps), row.id);

    const followMsg: AgentMessageView = {
      id: `agm_${nanoid(12)}`,
      sessionId: session.id,
      role: 'assistant',
      content: replyContent,
      toolSteps: followSteps,
      pendingApproval: null,
      attachments: [],
      createdAt: new Date().toISOString(),
    };
    this.saveMessage(followMsg);
    this.emit({ sessionId: session.id, type: 'done', message: followMsg });
    return followMsg;
  }
}
