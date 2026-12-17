import { defineStore } from 'pinia';
import type {
  WenyanExamConfig,
  WenyanExamConfigInput,
  WenyanGradingJob,
  WenyanIdentityBatchResult,
  WenyanJobUpdateHandler,
  WenyanOmrConfigInput,
  WenyanQidBatchInput,
  WenyanQidDetectionResult,
  WenyanQidRegionInput,
  WenyanRegionInput,
  WenyanResumeInfo,
  WenyanWorkbenchState,
} from '@preload/contracts';
import { useProjectsStore } from '@/stores/projects';

export const ACTIVE_JOB_STATUSES = new Set([
  'queued',
  'running',
  'pausing',
  'resuming',
  'cancelling',
]);
/** 第十轮：可继续的任务状态（暂停 / 被迫中断 / 部分失败 / 全失败）。 */
export const RESUMABLE_JOB_STATUSES = new Set([
  'paused',
  'interrupted',
  'partial',
  'failed',
]);

export function isActiveJob(job: WenyanGradingJob | null | undefined): boolean {
  return Boolean(job && ACTIVE_JOB_STATUSES.has(job.status));
}

export function isResumableJob(
  job: WenyanGradingJob | null | undefined,
): boolean {
  return Boolean(job && RESUMABLE_JOB_STATUSES.has(job.status));
}

export function jobStatusText(job: WenyanGradingJob): string {
  switch (job.status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '进行中';
    case 'pausing':
      return '正在暂停';
    case 'paused':
      return '已暂停';
    case 'resuming':
      return '正在继续';
    case 'interrupted':
      return '已中断';
    case 'cancelling':
      return '正在取消';
    case 'cancelled':
      return '已取消';
    case 'completed':
      return '已完成';
    case 'partial':
      return '部分失败';
    case 'failed':
      return '失败';
    default:
      return String(job.status);
  }
}

let taskRefreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleTaskRefresh(store: { load: (id: string) => Promise<unknown> }, projectId: string): void {
  if (taskRefreshTimer) clearTimeout(taskRefreshTimer);
  taskRefreshTimer = setTimeout(() => {
    taskRefreshTimer = null;
    void store.load(projectId).catch(() => undefined);
  }, 280);
}

export function emptyWenyanConfigInput(): WenyanExamConfigInput {
  return {
    subject: '',
    stage: '',
    notes: '',
    referenceText: '',
    materials: {},
    questions: [],
    confidenceThreshold: 0.75,
    rounding: 0.5,
    ignoreRedInk: false,
    recognitionEngine: 'cloud',
    passMode: 'two-pass',
  };
}

export function configToInput(config: WenyanExamConfig): WenyanExamConfigInput {
  return {
    subject: config.subject,
    stage: config.stage,
    notes: config.notes,
    referenceText: config.referenceText,
    materials: config.materials,
    questions: config.questions,
    confidenceThreshold: config.confidenceThreshold,
    rounding: config.rounding,
    ignoreRedInk: config.ignoreRedInk,
    recognitionEngine: config.recognitionEngine,
    passMode: config.passMode,
  };
}

function upsertJob(
  jobs: WenyanGradingJob[],
  job: WenyanGradingJob,
): WenyanGradingJob[] {
  const next = jobs.filter((item) => item.id !== job.id);
  next.unshift(job);
  return next.slice(0, 6);
}

export const useWenyanStore = defineStore('wenyan', {
  state: () => ({
    projectId: '',
    state: null as WenyanWorkbenchState | null,
    loading: false,
    generating: false,
    savingConfig: false,
    savingRegion: false,
    starting: false,
    cancelling: false,
    jobUnbind: null as null | (() => void),
    lastFinishedJobId: '',
  }),
  getters: {
    config(state): WenyanExamConfig | null {
      return state.state?.config ?? null;
    },
    activeJob(state): WenyanGradingJob | null {
      return state.state?.activeJob ?? null;
    },
    resumableJob(state): WenyanGradingJob | null {
      return state.state?.resumableJob ?? null;
    },
    taskItems(state) {
      return state.state?.taskItems ?? [];
    },
  },
  actions: {
    async load(projectId: string) {
      this.projectId = projectId;
      this.loading = true;
      try {
        const state = await window.neuromark.wenyan.getState(projectId);
        if (this.projectId !== projectId) {
          return this.state;
        }
        this.state = state;
        return state;
      } finally {
        if (this.projectId === projectId) {
          this.loading = false;
        }
      }
    },
    async refresh() {
      if (!this.projectId) {
        return;
      }
      await this.load(this.projectId);
    },
    clear() {
      this.projectId = '';
      this.state = null;
      this.lastFinishedJobId = '';
    },
    async saveConfig(projectId: string, input: WenyanExamConfigInput) {
      this.savingConfig = true;
      try {
        const state = await window.neuromark.wenyan.saveConfig(projectId, input);
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingConfig = false;
      }
    },
    async saveAlignTemplate(
      projectId: string,
      input: { paperId: string; pageIndex: number },
    ) {
      this.savingConfig = true;
      try {
        const state = await window.neuromark.wenyan.saveAlignTemplate(
          projectId,
          input,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingConfig = false;
      }
    },
    async clearAlignTemplate(projectId: string) {
      this.savingConfig = true;
      try {
        const state = await window.neuromark.wenyan.clearAlignTemplate(projectId);
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingConfig = false;
      }
    },
    async locateOmrBoxes(
      projectId: string,
      input: { paperId: string; blockIndex?: number; operationId?: string },
    ) {
      const state = await window.neuromark.wenyan.locateOmrBoxes(
        projectId,
        input,
      );
      if (this.projectId === projectId) {
        this.state = state;
      }
      return state;
    },
    async importRoster(
      projectId: string,
      input: { fileName: string; contentBase64: string },
    ) {
      const state = await window.neuromark.wenyan.importRoster(projectId, input);
      if (this.projectId === projectId) {
        this.state = state;
      }
      return state;
    },
    async setRosterState(
      projectId: string,
      input: { rosterId?: string; autoAdopt?: boolean },
    ) {
      const state = await window.neuromark.wenyan.setRosterState(projectId, input);
      if (this.projectId === projectId) {
        this.state = state;
      }
      return state;
    },
    async renameRoster(projectId: string, rosterId: string, name: string) {
      const state = await window.neuromark.wenyan.renameRoster(
        projectId,
        rosterId,
        name,
      );
      if (this.projectId === projectId) {
        this.state = state;
      }
      return state;
    },
    async deleteRoster(projectId: string, rosterId: string) {
      const state = await window.neuromark.wenyan.deleteRoster(projectId, rosterId);
      if (this.projectId === projectId) {
        this.state = state;
      }
      return state;
    },
    async applyRoster(
      projectId: string,
      choices: Array<{ paperId: string; studentId: string }>,
    ) {
      const state = await window.neuromark.wenyan.applyRoster(projectId, choices);
      if (this.projectId === projectId) {
        this.state = state;
      }
      const projectsStore = useProjectsStore();
      await projectsStore.loadProjectDetail(projectId).catch(() => undefined);
      return state;
    },
    async saveOmrConfig(
      projectId: string,
      input: WenyanOmrConfigInput,
    ) {
      this.savingConfig = true;
      try {
        const state = await window.neuromark.wenyan.saveOmrConfig(
          projectId,
          input,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingConfig = false;
      }
    },
    async generateRubrics(
      projectId: string,
      options?: { operationId?: string },
    ) {
      this.generating = true;
      try {
        const state = await window.neuromark.wenyan.generateRubrics(
          projectId,
          options,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.generating = false;
      }
    },
    async saveRegion(projectId: string, input: WenyanRegionInput) {
      this.savingRegion = true;
      try {
        const state = await window.neuromark.wenyan.saveRegion(projectId, input);
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingRegion = false;
      }
    },
    async deleteRegion(
      projectId: string,
      regionId: string,
      options?: { applyToAll?: boolean },
    ) {
      this.savingRegion = true;
      try {
        const state = await window.neuromark.wenyan.deleteRegion(
          projectId,
          regionId,
          options,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingRegion = false;
      }
    },
    async applyRegionsToAll(projectId: string, input?: { sourcePaperId?: string }) {
      this.savingRegion = true;
      try {
        const state = await window.neuromark.wenyan.applyRegionsToAll(
          projectId,
          input,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingRegion = false;
      }
    },
    async recognizeIdentity(projectId: string, input: { paperId: string }) {
      this.savingRegion = true;
      try {
        const state = await window.neuromark.wenyan.recognizeIdentity(
          projectId,
          input,
        );
        if (this.projectId === projectId) {
          this.state = state;
        }
        return state;
      } finally {
        this.savingRegion = false;
      }
    },
    async recognizeIdentities(
      projectId: string,
      input?: { paperIds?: string[] },
    ): Promise<WenyanIdentityBatchResult> {
      const result = await window.neuromark.wenyan.recognizeIdentities(
        projectId,
        input,
      );
      await this.refresh();
      return result;
    },
    async detectQidsBatch(
      projectId: string,
      input: WenyanQidBatchInput,
    ): Promise<WenyanQidDetectionResult> {
      return window.neuromark.wenyan.detectQidsBatch(projectId, input);
    },
    async startGrading(
      projectId: string,
      options?: {
        paperIds?: string[];
        gradeOnly?: boolean;
        omrOnly?: boolean;
        forceOcr?: boolean;
        kind?: 'grading' | 'trial';
      },
    ) {
      this.starting = true;
      try {
        const job = await window.neuromark.wenyan.startGrading(
          projectId,
          options,
        );
        if (this.projectId === projectId && this.state) {
          this.state.activeJob = job;
          this.state.resumableJob = null;
          this.state.recentJobs = upsertJob(this.state.recentJobs, job);
          scheduleTaskRefresh(this, projectId);
        }
        return job;
      } finally {
        this.starting = false;
      }
    },
    async startIdentityTask(
      projectId: string,
      input?: { paperIds?: string[] },
    ) {
      this.starting = true;
      try {
        const job = await window.neuromark.wenyan.startIdentityTask(
          projectId,
          input,
        );
        if (this.projectId === projectId && this.state) {
          this.state.activeJob = job;
          this.state.resumableJob = null;
          this.state.recentJobs = upsertJob(this.state.recentJobs, job);
          scheduleTaskRefresh(this, projectId);
        }
        return job;
      } finally {
        this.starting = false;
      }
    },
    async pauseTask(
      projectId: string,
      jobId: string,
      options?: { mode?: 'now' | 'after-current' },
    ) {
      const job = await window.neuromark.wenyan.pauseTask(
        projectId,
        jobId,
        options,
      );
      if (this.projectId === projectId && this.state) {
        this.state.recentJobs = upsertJob(this.state.recentJobs, job);
        if (isActiveJob(job)) {
          this.state.activeJob = job;
        } else {
          this.state.activeJob = null;
        }
      }
      return job;
    },
    async resumeTask(
      projectId: string,
      jobId: string,
      options?: { mode?: 'snapshot' | 'regrade'; forceOcr?: boolean },
    ) {
      this.starting = true;
      try {
        const job = await window.neuromark.wenyan.resumeTask(
          projectId,
          jobId,
          options,
        );
        if (this.projectId === projectId && this.state) {
          this.state.activeJob = job;
          this.state.resumableJob = null;
          this.state.recentJobs = upsertJob(this.state.recentJobs, job);
          scheduleTaskRefresh(this, projectId);
        }
        return job;
      } finally {
        this.starting = false;
      }
    },
    async getResumeInfo(projectId: string, jobId: string): Promise<WenyanResumeInfo> {
      return window.neuromark.wenyan.getResumeInfo(projectId, jobId);
    },
    async detectQids(
      projectId: string,
      input: WenyanQidRegionInput,
    ): Promise<WenyanQidDetectionResult> {
      return window.neuromark.wenyan.detectQids(projectId, input);
    },
    async cancelGrading(projectId: string, jobId: string) {
      this.cancelling = true;
      try {
        const job = await window.neuromark.wenyan.cancelGrading(
          projectId,
          jobId,
        );
        if (this.projectId === projectId && this.state) {
          if (isActiveJob(job)) {
            this.state.activeJob = job;
          } else {
            this.state.activeJob = null;
            if (isResumableJob(job)) {
              this.state.resumableJob = job;
            } else if (this.state.resumableJob?.id === job.id) {
              this.state.resumableJob = null;
            }
          }
          this.state.recentJobs = upsertJob(this.state.recentJobs, job);
          scheduleTaskRefresh(this, projectId);
        }
        return job;
      } finally {
        this.cancelling = false;
      }
    },
    subscribeJobs() {
      if (this.jobUnbind) {
        return;
      }
      const handler: WenyanJobUpdateHandler = (job) => {
        void this.handleJobUpdated(job);
      };
      this.jobUnbind = window.neuromark.wenyan.onJobUpdated(handler);
    },
    unsubscribeJobs() {
      this.jobUnbind?.();
      this.jobUnbind = null;
    },
    async handleJobUpdated(job: WenyanGradingJob) {
      if (job.projectId !== this.projectId || !this.state) {
        return;
      }
      this.state.recentJobs = upsertJob(this.state.recentJobs, job);
      if (isActiveJob(job)) {
        this.state.activeJob = job;
        this.state.resumableJob = null;
        scheduleTaskRefresh(this, job.projectId);
        return;
      }
      if (this.state.activeJob?.id === job.id || !this.state.activeJob) {
        this.state.activeJob = null;
      }
      if (isResumableJob(job)) {
        this.state.resumableJob = job;
        scheduleTaskRefresh(this, job.projectId);
        return;
      }
      if (this.state.resumableJob?.id === job.id) {
        this.state.resumableJob = null;
      }
      // 终态（completed/cancelled）需要刷新逐份结果与任务项标记。
      scheduleTaskRefresh(this, job.projectId);
      if (this.lastFinishedJobId === job.id) {
        return;
      }
      this.lastFinishedJobId = job.id;
      const projectsStore = useProjectsStore();
      await Promise.all([
        projectsStore.loadProjectDetail(job.projectId).catch(() => undefined),
        this.load(job.projectId).catch(() => undefined),
      ]);
    },
  },
});
