const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    PermissionFlagsBits,
} = require('discord.js');
const { getDelayUntilNextScheduledTime } = require('../../utils/timezoneUtils');
const { formatClanDisplayName, formatISTTime, formatISTDate } = require('./gatheringReport');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const REMINDER_LEAD_MS = 5 * 60 * 1000;
const LATE_CONFIRM_GRACE_MS = 15 * 60 * 1000;

const DEFAULT_SLOTS = [
    { code: '1900', hour: 19, minute: 0, label: '7:00 PM' },
    { code: '1930', hour: 19, minute: 30, label: '7:30 PM' },
    { code: '2000', hour: 20, minute: 0, label: '8:00 PM' },
    { code: '2030', hour: 20, minute: 30, label: '8:30 PM' },
];

/**
 * Formats 24-hour (hour, minute) into a 12-hour slot button label (e.g. "11:18 PM").
 */
function formatSlotLabel(hour, minute) {
    const period = hour >= 12 ? 'PM' : 'AM';
    const hour12 = hour % 12 === 0 ? 12 : hour % 12;
    return `${hour12}:${String(minute).padStart(2, '0')} ${period}`;
}

/**
 * Parses a slot code ("2318") or time string ("11:18 PM", "23:18") into a slot definition.
 */
function parseSlotDefinition(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;

    const codeMatch = raw.match(/^(\d{2})(\d{2})$/);
    if (codeMatch) {
        const hour = Number(codeMatch[1]);
        const minute = Number(codeMatch[2]);
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
            return { code: `${String(hour).padStart(2, '0')}${String(minute).padStart(2, '0')}`, hour, minute, label: formatSlotLabel(hour, minute) };
        }
    }

    const timeMatch = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (!timeMatch) return null;

    let hour = Number(timeMatch[1]);
    const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
    const period = timeMatch[3]?.toUpperCase() || null;

    if (minute < 0 || minute > 59) return null;
    if (period) {
        if (hour < 1 || hour > 12) return null;
        if (period === 'AM' && hour === 12) hour = 0;
        if (period === 'PM' && hour !== 12) hour += 12;
    } else if (hour < 0 || hour > 23) {
        return null;
    }

    return {
        code: `${String(hour).padStart(2, '0')}${String(minute).padStart(2, '0')}`,
        hour,
        minute,
        label: formatSlotLabel(hour, minute),
    };
}

/**
 * Checks whether a Discord interaction user is authorized to manage a clan's gathering.
 */
function isAuthorizedClanOrganizer(interaction, config) {
    const memberRoleIds = interaction.member?.roles?.cache?.map(role => role.id)
        || (Array.isArray(interaction.member?.roles) ? interaction.member.roles : []);
    const isCaptainBash = config.captainBashUserIds?.includes(interaction.user.id)
        || memberRoleIds.some(roleId => config.captainBashRoleIds?.includes(roleId));
    const isAdmin = interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator);
    return Boolean(isAdmin || isCaptainBash);
}

/**
 * Computes the next scheduled UTC Date for a given IST hour:minute.
 * Uses today if upcoming or within a 15-minute grace window; otherwise schedules tomorrow.
 */
function computeScheduledSlotWindow(hour, minute, now = new Date(), durationMs = ONE_HOUR_MS) {
    const shifted = new Date(now.getTime() + IST_OFFSET_MS);
    const todaySlotMs = Date.UTC(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth(),
        shifted.getUTCDate(),
        hour,
        minute,
        0,
        0
    ) - IST_OFFSET_MS;

    let startMs;
    let delayMs;
    if (todaySlotMs >= now.getTime()) {
        startMs = todaySlotMs;
        delayMs = todaySlotMs - now.getTime();
    } else if ((now.getTime() - todaySlotMs) <= LATE_CONFIRM_GRACE_MS) {
        startMs = now.getTime();
        delayMs = 0;
    } else {
        startMs = todaySlotMs + 24 * 60 * 60 * 1000;
        delayMs = startMs - now.getTime();
    }

    const startTime = new Date(startMs);
    const endTime = new Date(startMs + durationMs);
    return { startTime, endTime, delayMs };
}

/**
 * Builds the Discord embed + slot selection buttons for a single clan's text channel.
 */
function buildSlotPromptPayload(tracker, now = new Date(), customSlots = DEFAULT_SLOTS) {
    const slots = Array.isArray(customSlots) && customSlots.length > 0 ? customSlots : DEFAULT_SLOTS;
    const config = tracker.config || tracker.getFallbackConfig();
    const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
    const dateLabel = formatISTDate(now);
    const mentionLine = config.roleId ? `<@&${config.roleId}> ` : '';

    const embed = new EmbedBuilder()
        .setColor('#3B82F6')
        .setTitle(`📅 ${clanDisplay} — Daily Gathering Slot Booking (${dateLabel})`)
        .setDescription([
            `Select today's gathering time slot for **${clanDisplay}** below.`,
            config.voiceChannelId ? `🔊 **Voice Channel:** <#${config.voiceChannelId}>` : null,
            `⏱️ **Tracking:** Starts at the confirmed slot time and tracks continuously for **1 hour**.`,
            `📊 **Report:** Sent automatically to this channel after the 1-hour meeting completes.`,
        ].filter(Boolean).join('\n'))
        .setFooter({ text: `Click a time slot to confirm or Cancel Today • ${clanDisplay}` })
        .setTimestamp(now);

    const row = new ActionRowBuilder().addComponents(
        ...slots.map(slot => new ButtonBuilder()
            .setCustomId(`cg_slot:${config.clanKey}:${slot.code}`)
            .setLabel(slot.label)
            .setStyle(ButtonStyle.Primary)),
        new ButtonBuilder()
            .setCustomId(`cg_cancel:${config.clanKey}`)
            .setLabel('Cancel Today')
            .setStyle(ButtonStyle.Danger)
    );

    return {
        content: `${mentionLine}🗳️ **${clanDisplay} Daily Gathering** — Book today's meeting slot:`,
        embeds: [embed],
        components: [row],
    };
}

class CommunityGatheringScheduler {
    constructor(manager, options = {}) {
        this.manager = manager;
        this.options = options || {};
        this.dailyTimer = null;
        this.clanSchedules = new Map(); // clanKey -> { reminderTimer, startTimer, startTime, endTime, confirmedBy }
    }

    getPromptHourMinute() {
        const hourRaw = this.options.promptHour ?? process.env.COMMUNITY_PROMPT_HOUR ?? 18;
        const minuteRaw = this.options.promptMinute ?? process.env.COMMUNITY_PROMPT_MINUTE ?? 0;
        const hour = Number.isFinite(Number(hourRaw)) ? Number(hourRaw) : 18;
        const minute = Number.isFinite(Number(minuteRaw)) ? Number(minuteRaw) : 0;
        return { hour, minute };
    }

    clearClanScheduleTimers(clanKey) {
        const key = String(clanKey || '').toUpperCase();
        const entry = this.clanSchedules.get(key);
        if (!entry) return;
        if (entry.reminderTimer) clearTimeout(entry.reminderTimer);
        if (entry.startTimer) clearTimeout(entry.startTimer);
        this.clanSchedules.delete(key);
    }

    dispose() {
        if (this.dailyTimer) {
            clearTimeout(this.dailyTimer);
            this.dailyTimer = null;
        }
        for (const clanKey of Array.from(this.clanSchedules.keys())) {
            this.clearClanScheduleTimers(clanKey);
        }
    }

    async resolveClanTextChannel(tracker, channelId) {
        if (!tracker?.client || !channelId) return null;
        const config = tracker.config || tracker.getFallbackConfig();
        let guild = config.guildId ? tracker.client.guilds?.cache?.get(config.guildId) || null : null;
        if (!guild && config.guildId && typeof tracker.client.guilds?.fetch === 'function') {
            guild = await tracker.client.guilds.fetch(config.guildId).catch(() => null);
        }
        return tracker.resolveChannelInGuild(guild, channelId);
    }

    async sendSlotPromptForClan(clanKey, options = {}) {
        const tracker = this.manager.getTracker(clanKey);
        if (!tracker) return { ok: false, clanKey, error: 'Unknown clan' };
        if (!tracker.initialized) {
            await tracker.initialize();
        } else {
            await tracker.refreshConfig();
        }

        const config = tracker.config || tracker.getFallbackConfig();
        if (!config.enabled) {
            return { ok: false, clanKey, skipped: true, reason: 'Tracker disabled' };
        }

        const targetChannelId = config.proposalChannelId || config.reportChannelId;
        if (!targetChannelId) {
            return { ok: false, clanKey, skipped: true, reason: 'No clan text channel configured' };
        }

        const channel = await this.resolveClanTextChannel(tracker, targetChannelId);
        if (!channel || typeof channel.send !== 'function' || (channel.isTextBased && !channel.isTextBased())) {
            return { ok: false, clanKey, skipped: true, reason: `Channel ${targetChannelId} unavailable` };
        }

        const payload = buildSlotPromptPayload(tracker, new Date(), options.slots);
        const msg = await channel.send(payload);
        console.log(`✓ [Gathering:${config.clanKey}] Daily slot prompt sent to <#${targetChannelId}> (${msg?.id || 'ok'})`);
        return { ok: true, clanKey: config.clanKey, channelId: targetChannelId, messageId: msg?.id || null };
    }

    async broadcastDailySlotPrompts(targetClanKey = null, options = {}) {
        const keys = targetClanKey
            ? [String(targetClanKey).toUpperCase()]
            : Array.from(this.manager.trackers.keys());

        const results = [];
        for (const key of keys) {
            try {
                results.push(await this.sendSlotPromptForClan(key, options));
            } catch (err) {
                console.warn(`⚠ [Gathering:${key}] Failed sending slot prompt:`, err.message);
                results.push({ ok: false, clanKey: key, error: err.message });
            }
        }
        return results;
    }

    startDailySchedule() {
        if (this.dailyTimer) {
            clearTimeout(this.dailyTimer);
            this.dailyTimer = null;
        }

        const scheduleNext = () => {
            const { hour, minute } = this.getPromptHourMinute();
            const delayMs = getDelayUntilNextScheduledTime(hour, minute);
            const hoursUntil = Math.floor(delayMs / (1000 * 60 * 60));
            const minutesUntil = Math.floor((delayMs % (1000 * 60 * 60)) / (1000 * 60));

            console.log(
                `📅 [CommunityGathering] Next 4-clan daily slot booking prompt in ${hoursUntil}h ${minutesUntil}m `
                + `(${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} IST)`
            );

            this.dailyTimer = setTimeout(async () => {
                this.dailyTimer = null;
                await this.broadcastDailySlotPrompts().catch(err => {
                    console.error('[CommunityGathering] Daily slot prompt broadcast failed:', err.message);
                });
                scheduleNext();
            }, delayMs);
            if (typeof this.dailyTimer.unref === 'function') {
                this.dailyTimer.unref();
            }
        };

        scheduleNext();
    }

    async disablePromptButtons(interaction, footerNote) {
        try {
            if (!interaction.message?.components?.length) return;
            const disabledRows = interaction.message.components.map(comp => {
                const row = ActionRowBuilder.from(comp);
                row.components.forEach(btn => btn.setDisabled(true));
                return row;
            });
            const editPayload = { components: disabledRows };
            if (footerNote && interaction.message.embeds?.length > 0) {
                const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0]).setFooter({ text: footerNote });
                editPayload.embeds = [updatedEmbed];
            }
            await interaction.message.edit(editPayload);
        } catch (err) {
            // Non-fatal if original message was deleted or lacks edit permission.
        }
    }

    async confirmSlot(clanKey, slotCode, confirmedBy, options = {}) {
        const tracker = this.manager.getTracker(clanKey);
        if (!tracker) return { ok: false, error: 'Unknown clan tracker.' };
        if (!tracker.initialized) await tracker.initialize();
        else await tracker.refreshConfig();

        const config = tracker.config || tracker.getFallbackConfig();
        if (!config.enabled) return { ok: false, error: `${config.clanName} tracker is disabled.` };
        if (tracker.activeSession) {
            return { ok: false, error: `${formatClanDisplayName(config.clanName, config.clanId)} already has a LIVE meeting running (\`${tracker.activeSession.gatheringId}\`).` };
        }

        const slotDef = DEFAULT_SLOTS.find(s => s.code === String(slotCode)) || parseSlotDefinition(slotCode);
        if (!slotDef) return { ok: false, error: `Invalid time slot \`${slotCode}\`.` };

        const durationMs = options.durationMs ?? tracker.options?.maxDurationMs ?? ONE_HOUR_MS;
        const { startTime, endTime, delayMs } = computeScheduledSlotWindow(
            slotDef.hour,
            slotDef.minute,
            options.now || new Date(),
            durationMs
        );

        this.clearClanScheduleTimers(config.clanKey);

        const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
        const targetChannelId = config.proposalChannelId || config.reportChannelId;
        const channel = await this.resolveClanTextChannel(tracker, targetChannelId);
        const mention = config.roleId ? `<@&${config.roleId}> ` : '';
        const windowLabel = `${formatISTTime(startTime)} – ${formatISTTime(endTime)} IST`;
        const dateLabel = formatISTDate(startTime);

        if (channel && typeof channel.send === 'function') {
            await channel.send({
                content: `${mention}✅ **${clanDisplay} Gathering Confirmed** | 📅 **${dateLabel}** | ⏰ **${windowLabel}** | 📍 <#${config.voiceChannelId}> • Confirmed by **${confirmedBy}**`,
            }).catch(err => console.warn(`[Gathering:${config.clanKey}] Confirm message failed:`, err.message));
        }

        const entry = {
            reminderTimer: null,
            startTimer: null,
            startTime,
            endTime,
            confirmedBy,
        };

        const reminderDelayMs = delayMs - REMINDER_LEAD_MS;
        if (reminderDelayMs > 0) {
            entry.reminderTimer = setTimeout(async () => {
                entry.reminderTimer = null;
                const ch = await this.resolveClanTextChannel(tracker, targetChannelId);
                if (ch && typeof ch.send === 'function') {
                    await ch.send({
                        content: `${mention}⏰ **${clanDisplay} Gathering starts in 5 minutes!** | ⏰ **${formatISTTime(startTime)} IST** | 📍 Join: <#${config.voiceChannelId}>`,
                    }).catch(() => {});
                }
            }, reminderDelayMs);
            if (typeof entry.reminderTimer.unref === 'function') entry.reminderTimer.unref();
        }

        const startMeetingNow = async () => {
            entry.startTimer = null;
            this.clanSchedules.delete(config.clanKey);

            const ch = await this.resolveClanTextChannel(tracker, targetChannelId);
            if (ch && typeof ch.send === 'function') {
                await ch.send({
                    content: `${mention}🔴 **${clanDisplay} Gathering is LIVE NOW!** | ⏰ **${windowLabel}** | 📍 Voice Room: <#${config.voiceChannelId}>`,
                }).catch(() => {});
            }

            await tracker.startScheduledSession(startTime);
            console.log(`✓ [Gathering:${config.clanKey}] Scheduled meeting started (${windowLabel}); 1-hour continuous tracking active.`);
        };

        if (delayMs > 0) {
            entry.startTimer = setTimeout(() => {
                startMeetingNow().catch(err => {
                    console.error(`[Gathering:${config.clanKey}] Failed starting scheduled session:`, err.message);
                });
            }, delayMs);
            if (typeof entry.startTimer.unref === 'function') entry.startTimer.unref();
            this.clanSchedules.set(config.clanKey, entry);
        } else {
            await startMeetingNow();
        }

        return {
            ok: true,
            clanKey: config.clanKey,
            clanDisplay,
            channelId: targetChannelId,
            startTime,
            endTime,
            delayMs,
            windowLabel,
            dateLabel,
        };
    }

    async cancelSlot(clanKey, cancelledBy) {
        const tracker = this.manager.getTracker(clanKey);
        if (!tracker) return { ok: false, error: 'Unknown clan tracker.' };
        if (!tracker.initialized) await tracker.initialize();

        const config = tracker.config || tracker.getFallbackConfig();
        this.clearClanScheduleTimers(config.clanKey);

        if (tracker.activeSession) {
            await tracker.stop('interrupted');
        }

        const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
        const targetChannelId = config.proposalChannelId || config.reportChannelId;
        const channel = await this.resolveClanTextChannel(tracker, targetChannelId);
        const mention = config.roleId ? `<@&${config.roleId}> ` : '';
        if (channel && typeof channel.send === 'function') {
            await channel.send({
                content: `${mention}❌ **${clanDisplay} Gathering Cancelled** | Cancelled by **${cancelledBy}**`,
            }).catch(() => {});
        }

        return { ok: true, clanKey: config.clanKey, clanDisplay, channelId: targetChannelId };
    }

    async handleSlotInteraction(interaction) {
        const customId = interaction.customId || '';
        if (!customId.startsWith('cg_slot:') && !customId.startsWith('cg_cancel:')) {
            return false;
        }

        const deferred = await interaction.deferReply({ flags: MessageFlags.Ephemeral }).then(() => true, () => false);
        if (!deferred) {
            return true;
        }

        const parts = customId.split(':');
        const action = parts[0];
        const clanKey = parts[1];
        const tracker = this.manager.getTracker(clanKey);
        if (!tracker) {
            await interaction.editReply({ content: '❌ Unknown clan tracker.' });
            return true;
        }
        if (!tracker.initialized) await tracker.initialize();

        const config = tracker.config || tracker.getFallbackConfig();
        if (!config.guildId || interaction.guildId !== config.guildId) {
            await interaction.editReply({ content: '❌ This action is only valid inside the configured community server.' });
            return true;
        }

        if (!isAuthorizedClanOrganizer(interaction, config)) {
            await interaction.editReply({ content: '❌ Only Captain Bash organizers or administrators for this clan can confirm or cancel slots.' });
            return true;
        }

        const actorName = interaction.member?.displayName || interaction.user.username;

        if (action === 'cg_cancel') {
            const res = await this.cancelSlot(clanKey, actorName);
            if (!res.ok) {
                await interaction.editReply({ content: `❌ ${res.error}` });
                return true;
            }
            await this.disablePromptButtons(interaction, `Cancelled by ${actorName}`);
            await interaction.editReply({ content: `❌ **${res.clanDisplay}** gathering cancelled for today.` });
            return true;
        }

        const slotCode = parts[2];
        const res = await this.confirmSlot(clanKey, slotCode, actorName);
        if (!res.ok) {
            await interaction.editReply({ content: `❌ ${res.error}` });
            return true;
        }

        await this.disablePromptButtons(interaction, `Confirmed: ${res.windowLabel} by ${actorName}`);
        await interaction.editReply({
            content: `✅ **${res.clanDisplay}** gathering confirmed for **${res.dateLabel} • ${res.windowLabel}**!\nTracking starts automatically at **${formatISTTime(res.startTime)} IST** and runs continuously for **1 hour**.`,
        });
        return true;
    }
}

module.exports = {
    DEFAULT_SLOTS,
    CommunityGatheringScheduler,
    buildSlotPromptPayload,
    computeScheduledSlotWindow,
    formatSlotLabel,
    parseSlotDefinition,
    isAuthorizedClanOrganizer,
};
