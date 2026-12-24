import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  DebugLogHandler,
  NeuromarkApi,
  ProjectUpdateHandler,
  TaskUpdateHandler,
} from './contracts';

const api: NeuromarkApi = {
  app: {
    getPathForFile: (file: File) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    getSettings: () => ipcRenderer.invoke('app:get-settings'),
    saveSettings: (input) => ipcRenderer.invoke('app:save-settings', input),
    getAboutInfo: () => ipcRenderer.invoke('app:get-about-info'),
    checkForUpdates: () => ipcRenderer.invoke('app:check-for-updates'),
    getFeedbackInfo: () => ipcRenderer.invoke('app:get-feedback-info'),
    openFeedback: () => ipcRenderer.invoke('app:open-feedback'),
    getPromptMemory: () => ipcRenderer.invoke('app:get-prompt-memory'),
    savePromptMemoryDocument: (input) =>
      ipcRenderer.invoke('app:save-prompt-memory-document', input),
    deletePromptMemoryDocument: (id) =>
      ipcRenderer.invoke('app:delete-prompt-memory-document', id),
    clearPromptMemoryMessages: () =>
      ipcRenderer.invoke('app:clear-prompt-memory-messages'),
    sendPromptMemoryChat: (input) =>
      ipcRenderer.invoke('app:send-prompt-memory-chat', input),
    getDefaultProjectBasePath: () =>
      ipcRenderer.invoke('app:get-default-project-base-path'),
    setMainWindowTitle: (title) =>
      ipcRenderer.invoke('app:set-main-window-title', title),
    selectDirectory: () => ipcRenderer.invoke('app:select-directory'),
    selectExportDirectory: () =>
      ipcRenderer.invoke('app:select-export-directory'),
    selectImages: () => ipcRenderer.invoke('app:select-images'),
    selectPaperImageDirectory: () =>
      ipcRenderer.invoke('app:select-paper-image-directory'),
    selectJsonSavePath: (defaultFileName) =>
      ipcRenderer.invoke('app:select-json-save-path', defaultFileName),
    selectExcelSavePath: (defaultFileName) =>
      ipcRenderer.invoke('app:select-excel-save-path', defaultFileName),
    openPath: (targetPath) => ipcRenderer.invoke('app:open-path', targetPath),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
    openDevTools: () => ipcRenderer.invoke('app:open-devtools'),
    enableDebugPanel: () => ipcRenderer.invoke('app:enable-debug-panel'),
    getDebugLogs: () => ipcRenderer.invoke('app:get-debug-logs'),
    onDebugLog: (handler: DebugLogHandler) => {
      const listener = (_event: Electron.IpcRendererEvent, entry: unknown) => {
        handler(entry as any);
      };
      ipcRenderer.on('app:debug-log', listener);
      return () => {
        ipcRenderer.removeListener('app:debug-log', listener);
      };
    },
  },
  projects: {
    create: (input) => ipcRenderer.invoke('projects:create', input),
    validateCreate: (input) =>
      ipcRenderer.invoke('projects:validate-create', input),
    list: () => ipcRenderer.invoke('projects:list'),
    getDetail: (projectId) =>
      ipcRenderer.invoke('projects:get-detail', projectId),
    delete: (projectId) => ipcRenderer.invoke('projects:delete', projectId),
    exportBundle: (projectId, options) =>
      ipcRenderer.invoke('projects:export-bundle', projectId, options),
    importBundle: () => ipcRenderer.invoke('projects:import-bundle'),
    updateName: (projectId, name) =>
      ipcRenderer.invoke('projects:update-name', projectId, name),
    removePaper: (projectId, paperId) =>
      ipcRenderer.invoke('projects:remove-paper', projectId, paperId),
    importOriginalImages: (projectId, filePaths) =>
      ipcRenderer.invoke(
        'projects:import-original-images',
        projectId,
        filePaths,
      ),
    importOriginalImageDirectory: (projectId, directoryPath) =>
      ipcRenderer.invoke(
        'projects:import-original-image-directory',
        projectId,
        directoryPath,
      ),
    previewImport: (projectId, input) =>
      ipcRenderer.invoke('projects:preview-import', projectId, input),
    commitImport: (projectId, input) =>
      ipcRenderer.invoke('projects:commit-import', projectId, input),
    updateSettings: (projectId, settings) =>
      ipcRenderer.invoke('projects:update-settings', projectId, settings),
    onUpdated: (handler: ProjectUpdateHandler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        projects: unknown,
      ) => {
        handler(projects as any);
      };
      ipcRenderer.on('projects:updated', listener);
      return () => {
        ipcRenderer.removeListener('projects:updated', listener);
      };
    },
  },
  scan: {
    start: (projectId, options) =>
      ipcRenderer.invoke('scan:start', projectId, options),
    cancel: (jobId) => ipcRenderer.invoke('scan:cancel', jobId),
    list: (projectId) => ipcRenderer.invoke('scan:list', projectId),
  },
  results: {
    list: (projectId) => ipcRenderer.invoke('results:list', projectId),
    get: (projectId, paperId) =>
      ipcRenderer.invoke('results:get', projectId, paperId),
    saveFinal: (projectId, paperId, finalResult, options) =>
      ipcRenderer.invoke(
        'results:save-final',
        projectId,
        paperId,
        finalResult,
        options,
      ),
    delete: (projectId, paperId) =>
      ipcRenderer.invoke('results:delete', projectId, paperId),
    exportJson: (projectId, options) =>
      ipcRenderer.invoke('results:export-json', projectId, options),
    exportExcel: (projectId, options) =>
      ipcRenderer.invoke('results:export-excel', projectId, options),
    exportQuestionAccuracyExcel: (projectId, options) =>
      ipcRenderer.invoke(
        'results:export-question-accuracy-excel',
        projectId,
        options,
      ),
  },
  models: {
    getState: () => ipcRenderer.invoke('models:get-state'),
    saveProvider: (input) =>
      ipcRenderer.invoke('models:save-provider', input),
    deleteProvider: (providerId) =>
      ipcRenderer.invoke('models:delete-provider', providerId),
    fetchRemoteModels: (providerId) =>
      ipcRenderer.invoke('models:fetch-remote-models', providerId),
    saveProfile: (input) =>
      ipcRenderer.invoke('models:save-profile', input),
    deleteProfile: (profileId) =>
      ipcRenderer.invoke('models:delete-profile', profileId),
    testProfile: (profileId) =>
      ipcRenderer.invoke('models:test-profile', profileId),
    setRoleBinding: (role, profileId) =>
      ipcRenderer.invoke('models:set-role-binding', role, profileId),
    getModelMonitor: () => ipcRenderer.invoke('models:get-monitor'),
    getGatewayStatuses: () =>
      ipcRenderer.invoke('models:get-gateway-statuses'),
    refreshGatewayStatuses: () =>
      ipcRenderer.invoke('models:refresh-gateway-statuses'),
    onStateUpdated: (handler) => {
      const listener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        handler(state as any);
      };
      ipcRenderer.on('models:state-updated', listener);
      return () => {
        ipcRenderer.removeListener('models:state-updated', listener);
      };
    },
    onGatewayStatusesUpdated: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        statuses: unknown,
      ) => {
        handler(statuses as any);
      };
      ipcRenderer.on('models:gateway-statuses-updated', listener);
      return () => {
        ipcRenderer.removeListener('models:gateway-statuses-updated', listener);
      };
    },
  },
  llmUsage: {
    getSummary: () => ipcRenderer.invoke('llm-usage:get-summary'),
    getRecordPage: (page, pageSize) =>
      ipcRenderer.invoke('llm-usage:get-record-page', page, pageSize),
  },
  tasks: {
    list: () => ipcRenderer.invoke('tasks:list'),
    onUpdated: (handler: TaskUpdateHandler) => {
      const listener = (_event: Electron.IpcRendererEvent, tasks: unknown) => {
        handler(tasks as any);
      };
      ipcRenderer.on('tasks:updated', listener);
      return () => {
        ipcRenderer.removeListener('tasks:updated', listener);
      };
    },
  },
  operations: {
    cancel: (operationId) =>
      ipcRenderer.invoke('operations:cancel', operationId),
    cancelAll: () => ipcRenderer.invoke('operations:cancel-all'),
  },
  wenyan: {
    getState: (projectId) =>
      ipcRenderer.invoke('wenyan:get-state', projectId),
    getAnalytics: (projectId) =>
      ipcRenderer.invoke('wenyan:get-analytics', projectId),
    saveConfig: (projectId, input) =>
      ipcRenderer.invoke('wenyan:save-config', projectId, input),
    generateRubrics: (projectId, options) =>
      ipcRenderer.invoke('wenyan:generate-rubrics', projectId, options),
    generateReferenceAnswer: (projectId, input) =>
      ipcRenderer.invoke('wenyan:generate-reference', projectId, input),
    saveOmrConfig: (projectId, input) =>
      ipcRenderer.invoke('wenyan:save-omr-config', projectId, input),
    saveAlignTemplate: (projectId, input) =>
      ipcRenderer.invoke('wenyan:save-align-template', projectId, input),
    clearAlignTemplate: (projectId) =>
      ipcRenderer.invoke('wenyan:clear-align-template', projectId),
    locateOmrBoxes: (projectId, input) =>
      ipcRenderer.invoke('wenyan:locate-omr-boxes', projectId, input),
    reviewOmrAnswer: (projectId, input) =>
      ipcRenderer.invoke('wenyan:review-omr-answer', projectId, input),
    reviewQuestionScore: (projectId, input) =>
      ipcRenderer.invoke('wenyan:review-question-score', projectId, input),
    exportDiagnosticCardsPdf: (
      projectId,
      options?: { includeStudentName?: boolean },
    ) =>
      ipcRenderer.invoke('wenyan:export-diagnostic-cards-pdf', projectId, options),
    importRoster: (projectId, input) =>
      ipcRenderer.invoke('wenyan:import-roster', projectId, input),
    setRosterState: (projectId, input) =>
      ipcRenderer.invoke('wenyan:set-roster-state', projectId, input),
    renameRoster: (projectId, rosterId, name) =>
      ipcRenderer.invoke('wenyan:rename-roster', projectId, rosterId, name),
    deleteRoster: (projectId, rosterId) =>
      ipcRenderer.invoke('wenyan:delete-roster', projectId, rosterId),
    applyRoster: (projectId, choices) =>
      ipcRenderer.invoke('wenyan:apply-roster', projectId, { choices }),
    saveRegion: (projectId, input) =>
      ipcRenderer.invoke('wenyan:save-region', projectId, input),
    deleteRegion: (projectId, regionId, options) =>
      ipcRenderer.invoke('wenyan:delete-region', projectId, regionId, options),
    applyRegionsToAll: (projectId, input) =>
      ipcRenderer.invoke('wenyan:apply-regions-to-all', projectId, input),
    recognizeIdentity: (projectId, input) =>
      ipcRenderer.invoke('wenyan:recognize-identity', projectId, input),
    recognizeIdentities: (projectId, input) =>
      ipcRenderer.invoke('wenyan:recognize-identities', projectId, input),
    startGrading: (projectId, options) =>
      ipcRenderer.invoke('wenyan:start-grading', projectId, options),
    startIdentityTask: (projectId, input) =>
      ipcRenderer.invoke('wenyan:start-identity-task', projectId, input),
    pauseTask: (projectId, jobId, options) =>
      ipcRenderer.invoke('wenyan:pause-task', projectId, jobId, options),
    resumeTask: (projectId, jobId, options) =>
      ipcRenderer.invoke('wenyan:resume-task', projectId, jobId, options),
    getResumeInfo: (projectId, jobId) =>
      ipcRenderer.invoke('wenyan:get-resume-info', projectId, jobId),
    cancelGrading: (projectId, jobId) =>
      ipcRenderer.invoke('wenyan:cancel-grading', projectId, jobId),
    detectQids: (projectId, input) =>
      ipcRenderer.invoke('wenyan:detect-qids', projectId, input),
    detectQidsBatch: (projectId, input) =>
      ipcRenderer.invoke('wenyan:detect-qids-batch', projectId, input),
    getRubricChat: (projectId) =>
      ipcRenderer.invoke('wenyan:get-rubric-chat', projectId),
    sendRubricChat: (projectId, input) =>
      ipcRenderer.invoke('wenyan:send-rubric-chat', projectId, input),
    clearRubricChat: (projectId) =>
      ipcRenderer.invoke('wenyan:clear-rubric-chat', projectId),
    onJobUpdated: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        job: unknown,
      ) => {
        handler(job as any);
      };
      ipcRenderer.on('wenyan:job-updated', listener);
      return () => {
        ipcRenderer.removeListener('wenyan:job-updated', listener);
      };
    },
    getLocalOcrStatus: (includeDevices) =>
      ipcRenderer.invoke('wenyan:local-ocr-status', includeDevices),
    downloadLocalOcr: (target) =>
      ipcRenderer.invoke('wenyan:local-ocr-download', target),
    cancelLocalOcrDownload: () => ipcRenderer.invoke('wenyan:local-ocr-cancel'),
    saveLocalOcrSettings: (input) =>
      ipcRenderer.invoke('wenyan:local-ocr-save-settings', input),
    stopLocalOcr: () => ipcRenderer.invoke('wenyan:local-ocr-stop'),
    removeLocalOcr: (target) =>
      ipcRenderer.invoke('wenyan:local-ocr-remove', target),
    importLocalOcrRuntime: () =>
      ipcRenderer.invoke('wenyan:local-ocr-import-runtime'),
    importLocalOcrModel: () =>
      ipcRenderer.invoke('wenyan:local-ocr-import-model'),
    onLocalOcrProgress: (handler) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        progress: unknown,
      ) => {
        handler(progress as any);
      };
      ipcRenderer.on('wenyan:local-ocr-progress', listener);
      return () => {
        ipcRenderer.removeListener('wenyan:local-ocr-progress', listener);
      };
    },
  },
  agent: {
    listSessions: (projectId) =>
      ipcRenderer.invoke('agent:list-sessions', projectId),
    createSession: (projectId, title) =>
      ipcRenderer.invoke('agent:create-session', projectId, title),
    deleteSession: (sessionId) =>
      ipcRenderer.invoke('agent:delete-session', sessionId),
    listMessages: (sessionId) =>
      ipcRenderer.invoke('agent:list-messages', sessionId),
    send: (payload) => ipcRenderer.invoke('agent:send', payload),
    abort: (sessionId) => ipcRenderer.invoke('agent:abort', sessionId),
    resolveApproval: (payload) =>
      ipcRenderer.invoke('agent:resolve-approval', payload),
    getWorkflowStatus: (projectId) =>
      ipcRenderer.invoke('agent:workflow-status', projectId),
    listActions: () => ipcRenderer.invoke('agent:list-actions'),
    onEvent: (handler) => {
      const listener = (_event: Electron.IpcRendererEvent, event: unknown) => {
        handler(event as any);
      };
      ipcRenderer.on('agent:event', listener);
      return () => {
        ipcRenderer.removeListener('agent:event', listener);
      };
    },
  },
};

contextBridge.exposeInMainWorld('neuromark', api);
