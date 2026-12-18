import { BrowserWindow, ipcMain } from 'electron';
import { z } from 'zod';
import type { GlobalAgentService } from '@main/agent/globalAgentService';
import {
  executeGradeflowAction,
  listGradeflowActions,
} from '@main/agent/gradeflowActions';
import type { ServiceBundle } from '@main/services/types';

const idSchema = z.string().trim().min(1).max(120);

const sendSchema = z.object({
  sessionId: idSchema,
  projectId: idSchema,
  content: z.string().max(40_000),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1).max(260),
        filePath: z.string().max(1000).optional(),
        mimeType: z.string().max(120).optional(),
        dataUrl: z.string().max(6 * 1024 * 1024).optional(),
        text: z.string().max(300_000).optional(),
      }),
    )
    .max(8)
    .optional(),
});

const approvalSchema = z.object({
  sessionId: idSchema,
  messageId: idSchema,
  approvalId: idSchema,
  approved: z.boolean(),
});

export function registerAgentIpc(
  services: ServiceBundle,
  agentService: GlobalAgentService,
): void {
  agentService.onEvent((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('agent:event', event);
      }
    }
  });

  ipcMain.handle('agent:list-sessions', (_e, projectId) =>
    agentService.listSessions(idSchema.parse(projectId)),
  );
  ipcMain.handle('agent:create-session', (_e, projectId, title) =>
    agentService.createSession(
      idSchema.parse(projectId),
      typeof title === 'string' && title.trim() ? title.trim().slice(0, 60) : '新对话',
    ),
  );
  ipcMain.handle('agent:delete-session', (_e, sessionId) =>
    agentService.deleteSession(idSchema.parse(sessionId)),
  );
  ipcMain.handle('agent:list-messages', (_e, sessionId) =>
    agentService.listMessages(idSchema.parse(sessionId)),
  );
  ipcMain.handle('agent:send', (_e, payload) =>
    agentService.sendMessage(sendSchema.parse(payload)),
  );
  ipcMain.handle('agent:abort', (_e, sessionId) =>
    agentService.abortSession(idSchema.parse(sessionId)),
  );
  ipcMain.handle('agent:resolve-approval', (_e, payload) =>
    agentService.resolveApproval(approvalSchema.parse(payload)),
  );
  ipcMain.handle('agent:workflow-status', (_e, projectId) =>
    executeGradeflowAction(
      services,
      'projects.workflow_status',
      { projectId: idSchema.parse(projectId) },
      { defaultProjectId: idSchema.parse(projectId) },
    ),
  );
  ipcMain.handle('agent:list-actions', () => listGradeflowActions());
}
