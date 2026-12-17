import { defineStore } from 'pinia';
import type {
  LlmUsageRecordPage,
  LlmUsageSummary,
} from '@preload/contracts';

/**
 * Usage & cost store. Pricing is per provider now (saved through the models
 * store); this store only reads the summary and paginated records.
 */
export const useLlmUsageStore = defineStore('llm-usage', {
  state: () => ({
    summary: null as LlmUsageSummary | null,
    recordPage: null as LlmUsageRecordPage | null,
    loading: false,
    recordsLoading: false,
  }),
  getters: {
    refreshing(state) {
      return state.loading || state.recordsLoading;
    },
  },
  actions: {
    async loadSummary() {
      this.loading = true;
      try {
        this.summary = await window.neuromark.llmUsage.getSummary();
        return this.summary;
      } finally {
        this.loading = false;
      }
    },
    async loadRecordPage(page = 1, pageSize?: number) {
      this.recordsLoading = true;
      try {
        this.recordPage = await window.neuromark.llmUsage.getRecordPage(
          page,
          pageSize ?? this.recordPage?.pageSize ?? 20,
        );
        return this.recordPage;
      } finally {
        this.recordsLoading = false;
      }
    },
    /** Refreshes summary + the current (or requested) record page in parallel. */
    async refresh(page?: number, pageSize?: number) {
      const targetPage = page ?? this.recordPage?.page ?? 1;
      const targetSize = pageSize ?? this.recordPage?.pageSize ?? 20;
      await Promise.all([
        this.loadSummary(),
        this.loadRecordPage(targetPage, targetSize),
      ]);
    },
  },
});
