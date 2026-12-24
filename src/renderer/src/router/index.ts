import { createRouter, createWebHashHistory } from 'vue-router';
import { hasVisitedBefore, rememberLocation } from '@/utils/lastLocation';

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      redirect: () => (hasVisitedBefore() ? '/projects' : '/workflow'),
    },
    {
      path: '/projects',
      name: 'projects',
      component: () => import('@/views/ProjectsHomeView.vue'),
    },
    {
      path: '/projects/:projectId',
      redirect: (to) => ({ path: `/workbench/${String(to.params.projectId ?? '')}` }),
    },
    {
      path: '/workbench/:projectId?',
      name: 'workbench',
      component: () => import('@/views/WenyanWorkbenchView.vue'),
    },
    {
      path: '/models',
      name: 'models',
      component: () => import('@/views/ModelsView.vue'),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/GlobalSettingsView.vue'),
    },
    {
      path: '/workflow',
      name: 'workflow-guide',
      component: () => import('@/views/WorkflowGuideView.vue'),
    },
    {
      path: '/assistant',
      name: 'assistant',
      component: () => import('@/views/AssistantWorkbenchView.vue'),
    },
    // 旧书签 / 别名：统一落到顶层流程说明页。
    {
      path: '/settings/workflow',
      redirect: '/workflow',
    },
    {
      path: '/workflow-guide',
      redirect: '/workflow',
    },
    // 旧版路由兼容：保留旧书签可用，落到阅卷项目或模型中心，而不是已移除的旧流程页。
    {
      path: '/llm-usage',
      redirect: { path: '/models', query: { tab: 'usage' } },
    },
    {
      path: '/answer-generator/:rest(.*)*',
      redirect: '/projects',
    },
    {
      path: '/tasks/:rest(.*)*',
      redirect: '/projects',
    },
    {
      path: '/preview/:token',
      redirect: '/projects',
    },
    {
      path: '/print/:rest(.*)*',
      redirect: '/projects',
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/projects',
    },
  ],
});

// 旧深链兼容（全局守卫，含设置页内部的 query 切换；路由记录级重定向 /settings/workflow、
// /workflow-guide 在进入守卫前已由 router 处理）：
// - 流程说明已升为顶层导航（/workflow）：旧 `/settings?tab=workflow` → `/workflow`；
// - 统计与导出已移入项目工作台，全局设置不再有「统计口径」页签：旧
//   `/settings?tab=analytics` → `/settings?tab=interface`（保留其它 query），避免落到无效页签。
router.beforeEach((to) => {
  if (to.name !== 'settings') {
    return true;
  }
  const rawTab = Array.isArray(to.query.tab) ? to.query.tab[0] : to.query.tab;
  if (rawTab === 'workflow') {
    return { path: '/workflow' };
  }
  if (rawTab === 'analytics') {
    return {
      path: '/settings',
      query: { ...to.query, tab: 'interface' },
      replace: true,
    };
  }
  return true;
});

// 第九轮「记住上次位置」：每次成功导航（含重定向后的最终落点）记录 fullPath；
// 工作台 / 模型中心 / 全局设置的子页签由 `?tab=` 表达，因此 fullPath 已携带页签。
// 失败的导航（重复点击当前项、被守卫拦截等）不覆盖上次位置。
router.afterEach((to, _from, failure) => {
  if (!failure) {
    rememberLocation(to.fullPath);
  }
});

export default router;
