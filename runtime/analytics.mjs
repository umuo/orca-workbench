export function buildAnalyticsReport({
  store,
  appSettings = {},
  days = 14,
  projectRoot = null,
} = {}) {
  const analytics = store.getUsageAnalytics({ days, projectRoot });
  const dailyBudgetWarnUsd = Math.max(0, Number(appSettings?.dailyBudgetWarnUsd || 0));
  const todayCostUsd = Number(analytics?.summary?.todayCostUsd || 0);
  const exceeded = dailyBudgetWarnUsd > 0 && todayCostUsd >= dailyBudgetWarnUsd;
  const ratio = dailyBudgetWarnUsd > 0 ? Math.round((todayCostUsd / dailyBudgetWarnUsd) * 1000) / 1000 : 0;

  return {
    ...analytics,
    budget: {
      dailyBudgetWarnUsd,
      todayCostUsd,
      exceeded,
      ratio,
    },
  };
}
