const { Telegraf } = require('telegraf');
const registerMessageController = require('./controllers/message.controller');
const registerChannelMemberController = require('./controllers/channel-member.controller');
const registerChannelPostController = require('./controllers/channel-post.controller');
const registerUrlPromoController = require('./controllers/url-promo.controller');
const registerManualSourceController = require('./controllers/manual-source.controller');
const createOwnerOnlyMiddleware = require('./middleware/owner-only.middleware');
const registerAntiSpamController = require('./controllers/anti-spam.controller');
const registerCheckController = require('./controllers/check.controller');
const { registerInfoController } = require('./controllers/info.controller');
const { createAntiSpamStore } = require('./storage/anti-spam.store');
const createOrderedChannelUpdatesMiddleware = require('./middleware/ordered-channel-updates.middleware');
const createDebugMemberUpdatesMiddleware = require('./middleware/debug-member-updates.middleware');
const { createMemberStore } = require('./storage/member.store');
const { createUrlPromosStore } = require('./storage/url-promos.store');
const { createUrlPromosService } = require('./services/url-promos.service');
const { createSourceStatisticsStore } = require('./storage/source-statistics.store');
const { createSourceStatisticsMonitor } = require('./services/source-statistics-monitor.service');
const { createTelegramStatisticsReader } = require('./services/telegram-statistics.service');
const { createTelegramAdsReader } = require('./services/telegram-ads.service');
const { createAdsStatisticsStore } = require('./storage/ads-statistics.store');
const { createAdsStatisticsMonitor } = require('./services/ads-statistics-monitor.service');
const { createMemberNotifier } = require('./services/member-notification.service');
const { createDailySummaryStore } = require('./storage/daily-summary.store');
const { createDailySummaryMonitor } = require('./services/daily-summary-monitor.service');
const { createMonthlySummaryStore } = require('./storage/monthly-summary.store');
const { createMonthlySummaryMonitor } = require('./services/monthly-summary-monitor.service');
const { createMonthlyReporter } = require('./services/monthly-summary.service');
const { createReactionStatistics } = require('./services/reaction-statistics.service');

function createBot({ token, ownerId, channelId, discussionGroupId, debugMemberUpdates = false, sourceStatistics: statisticsConfig, adsStatistics: adsConfig, dailySummary = false, monthlySummary = false }, {
  memberStore = createMemberStore(),
  notificationNow,
  statisticsNow,
  urlPromosStore = createUrlPromosStore(),
  statisticsStore = createSourceStatisticsStore(channelId),
  statisticsReader,
  adsStatisticsStore = createAdsStatisticsStore(channelId),
  adsStatisticsReader,
  dailySummaryStore = createDailySummaryStore(channelId),
  monthlySummaryStore = createMonthlySummaryStore(channelId),
  antiSpamStore,
  logger = console,
} = {}) {
  const bot = new Telegraf(token);
  bot.registerOwnerCommands = async () => {
    const commands = [
      { command: 'start', description: 'Открыть главное меню бота' },
      { command: 'promo', description: 'Создать URL-кампанию' },
      { command: 'check', description: 'Проверить подписку по username или ID' },
      { command: 'info', description: 'Информация о подписчике по username или ID' },
    ];
    if (discussionGroupId) commands.push(
      { command: 'spam_add', description: 'Добавить антиспам-фразу' },
      { command: 'spam_remove', description: 'Удалить антиспам-фразу' },
      { command: 'spam_list', description: 'Показать антиспам-фразы' },
      { command: 'block', description: 'Запретить комментарии по ID' },
      { command: 'unblock', description: 'Вернуть комментарии по ID' },
      { command: 'block_list', description: 'Показать ограниченных пользователей' },
    );
    await bot.telegram.setMyCommands(commands, { scope: { type: 'chat', chat_id: Number(ownerId) } });
    await bot.telegram.setChatMenuButton({ chatId: Number(ownerId), menuButton: { type: 'commands' } });
  };
  const getSubscriberCount = () => bot.telegram.callApi('getChatMemberCount', { chat_id: channelId });
  const orderedUpdates = createOrderedChannelUpdatesMiddleware(discussionGroupId);
  const channelStatisticsReader = statisticsConfig && (statisticsReader || createTelegramStatisticsReader(statisticsConfig));
  const notifications = createMemberNotifier({
    memberStore, channelId, logger,
    ...(notificationNow ? { now: notificationNow } : {}),
    sendMessage: message => bot.telegram.sendMessage(ownerId, message, { link_preview_options: { is_disabled: true } }),
  });
  bot.memberNotifications = notifications;
  bot.migrateCampaignFields = memberStore.migrateCampaignFields;
  bot.urlPromos = createUrlPromosService({ store: urlPromosStore, memberStore });
  const sendPendingJoins = async () => {
    await bot.urlPromos.sync();
    await notifications.sendPending();
  };
  if (adsConfig) {
    bot.adsStatistics = createAdsStatisticsMonitor({
      reader: adsStatisticsReader || createTelegramAdsReader({ ...adsConfig, getChannel: () => bot.telegram.getChat(channelId) }),
      statisticsStore: adsStatisticsStore, memberStore, logger,
      ...(statisticsNow ? { now: statisticsNow } : {}),
      beforeFinalCheck: () => bot.sourceStatistics?.checkPending(),
      onChecked: sendPendingJoins,
    });
  }
  if (statisticsConfig) {
    bot.reactionStatistics = createReactionStatistics({ reader: channelStatisticsReader, summaryStore: dailySummaryStore, logger });
    bot.sourceStatistics = createSourceStatisticsMonitor({
      reader: channelStatisticsReader,
      statisticsStore, memberStore, logger,
      ...(statisticsNow ? { now: statisticsNow } : {}),
      onChecked: sendPendingJoins,
    });
  }

  if (dailySummary) {
    if (!channelStatisticsReader) throw new Error('DAILY_SUMMARY_REQUIRES_USER_SESSION');
    bot.dailySummary = createDailySummaryMonitor({
      reader: { fetch: options => channelStatisticsReader.fetchDailyPosts(options) },
      summaryStore: dailySummaryStore, memberStore, getSubscriberCount, logger,
      reactionStatistics: bot.reactionStatistics,
      beforeReport: orderedUpdates.drain,
      sendMessage: text => bot.telegram.sendMessage(ownerId, text, {
        parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      }),
    });
  }
  if (monthlySummary) {
    if (!channelStatisticsReader) throw new Error('MONTHLY_SUMMARY_REQUIRES_USER_SESSION');
    bot.monthlySummary = createMonthlySummaryMonitor({ channelId, reader: channelStatisticsReader,
      memberStore, summaryStore: monthlySummaryStore, beforeReport: orderedUpdates.drain, logger,
      sendMessage: text => bot.telegram.sendMessage(ownerId, text, {
        parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      }),
    });
  }

  bot.use(orderedUpdates);
  if (debugMemberUpdates) {
    bot.use(createDebugMemberUpdatesMiddleware({ channelId, logger }));
  }
  // Channel updates must be handled before filtering messages by their sender.
  const antiSpam = discussionGroupId && registerAntiSpamController(bot, {
    groupId: discussionGroupId, channelId, ownerId, store: antiSpamStore || createAntiSpamStore(), logger,
  });
  registerChannelMemberController(bot, {
    channelId,
    ownerId,
    recordMemberEvent: memberStore.recordMemberEvent,
    getMemberAtRemoval: memberStore.getMemberAtRemoval,
    notifyJoins: sendPendingJoins,
    forgiveCommentBan: antiSpam?.forgiveOnJoin,
    sourceStatistics: bot.sourceStatistics,
    adsStatistics: bot.adsStatistics,
    logger,
  });
  registerChannelPostController(bot, { channelId, savePost: memberStore.saveLatestPost });
  bot.use(createOwnerOnlyMiddleware(ownerId));
  registerCheckController(bot, {
    channelId, resolveUsername: channelStatisticsReader && (username => channelStatisticsReader.resolveUsername(username)), logger,
  });
  registerInfoController(bot, {
    channelId, memberStore,
    resolveUsername: channelStatisticsReader && (username => channelStatisticsReader.resolveUsername(username)), logger,
  });
  registerManualSourceController(bot, { memberStore, sourceStatistics: bot.sourceStatistics,
    adsStatistics: bot.adsStatistics, urlPromos: bot.urlPromos, notifyJoins: sendPendingJoins, logger });
  registerUrlPromoController(bot, { urlPromos: bot.urlPromos, logger });
  registerMessageController(bot, {
    logger,
    getMonthlyStats: channelStatisticsReader && createMonthlyReporter({
      channelId, reader: channelStatisticsReader, memberStore, summaryStore: monthlySummaryStore,
      beforeReport: orderedUpdates.drain,
    }),
  });

  bot.catch((error) => {
    logger.error('Telegram bot error:', error);
  });

  return bot;
}

module.exports = { createBot };
