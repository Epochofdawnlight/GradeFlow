import { describe, expect, it } from 'vitest';
import {
  executeGradeflowAction,
  getGradeflowAction,
  listGradeflowActions,
} from '../../src/main/agent/gradeflowActions';
import { extractToolCallsFromText } from '../../src/main/agent/globalAgentService';
import type { ServiceBundle } from '../../src/main/services/types';

describe('v0.6.0 GradeflowActionEngine & GlobalAgent parser', () => {
  it('registers full-authority actions with proper risk levels', () => {
    const actions = listGradeflowActions();
    expect(actions.length).toBeGreaterThanOrEqual(20);
    expect(getGradeflowAction('projects.delete')?.riskLevel).toBe('destructive');
    expect(getGradeflowAction('exam.delete_questions')?.riskLevel).toBe('destructive');
    expect(getGradeflowAction('results.error_cluster_data')?.riskLevel).toBe('read');
    expect(getGradeflowAction('export.diagnostic_cards_pdf')?.riskLevel).toBe('write');
  });

  it('blocks destructive actions without explicit approval', async () => {
    const fakeServices = {} as unknown as ServiceBundle;
    const blocked = await executeGradeflowAction(
      fakeServices,
      'projects.delete',
      { projectId: 'p-1' },
      { allowDestructive: false },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('APPROVAL_REQUIRED');
  });

  it('extracts multiple gradeflow-tool JSON blocks reliably', () => {
    const reply = [
      '我先查看项目状态，再解析文件：',
      '```gradeflow-tool',
      '{"action":"projects.workflow_status","args":{"projectId":"p1"}}',
      '```',
      '```gradeflow-tool',
      '{"action":"files.inspect","args":{"filePath":"D:/exam/ans.docx"}}',
      '```',
    ].join('\n');
    const calls = extractToolCallsFromText(reply);
    expect(calls).toHaveLength(2);
    expect(calls[0].action).toBe('projects.workflow_status');
    expect(calls[1].action).toBe('files.inspect');
  });
});
