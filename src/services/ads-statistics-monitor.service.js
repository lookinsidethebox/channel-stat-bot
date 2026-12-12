const { membershipKey } = require('./source-statistics.service');

function createAdsStatisticsMonitor({ reader, statisticsStore, memberStore, onResolved = async () => {}, onChecked = async () => {}, beforeFinalCheck = async () => {}, logger = console, now = () => new Date(), retryMs = 30000 }) {
  let queue = Promise.resolve();
  let timer;
  let retryAt = 0;
  let stopping = false;
  function serialized(action) {
    const operation = queue.then(async () => {
      const result = await action();
      await onChecked();
      return result;
    });
    queue = operation.catch(() => {});
    return operation;
  }
  async function applyDecisions(silentKey) {
    const state = await statisticsStore.getState();
    for (const member of await memberStore.getPendingCampaignLookups()) {
      const key = membershipKey(member.userId, member.addedAt);
      const decision = state.decisions[key];
      if (!decision) continue;
      const updated = await memberStore.resolveMemberCampaign(decision);
      if (updated?.adsCampaign?.adId && key !== silentKey) {
        try { await onResolved(updated); }
        catch { logger.error('Failed to notify owner about a resolved ad campaign.'); }
      }
    }
  }
  async function closePreviousDay(silentKey) {
    const pending = await memberStore.getPendingCampaignLookups();
    if (!pending.some(member => member.addedAt.slice(0, 10) < now().toISOString().slice(0, 10))) return;
    await statisticsStore.closeBefore(now().toISOString(), pending);
    await applyDecisions(silentKey);
  }
  async function check(silentKey) {
    if (stopping) return;
    await applyDecisions(silentKey);
    const state = await statisticsStore.getState();
    const rollover = state.lastCheckedAt && state.lastCheckedAt.slice(0, 10) < now().toISOString().slice(0, 10);
    if (state.initializedAt && !rollover && !(await memberStore.getPendingCampaignLookups()).length) return;
    if (Date.now() < retryAt) {
      if (rollover) await closePreviousDay(silentKey);
      return;
    }
    if (rollover) await beforeFinalCheck();
    try {
      const snapshot = await reader.fetch();
      // Include joins saved while the HTTP request was in flight.
      await statisticsStore.applySnapshot(snapshot, await memberStore.getPendingCampaignLookups());
      await applyDecisions(silentKey);
    } catch (error) {
      await closePreviousDay(silentKey);
      retryAt = Date.now() + Math.max(retryMs, (error.retryAfterSeconds || 0) * 1000);
      logger.error('Ads statistics check failed:', /^ADS_[A-Z0-9_]+$/.test(error.message || '') ? error.message : 'ADS_CHECK_FAILED');
    }
  }
  function checkDayEnd() {
    return serialized(async () => {
      const state = await statisticsStore.getState();
      if (!state.lastCheckedAt || state.lastCheckedAt.slice(0, 10) < now().toISOString().slice(0, 10)) await check();
    });
  }
  return {
    checkDayEnd,
    async start() {
      await serialized(() => check());
      timer = setInterval(() => checkDayEnd().catch(() => logger.error('ADS_STATE_ERROR')), retryMs);
      timer.unref();
    },
    checkJoin(event) {
      return serialized(async () => {
        await check(membershipKey(event.user.id, event.occurredAt));
        return memberStore.getMember(event.user.id, event.occurredAt);
      });
    },
    checkPending() { return serialized(() => check()); },
    async stop() { stopping = true; clearInterval(timer); await queue; await reader.close(); },
  };
}

module.exports = { createAdsStatisticsMonitor };
