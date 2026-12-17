import { defineStore } from 'pinia';
import type {
  ConnectionTestResult,
  ModelCenterState,
  ModelRole,
  ProviderModelCatalog,
  SaveModelProfileInput,
  SaveProviderInput,
  StrataGatewayStatus,
} from '@preload/contracts';

let bootstrapPromise: Promise<void> | null = null;

export const useModelsStore = defineStore('models', {
  state: () => ({
    snapshot: null as ModelCenterState | null,
    statuses: [] as StrataGatewayStatus[],
    loading: false,
    loaded: false,
    unbindState: null as null | (() => void),
    unbindStatuses: null as null | (() => void),
  }),
  getters: {
    providers(state) {
      return state.snapshot?.providers ?? [];
    },
    profiles(state) {
      return state.snapshot?.profiles ?? [];
    },
    bindings(state) {
      return state.snapshot?.bindings ?? null;
    },
    primaryProfile(state) {
      const profileId = state.snapshot?.bindings.grader.effectiveProfileId;
      return state.snapshot?.profiles.find((item) => item.id === profileId) ?? null;
    },
    strataStatuses(state) {
      return state.statuses;
    },
  },
  actions: {
    applyState(state: ModelCenterState) {
      this.snapshot = state;
    },
    async loadState() {
      this.applyState(await window.neuromark.models.getState());
    },
    async loadStatuses() {
      this.statuses = await window.neuromark.models.getGatewayStatuses();
    },
    async bootstrap() {
      if (this.loaded) {
        return;
      }
      if (bootstrapPromise) {
        return bootstrapPromise;
      }
      this.loading = true;
      bootstrapPromise = (async () => {
        await Promise.all([this.loadState(), this.loadStatuses()]);
        if (!this.unbindState) {
          this.unbindState = window.neuromark.models.onStateUpdated((state) => {
            this.applyState(state);
          });
        }
        if (!this.unbindStatuses) {
          this.unbindStatuses = window.neuromark.models.onGatewayStatusesUpdated(
            (statuses) => {
              this.statuses = statuses;
            },
          );
        }
        this.loaded = true;
      })().finally(() => {
        this.loading = false;
        bootstrapPromise = null;
      });
      return bootstrapPromise;
    },
    async saveProvider(input: SaveProviderInput) {
      const state = await window.neuromark.models.saveProvider(input);
      this.applyState(state);
      return state;
    },
    async deleteProvider(providerId: string) {
      const state = await window.neuromark.models.deleteProvider(providerId);
      this.applyState(state);
      return state;
    },
    async fetchRemoteModels(
      providerId: string,
    ): Promise<ProviderModelCatalog> {
      const catalog =
        await window.neuromark.models.fetchRemoteModels(providerId);
      await this.loadState();
      return catalog;
    },
    async saveProfile(input: SaveModelProfileInput) {
      const state = await window.neuromark.models.saveProfile(input);
      this.applyState(state);
      return state;
    },
    async deleteProfile(profileId: string) {
      const state = await window.neuromark.models.deleteProfile(profileId);
      this.applyState(state);
      return state;
    },
    async testProfile(profileId: string): Promise<ConnectionTestResult> {
      return window.neuromark.models.testProfile(profileId);
    },
    async setRoleBinding(role: ModelRole, profileId: string | null) {
      const state = await window.neuromark.models.setRoleBinding(
        role,
        profileId,
      );
      this.applyState(state);
      return state;
    },
    async refreshStatuses() {
      this.statuses =
        await window.neuromark.models.refreshGatewayStatuses();
      return this.statuses;
    },
    dispose() {
      this.unbindState?.();
      this.unbindStatuses?.();
      this.unbindState = null;
      this.unbindStatuses = null;
      this.loaded = false;
      bootstrapPromise = null;
    },
  },
});
