import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const projectsTable = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  rootPath: text('root_path').notNull().unique(),
  referenceAnswerVersion: integer('reference_answer_version')
    .notNull()
    .default(1),
  statsJson: text('stats_json').notNull(),
  settingsJson: text('settings_json').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const paperRecordsTable = sqliteTable('paper_records', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  paperCode: text('paper_code').notNull(),
  pageCount: integer('page_count').notNull(),
  originalPagesJson: text('original_pages_json').notNull(),
  scanStatus: text('scan_status').notNull(),
  gradingStatus: text('grading_status').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const resultRecordsTable = sqliteTable('result_records', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  paperId: text('paper_id').notNull(),
  filePath: text('file_path').notNull(),
  modelResultJson: text('model_result_json').notNull(),
  finalResultJson: text('final_result_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const tasksTable = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  projectName: text('project_name').notNull(),
  kind: text('kind').notNull(),
  referenceAnswerVersion: integer('reference_answer_version'),
  status: text('status').notNull(),
  progress: real('progress').notNull(),
  speed: real('speed').notNull(),
  eta: text('eta'),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
  archivedAt: text('archived_at'),
  abortable: integer('abortable', { mode: 'boolean' }).notNull(),
  currentPaperLabel: text('current_paper_label'),
  summary: text('summary').notNull(),
  runtimeLogsJson: text('runtime_logs_json').notNull().default('[]'),
  streamPreviewText: text('stream_preview_text').notNull().default(''),
  streamReasoningText: text('stream_reasoning_text').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const settingsTable = sqliteTable('settings', {
  id: integer('id').primaryKey(),
  baseUrl: text('base_url').notNull(),
  model: text('model').notNull(),
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  timeoutMs: integer('timeout_ms').notNull(),
  reasoningEffort: text('reasoning_effort').notNull(),
  answerGenerationTemperature: real('answer_generation_temperature')
    .notNull()
    .default(0.2),
  gradingTemperature: real('grading_temperature').notNull().default(0),
  pricingInputPerMillion: real('pricing_input_per_million')
    .notNull()
    .default(2),
  pricingOutputPerMillion: real('pricing_output_per_million')
    .notNull()
    .default(12),
  pricingCacheReadPerMillion: real('pricing_cache_read_per_million')
    .notNull()
    .default(0.2),
  pricingCacheWritePerMillion: real('pricing_cache_write_per_million')
    .notNull()
    .default(0),
  pricingReasoningPerMillion: real('pricing_reasoning_per_million')
    .notNull()
    .default(0),
  pricingCurrency: text('pricing_currency').notNull().default('USD'),
  storageMode: text('storage_mode').notNull(),
  modelMigratedAt: text('model_migrated_at'),
});

export const modelProvidersTable = sqliteTable(
  'model_providers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    protocol: text('protocol').notNull(),
    baseUrl: text('base_url').notNull(),
    authType: text('auth_type').notNull(),
    apiKeyCiphertext: text('api_key_ciphertext').notNull().default(''),
    apiKeyStorage: text('api_key_storage').notNull().default('none'),
    availableModelsJson: text('available_models_json').notNull().default('[]'),
    modelsFetchedAt: text('models_fetched_at'),
    /** Optional cost-estimation price table (plain JSON, never a secret). */
    pricingJson: text('pricing_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [uniqueIndex('uq_model_providers_name').on(table.name)],
);

export const modelProfilesTable = sqliteTable(
  'model_profiles',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id')
      .notNull()
      .references(() => modelProvidersTable.id, { onDelete: 'restrict' }),
    modelId: text('model_id').notNull(),
    alias: text('alias').notNull(),
    contextLimit: integer('context_limit').notNull(),
    defaultConcurrency: integer('default_concurrency').notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    supportsVision: integer('supports_vision', { mode: 'boolean' })
      .notNull()
      .default(false),
    reasoningEffort: text('reasoning_effort').notNull(),
    reasoningBudgetTokens: integer('reasoning_budget_tokens').notNull().default(0),
    extraBodyJson: text('extra_body_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_model_profiles_provider').on(table.providerId),
    uniqueIndex('uq_model_profiles_provider_alias').on(
      table.providerId,
      table.alias,
    ),
  ],
);

export const modelRoleBindingsTable = sqliteTable(
  'model_role_bindings',
  {
    role: text('role').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => modelProfilesTable.id, { onDelete: 'restrict' }),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_model_role_bindings_profile').on(table.profileId),
  ],
);

export const llmUsageRecordsTable = sqliteTable('llm_usage_records', {
  id: text('id').primaryKey(),
  source: text('source').notNull(),
  label: text('label').notNull(),
  model: text('model').notNull(),
  /** Round 7: student paper/question context; null for global calls & legacy rows. */
  paperId: text('paper_id'),
  paperLabel: text('paper_label'),
  questionId: text('question_id'),
  questionLabel: text('question_label'),
  /** Provider/profile snapshot at call time; null for legacy records. */
  providerId: text('provider_id'),
  providerName: text('provider_name'),
  profileId: text('profile_id'),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cacheReadTokens: integer('cache_read_tokens').notNull(),
  cacheWriteTokens: integer('cache_write_tokens').notNull(),
  reasoningTokens: integer('reasoning_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  /** Round 8: measured call duration in ms (electricity billing needs it). */
  durationMs: integer('duration_ms'),
  /** Round 8: electricity-billing energy snapshot in kWh (null for token billing). */
  estimatedEnergyKwh: real('estimated_energy_kwh'),
  createdAt: text('created_at').notNull(),
});

export const answerDraftsTable = sqliteTable('answer_drafts', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  promptPreset: text('prompt_preset').notNull(),
  promptText: text('prompt_text').notNull(),
  sourceImagesJson: text('source_images_json').notNull(),
  markdown: text('markdown').notNull(),
  generationStatus: text('generation_status').notNull(),
  generationError: text('generation_error'),
  generationTaskId: text('generation_task_id'),
  generationStage: text('generation_stage'),
  generationLogsJson: text('generation_logs_json').notNull(),
  generationReasoningText: text('generation_reasoning_text').notNull(),
  generationPreviewText: text('generation_preview_text').notNull(),
  lastGenerationStartedAt: text('last_generation_started_at'),
  lastGenerationCompletedAt: text('last_generation_completed_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const promptPresetsTable = sqliteTable('prompt_presets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  prompt: text('prompt').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const scorePostProcessPresetsTable = sqliteTable(
  'score_postprocess_presets',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    code: text('code').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
);

export const wenyanExamConfigsTable = sqliteTable('wenyan_exam_configs', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull().default(''),
  stage: text('stage').notNull().default(''),
  notes: text('notes').notNull().default(''),
  referenceText: text('reference_text').notNull().default(''),
  materialsJson: text('materials_json').notNull().default('{}'),
  questionsJson: text('questions_json').notNull().default('[]'),
  confidenceThreshold: real('confidence_threshold').notNull().default(0.75),
  rounding: real('rounding').notNull().default(0.5),
  ignoreRedInk: integer('ignore_red_ink', { mode: 'boolean' })
    .notNull()
    .default(false),
  recognitionEngine: text('recognition_engine').notNull().default('cloud'),
  passMode: text('pass_mode').notNull().default('two-pass'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const wenyanRegionsTable = sqliteTable(
  'wenyan_regions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    pageIndex: integer('page_index').notNull().default(0),
    kind: text('kind').notNull(),
    qid: text('qid').notNull().default(''),
    x: real('x').notNull(),
    y: real('y').notNull(),
    width: real('width').notNull(),
    height: real('height').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_wenyan_regions_project').on(table.projectId),
    index('idx_wenyan_regions_paper').on(table.projectId, table.paperId),
  ],
);

export const wenyanRawResultsTable = sqliteTable(
  'wenyan_raw_results',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    status: text('status').notNull(),
    resultJson: text('result_json').notNull(),
    errorMessage: text('error_message'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.paperId] }),
    index('idx_wenyan_raw_results_project').on(table.projectId),
  ],
);

export const wenyanGradingJobsTable = sqliteTable(
  'wenyan_grading_jobs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    /** 第十轮：grading | trial | omr | identity；旧行默认 grading。 */
    kind: text('kind').notNull().default('grading'),
    status: text('status').notNull(),
    total: integer('total').notNull().default(0),
    completed: integer('completed').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    progress: real('progress').notNull().default(0),
    currentPaperId: text('current_paper_id'),
    currentPaperLabel: text('current_paper_label'),
    summary: text('summary').notNull().default(''),
    logsJson: text('logs_json').notNull().default('[]'),
    slotsJson: text('slots_json').notNull().default('[]'),
    cancelRequested: integer('cancel_requested', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** 第十轮：暂停请求 / 继续所需快照与选项 / 中断状态。 */
    pauseRequested: integer('pause_requested', { mode: 'boolean' })
      .notNull()
      .default(false),
    pausedAt: text('paused_at'),
    interruptedAt: text('interrupted_at'),
    errorCode: text('error_code'),
    snapshotJson: text('snapshot_json').notNull().default('{}'),
    optionsJson: text('options_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => [
    index('idx_wenyan_jobs_project').on(table.projectId),
    index('idx_wenyan_jobs_project_status').on(table.projectId, table.status),
  ],
);

/** 第十轮：任务逐份检查点 / 完成标记（每任务每答卷一行）。 */
export const wenyanTaskItemsTable = sqliteTable(
  'wenyan_task_items',
  {
    jobId: text('job_id')
      .notNull()
      .references(() => wenyanGradingJobsTable.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    paperCode: text('paper_code').notNull().default(''),
    /** 已完成的最远阶段：pending | identity | omr | recognize | grade | done */
    stage: text('stage').notNull().default('pending'),
    /** pending | running | completed | failed */
    status: text('status').notNull().default('pending'),
    attempt: integer('attempt').notNull().default(0),
    error: text('error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.paperId] }),
    index('idx_wenyan_task_items_project').on(table.projectId),
    index('idx_wenyan_task_items_job_status').on(table.jobId, table.status),
  ],
);

export const wenyanOmrConfigsTable = sqliteTable('wenyan_omr_configs', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  questionCount: integer('question_count').notNull().default(15),
  optionCount: integer('option_count').notNull().default(4),
  scoresJson: text('scores_json').notNull().default('[]'),
  answerKey: text('answer_key').notNull().default(''),
  modesJson: text('modes_json').notNull().default('[]'),
  ruleOverridesJson: text('rule_overrides_json').notNull().default('[]'),
  multiMaxSelect: integer('multi_max_select').notNull().default(3),
  wrongPoint: real('wrong_point').notNull().default(0),
  defaultScore: real('default_score').notNull().default(2),
  defaultMode: text('default_mode').notNull().default('single'),
  layoutJson: text('layout_json').notNull().default('{}'),
  regionJson: text('region_json').notNull().default('null'),
  regionsJson: text('regions_json').notNull().default('[]'),
  locatedBoxesJson: text('located_boxes_json').notNull().default('null'),
  mode: text('mode').notNull().default('bubble'),
  alignEnabled: integer('align_enabled', { mode: 'boolean' }).notNull().default(false),
  alignMinCorrelation: real('align_min_correlation').notNull().default(0.85),
  alignMaxSide: integer('align_max_side').notNull().default(1600),
  alignMotion: text('align_motion').notNull().default('affine'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const wenyanOmrResultsTable = sqliteTable(
  'wenyan_omr_results',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    status: text('status').notNull(),
    rawJson: text('raw_json').notNull(),
    modelResultJson: text('model_result_json').notNull(),
    errorMessage: text('error_message'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.paperId] }),
    index('idx_wenyan_omr_results_project').on(table.projectId),
  ],
);

export const wenyanRostersTable = sqliteTable('wenyan_rosters', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  fileName: text('file_name').notNull().default(''),
  count: integer('count').notNull().default(0),
  studentsJson: text('students_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const wenyanRosterProjectStateTable = sqliteTable(
  'wenyan_roster_project_state',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    rosterId: text('roster_id').notNull().default(''),
    autoAdopt: integer('auto_adopt', { mode: 'boolean' }).notNull().default(false),
    updatedAt: text('updated_at').notNull(),
  },
);

export const wenyanRosterLinksTable = sqliteTable(
  'wenyan_roster_links',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    studentId: text('student_id').notNull(),
    studentName: text('student_name').notNull(),
    className: text('class_name').notNull().default(''),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.paperId] }),
    index('idx_wenyan_roster_links_project').on(table.projectId),
  ],
);

export const wenyanIdentityReadsTable = sqliteTable(
  'wenyan_identity_reads',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    paperId: text('paper_id').notNull(),
    pageIndex: integer('page_index').notNull().default(0),
    rawText: text('raw_text').notNull().default(''),
    studentId: text('student_id').notNull().default(''),
    studentName: text('student_name').notNull().default(''),
    className: text('class_name').notNull().default(''),
    source: text('source').notNull().default('local'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.paperId] }),
    index('idx_wenyan_identity_reads_project').on(table.projectId),
  ],
);

export const wenyanRubricChatsTable = sqliteTable('wenyan_rubric_chats', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projectsTable.id, { onDelete: 'cascade' }),
  messagesJson: text('messages_json').notNull().default('[]'),
  updatedAt: text('updated_at').notNull(),
});

export const appSettingsTable = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export type Schema = {
  appSettingsTable: typeof appSettingsTable;
  projectsTable: typeof projectsTable;
  paperRecordsTable: typeof paperRecordsTable;
  resultRecordsTable: typeof resultRecordsTable;
  tasksTable: typeof tasksTable;
  settingsTable: typeof settingsTable;
  llmUsageRecordsTable: typeof llmUsageRecordsTable;
  answerDraftsTable: typeof answerDraftsTable;
  promptPresetsTable: typeof promptPresetsTable;
  scorePostProcessPresetsTable: typeof scorePostProcessPresetsTable;
  modelProvidersTable: typeof modelProvidersTable;
  modelProfilesTable: typeof modelProfilesTable;
  modelRoleBindingsTable: typeof modelRoleBindingsTable;
  wenyanExamConfigsTable: typeof wenyanExamConfigsTable;
  wenyanRegionsTable: typeof wenyanRegionsTable;
  wenyanRawResultsTable: typeof wenyanRawResultsTable;
  wenyanGradingJobsTable: typeof wenyanGradingJobsTable;
  wenyanTaskItemsTable: typeof wenyanTaskItemsTable;
  wenyanOmrConfigsTable: typeof wenyanOmrConfigsTable;
  wenyanOmrResultsTable: typeof wenyanOmrResultsTable;
  wenyanRostersTable: typeof wenyanRostersTable;
  wenyanRosterProjectStateTable: typeof wenyanRosterProjectStateTable;
  wenyanRosterLinksTable: typeof wenyanRosterLinksTable;
  wenyanIdentityReadsTable: typeof wenyanIdentityReadsTable;
  wenyanRubricChatsTable: typeof wenyanRubricChatsTable;
};
