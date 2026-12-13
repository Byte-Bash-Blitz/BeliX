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
const crypto = require('crypto');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const REMINDER_LEAD_MS = 5 * 60 * 1000;
const LATE_CONFIRM_GRACE_MS = 15 * 60 * 1000;
const MAX_TIMEOUT_MS = 0x7fffffff;

const DEFAULT_SLOTS = [
    { code: '1900', hour: 19, minute: 0, label: '7:00 PM' },
    { code: '1930', hour: 19, minute: 30, label: '7:30 PM' },
    { code: '2000', hour: 20, minute: 0, label: '8:00 PM' },
    { code: '2030', hour: 20, minute: 30, label: '8:30 PM' },
    { code: '2100', hour: 21, minute: 0, label: '9:00 PM' },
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

function getISTDateKey(date = new Date()) {
    const shifted = new Date(date.getTime() + IST_OFFSET_MS);
    return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

function isValidISTDateKey(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return false;
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day;
}

function getSlotStartTime(meetingDate, hour, minute) {
    if (!isValidISTDateKey(meetingDate)) throw new Error('Meeting date must be a valid YYYY-MM-DD IST date.');
    const [year, month, day] = meetingDate.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MS);
}

function setSafeTimeout(callback, delayMs) {
    let remaining = Math.max(0, delayMs);
    let timer = null;
    const schedule = () => {
        const delay = Math.min(remaining, MAX_TIMEOUT_MS);
        timer = setTimeout(() => {
            remaining -= delay;
            if (remaining > 0) schedule();
            else callback();
        }, delay);
        if (typeof timer.unref === 'function') timer.unref();
    };
    schedule();
    return {
        clear() {
            if (timer) clearTimeout(timer);
        },
        unref() {
            if (timer && typeof timer.unref === 'function') timer.unref();
        },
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
function computeScheduledSlotWindow(hour, minute, now = new Date(), durationMs = ONE_HOUR_MS, meetingDate = null) {
    const dateKey = meetingDate || getISTDateKey(now);
    const slotMs = getSlotStartTime(dateKey, hour, minute).getTime();
    const elapsedMs = now.getTime() - slotMs;
    if (meetingDate && elapsedMs > LATE_CONFIRM_GRACE_MS) {
        throw new Error('That meeting slot has already passed in Asia/Kolkata time.');
    }
    const startMs = elapsedMs > 0 ? now.getTime() : slotMs;
    const delayMs = Math.max(0, slotMs - now.getTime());
    const startTime = new Date(startMs);
    const endTime = new Date(startMs + durationMs);
    return { startTime, endTime, delayMs };
}

/**
 * Builds the Discord embed + slot selection buttons for a single clan's text channel.
 */
function buildSlotPromptPayload(tracker, now = new Date(), meetingDate = getISTDateKey(now), bookings = []) {
    const slots = DEFAULT_SLOTS;
    const config = tracker.config || tracker.getFallbackConfig();
    const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
    const dateLabel = formatISTDate(getSlotStartTime(meetingDate, 0, 0));
    const mentionLine = config.roleId ? `<@&${config.roleId}> ` : '';
    const latestBookings = new Map();
    for (const booking of bookings) {
        const code = String(booking.start_time || '').replace(':', '').slice(0, 4);
        const previous = latestBookings.get(code);
        if (!previous || String(booking.created_at || '') >= String(previous.created_at || '')) {
            latestBookings.set(code, booking);
        }
    }

    const embed = new EmbedBuilder()
        .setColor('#3B82F6')
        .setTitle(`📅 ${clanDisplay} — Gathering Slots (${dateLabel})`)
        .setDescription([
            `Select a meeting start time for **${clanDisplay}** on **${dateLabel}** below.`,
            config.voiceChannelId ? `🔊 **Voice Channel:** <#${config.voiceChannelId}>` : null,
            `⏱️ **Tracking:** Starts at the selected time and tracks continuously for **1 hour**.`,
            `📊 **Report:** Sent automatically after a completed meeting.`,
        ].filter(Boolean).join('\n'))
        .setFooter({ text: `Times are Asia/Kolkata (IST) • ${clanDisplay}` })
        .setTimestamp(now);

    const slotRow = new ActionRowBuilder().addComponents(...slots.map(slot => {
        const booking = latestBookings.get(slot.code);
        const state = ({
            booked: 'Booked',
            confirmed: 'Confirmed',
            completed: 'Completed',
            cancelled: 'Cancelled',
        })[booking?.status] || 'Available';
        return new ButtonBuilder()
            .setCustomId(`cg_slot:${config.clanKey}:${meetingDate}:${slot.code}`)
            .setLabel(`${slot.label} · ${state}`)
            .setStyle(booking?.status === 'confirmed' || booking?.status === 'booked' ? ButtonStyle.Secondary : ButtonStyle.Primary)
            .setDisabled(booking?.status === 'confirmed' || booking?.status === 'booked');
    }));
    const cancelRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`cg_cancel:${config.clanKey}:${meetingDate}`)
            .setLabel(`Cancel ${dateLabel}`)
            .setStyle(ButtonStyle.Danger)
    );

    return {
        content: `${mentionLine}🗳️ **${clanDisplay} Meeting Schedule** — Select a slot:`,
        embeds: [embed],
        components: [slotRow, cancelRow],
    };
}

class CommunityGatheringScheduler {
    constructor(manager, options = {}) {
        this.manager = manager;
        this.options = options || {};
        this.dailyTimer = null;
        this.clanSchedules = new Map();
        this.localBookings = new Map();
    }

    getPromptHourMinute() {
        const hourRaw = this.options.promptHour ?? process.env.COMMUNITY_PROMPT_HOUR ?? 18;
        const minuteRaw = this.options.promptMinute ?? process.env.COMMUNITY_PROMPT_MINUTE ?? 0;
        const hour = Number.isFinite(Number(hourRaw)) ? Number(hourRaw) : 18;
        const minute = Number.isFinite(Number(minuteRaw)) ? Number(minuteRaw) : 0;
        return { hour, minute };
    }

    clearScheduleTimer(scheduleKey) {
        const entry = this.clanSchedules.get(scheduleKey);
        if (!entry) return;
        if (entry.reminderTimer) clearTimeout(entry.reminderTimer);
        if (entry.startTimer?.clear) entry.startTimer.clear();
        else if (entry.startTimer) clearTimeout(entry.startTimer);
        if (entry.completionTimer) clearTimeout(entry.completionTimer);
        this.clanSchedules.delete(scheduleKey);
    }

    clearClanScheduleTimers(clanKey, meetingDate = null) {
        const prefix = `${String(clanKey || '').toUpperCase()}:`;
        for (const scheduleKey of this.clanSchedules.keys()) {
            if (scheduleKey.startsWith(prefix) && (!meetingDate || scheduleKey.startsWith(`${prefix}${meetingDate}:`))) {
                this.clearScheduleTimer(scheduleKey);
            }
        }
    }

    dispose() {
        if (this.dailyTimer) {
            clearTimeout(this.dailyTimer);
            this.dailyTimer = null;
        }
        for (const scheduleKey of Array.from(this.clanSchedules.keys())) {
            this.clearScheduleTimer(scheduleKey);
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

        const meetingDate = options.meetingDate || getISTDateKey(new Date());
        if (!isValidISTDateKey(meetingDate)) {
            return { ok: false, clanKey, error: 'Meeting date must be a valid YYYY-MM-DD IST date.' };
        }
        let bookings = [];
        if (tracker.storage?.getSlotBookings) {
            bookings = await tracker.storage.getSlotBookings(config.guildId, config.clanId, meetingDate);
        }
        bookings = this.mergeLocalBookings(config.clanKey, meetingDate, bookings);
        const payload = buildSlotPromptPayload(tracker, new Date(), meetingDate, bookings);
        const msg = await channel.send(payload);
        console.log(`✓ [Gathering:${config.clanKey}] Daily slot prompt sent to <#${targetChannelId}> (${msg?.id || 'ok'})`);
        return { ok: true, clanKey: config.clanKey, channelId: targetChannelId, messageId: msg?.id || null };
    }

    localBookingKey(clanKey, meetingDate, slotCode) {
        return `${String(clanKey || '').toUpperCase()}:${meetingDate}:${slotCode}`;
    }

    mergeLocalBookings(clanKey, meetingDate, bookings = []) {
        const merged = new Map((bookings || []).map(booking => [booking.booking_id || booking.bookingId, booking]));
        for (const booking of this.localBookings.values()) {
            if (booking.clanKey === String(clanKey || '').toUpperCase() && booking.meetingDate === meetingDate) {
                merged.set(booking.bookingId, booking);
            }
        }
        return Array.from(merged.values());
    }

    async restoreConfirmedBookings() {
        const fromDate = getISTDateKey(new Date());
        for (const tracker of this.manager.trackers.values()) {
            if (!tracker.initialized) await tracker.initialize();
            const config = tracker.config || tracker.getFallbackConfig();
            if (!config.enabled || !tracker.storage?.getUpcomingSlotBookings) continue;
            const bookings = await tracker.storage.getUpcomingSlotBookings(config.guildId, config.clanId, fromDate);
            for (const booking of bookings) {
                const slotCode = String(booking.start_time || '').replace(':', '').slice(0, 4);
                const slot = DEFAULT_SLOTS.find(candidate => candidate.code === slotCode);
                if (!slot || booking.status !== 'confirmed') continue;
                if (getSlotStartTime(booking.meeting_date, slot.hour, slot.minute).getTime() < Date.now() - LATE_CONFIRM_GRACE_MS) {
                    continue;
                }
                await this.scheduleConfirmedSlot(tracker, slot, {
                    meetingDate: booking.meeting_date,
                    confirmedBy: booking.confirmed_by,
                    startTime: getSlotStartTime(booking.meeting_date, slot.hour, slot.minute),
                    bookingId: booking.booking_id,
                }, false);
            }
        }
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
                `📅 [CommunityGathering] Next 4-clan daily slot schedule in ${hoursUntil}h ${minutesUntil}m `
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

        this.restoreConfirmedBookings().catch(error => {
            console.error('[CommunityGathering] Failed restoring confirmed slot bookings:', error.message);
        });
        scheduleNext();
    }

    async refreshPromptMessage(interaction, tracker, meetingDate) {
        try {
            if (!interaction.message?.components?.length) return;
            const config = tracker.config || tracker.getFallbackConfig();
            const persisted = tracker.storage?.getSlotBookings
                ? await tracker.storage.getSlotBookings(config.guildId, config.clanId, meetingDate)
                : [];
            const bookings = this.mergeLocalBookings(config.clanKey, meetingDate, persisted);
            const payload = buildSlotPromptPayload(tracker, new Date(), meetingDate, bookings);
            await interaction.message.edit({ embeds: payload.embeds, components: payload.components });
        } catch (error) {
            console.warn(`[Gathering:${tracker.clanKey}] Failed updating slot prompt:`, error.message);
        }
    }

    async scheduleConfirmedSlot(tracker, slotDef, booking, notify = true) {
        const config = tracker.config || tracker.getFallbackConfig();
        const { meetingDate, confirmedBy, bookingId } = booking;
        const { startTime, endTime, delayMs } = computeScheduledSlotWindow(
            slotDef.hour,
            slotDef.minute,
            new Date(),
            tracker.options?.maxDurationMs ?? ONE_HOUR_MS,
            meetingDate
        );
        const scheduleKey = this.localBookingKey(config.clanKey, meetingDate, slotDef.code);
        if (this.clanSchedules.has(scheduleKey)) return this.clanSchedules.get(scheduleKey);

        const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
        const targetChannelId = config.proposalChannelId || config.reportChannelId;
        const channel = await this.resolveClanTextChannel(tracker, targetChannelId);
        const mention = config.roleId ? `<@&${config.roleId}> ` : '';
        const windowLabel = `${formatISTTime(startTime)} – ${formatISTTime(endTime)} IST`;
        const dateLabel = formatISTDate(getSlotStartTime(meetingDate, slotDef.hour, slotDef.minute));

        if (notify && channel && typeof channel.send === 'function') {
            await channel.send({
                content: `${mention}✅ **${clanDisplay} Gathering Confirmed** | 📅 **${dateLabel}** | ⏰ **${windowLabel}** | 📍 <#${config.voiceChannelId}> • Confirmed by **${confirmedBy}**`,
            }).catch(error => console.warn(`[Gathering:${config.clanKey}] Confirm message failed:`, error.message));
        }

        const entry = {
            reminderTimer: null,
            startTimer: null,
            startTime,
            endTime,
            confirmedBy,
            bookingId,
        };
        this.clanSchedules.set(scheduleKey, entry);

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
            if (entry.reminderTimer) {
                clearTimeout(entry.reminderTimer);
                entry.reminderTimer = null;
            }
            const ch = await this.resolveClanTextChannel(tracker, targetChannelId);
            if (ch && typeof ch.send === 'function') {
                await ch.send({
                    content: `${mention}🔴 **${clanDisplay} Gathering is LIVE NOW!** | ⏰ **${windowLabel}** | 📍 Voice Room: <#${config.voiceChannelId}>`,
                }).catch(() => {});
            }
            const session = await tracker.startScheduledSession(startTime, bookingId);
            entry.gatheringId = session?.gatheringId || null;
            entry.completionTimer = setTimeout(() => {
                const localBooking = this.localBookings.get(scheduleKey);
                if (localBooking?.status === 'confirmed') {
                    localBooking.status = 'completed';
                    this.localBookings.set(scheduleKey, localBooking);
                }
                this.clearScheduleTimer(scheduleKey);
            }, endTime.getTime() - startTime.getTime());
            if (typeof entry.completionTimer.unref === 'function') entry.completionTimer.unref();
            console.log(`✓ [Gathering:${config.clanKey}] Scheduled meeting started (${windowLabel}); 1-hour continuous tracking active.`);
        };

        if (delayMs > 0) {
            entry.startTimer = setSafeTimeout(() => {
                startMeetingNow().catch(error => {
                    console.error(`[Gathering:${config.clanKey}] Failed starting scheduled session:`, error.message);
                });
            }, delayMs);
        } else {
            await startMeetingNow();
        }
        return entry;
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

        const slotDef = DEFAULT_SLOTS.find(s => s.code === String(slotCode));
        if (!slotDef) return { ok: false, error: `Invalid time slot \`${slotCode}\`.` };

        const meetingDate = options.meetingDate || getISTDateKey(options.now || new Date());
        if (!isValidISTDateKey(meetingDate)) {
            return { ok: false, error: 'Meeting date must be a valid YYYY-MM-DD IST date.' };
        }
        const scheduleKey = this.localBookingKey(config.clanKey, meetingDate, slotDef.code);
        if (this.localBookings.get(scheduleKey)?.status === 'confirmed') {
            return { ok: false, error: 'This clan already has an active booking for that date and time.' };
        }
        let startTime;
        try {
            ({ startTime } = computeScheduledSlotWindow(
                slotDef.hour,
                slotDef.minute,
                options.now || new Date(),
                tracker.options?.maxDurationMs ?? ONE_HOUR_MS,
                meetingDate
            ));
        } catch (error) {
            return { ok: false, error: error.message };
        }

        const persistedBookings = tracker.storage?.getSlotBookings
            ? await tracker.storage.getSlotBookings(config.guildId, config.clanId, meetingDate)
            : [];
        const activeBookings = this.mergeLocalBookings(config.clanKey, meetingDate, persistedBookings)
            .filter(booking => ['booked', 'confirmed'].includes(booking.status));
        const durationMs = tracker.options?.maxDurationMs ?? ONE_HOUR_MS;
        const hasOverlappingBooking = activeBookings.some(booking => {
            const existingCode = String(booking.start_time || '').replace(':', '').slice(0, 4);
            const existingSlot = DEFAULT_SLOTS.find(candidate => candidate.code === existingCode);
            return existingSlot
                && Math.abs(
                    getSlotStartTime(meetingDate, existingSlot.hour, existingSlot.minute).getTime()
                    - getSlotStartTime(meetingDate, slotDef.hour, slotDef.minute).getTime()
                ) < durationMs;
        });
        if (hasOverlappingBooking) {
            return { ok: false, error: 'This clan already has an active booking for that date and overlapping meeting time.' };
        }

        const bookingId = crypto.randomBytes(16).toString('hex');
        const booking = {
            bookingId,
            communityServerId: config.guildId,
            clanId: config.clanId,
            clanName: config.clanName,
            clanKey: config.clanKey,
            meetingDate,
            start_time: `${String(slotDef.hour).padStart(2, '0')}:${String(slotDef.minute).padStart(2, '0')}:00`,
            confirmedBy,
            status: 'confirmed',
        };
        try {
            if (tracker.storage?.createSlotBooking) {
                const stored = await tracker.storage.createSlotBooking(booking);
                if (stored) booking.bookingId = stored.booking_id;
            }
        } catch (error) {
            if (error.code === '23505') {
                return { ok: false, error: 'This clan already has an active booking for that date and time.' };
            }
            throw error;
        }
        this.localBookings.set(scheduleKey, booking);

        const entry = await this.scheduleConfirmedSlot(tracker, slotDef, booking, true);
        const dateLabel = formatISTDate(getSlotStartTime(meetingDate, slotDef.hour, slotDef.minute));
        const windowLabel = `${formatISTTime(entry.startTime)} – ${formatISTTime(entry.endTime)} IST`;
        return { ok: true, clanKey: config.clanKey, clanDisplay: formatClanDisplayName(config.clanName, config.clanId), startTime: entry.startTime, endTime: entry.endTime, delayMs: entry.startTime.getTime() - Date.now(), windowLabel, dateLabel };
    }

    async cancelSlot(clanKey, cancelledBy, meetingDate = getISTDateKey(new Date())) {
        const tracker = this.manager.getTracker(clanKey);
        if (!tracker) return { ok: false, error: 'Unknown clan tracker.' };
        if (!tracker.initialized) await tracker.initialize();

        const config = tracker.config || tracker.getFallbackConfig();
        if (!isValidISTDateKey(meetingDate)) {
            return { ok: false, error: 'Meeting date must be a valid YYYY-MM-DD IST date.' };
        }
        let cancelledBookings = [];
        if (tracker.storage?.cancelSlotBookings) {
            cancelledBookings = await tracker.storage.cancelSlotBookings(
                config.guildId,
                config.clanId,
                meetingDate,
                cancelledBy,
                new Date()
            );
        }
        for (const [key, booking] of this.localBookings.entries()) {
            if (booking.clanKey === config.clanKey && booking.meetingDate === meetingDate && booking.status === 'confirmed') {
                booking.status = 'cancelled';
                booking.cancelledBy = cancelledBy;
                booking.cancelledAt = new Date().toISOString();
                this.localBookings.set(key, booking);
            }
        }
        this.clearClanScheduleTimers(config.clanKey, meetingDate);

        if (tracker.activeSession && getISTDateKey(tracker.activeSession.startTime) === meetingDate) {
            await tracker.stop('cancelled', { cancelledBy });
        }

        const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);
        const targetChannelId = config.proposalChannelId || config.reportChannelId;
        const channel = await this.resolveClanTextChannel(tracker, targetChannelId);
        const mention = config.roleId ? `<@&${config.roleId}> ` : '';
        if (channel && typeof channel.send === 'function') {
            await channel.send({
                content: `${mention}❌ **${clanDisplay} Gathering Cancelled** | 📅 **${formatISTDate(getSlotStartTime(meetingDate, 0, 0))}** | Cancelled by **${cancelledBy}**`,
            }).catch(() => {});
        }

        return { ok: true, clanKey: config.clanKey, clanDisplay, channelId: targetChannelId, meetingDate, cancelledBookings };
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

        const configuredTextChannelId = config.proposalChannelId || config.reportChannelId;
        if (configuredTextChannelId && interaction.channelId !== configuredTextChannelId) {
            await interaction.editReply({ content: '❌ This slot action must be used in the configured channel for this clan.' });
            return true;
        }

        if (!isAuthorizedClanOrganizer(interaction, config)) {
            await interaction.editReply({ content: '❌ Only Captain Bash organizers or administrators for this clan can confirm or cancel slots.' });
            return true;
        }

        const actorName = interaction.member?.displayName || interaction.user.username;
        const legacyOrCurrentDate = action === 'cg_cancel'
            ? (parts[2] || getISTDateKey(new Date()))
            : (parts[2]?.includes('-') ? parts[2] : getISTDateKey(new Date()));
        const slotCode = action === 'cg_slot' && parts[3] ? parts[3] : parts[2];

        if (action === 'cg_cancel') {
            const res = await this.cancelSlot(clanKey, actorName, legacyOrCurrentDate);
            if (!res.ok) {
                await interaction.editReply({ content: `❌ ${res.error}` });
                return true;
            }
            await this.refreshPromptMessage(interaction, tracker, legacyOrCurrentDate);
            await interaction.editReply({ content: `❌ **${res.clanDisplay}** gathering cancelled for **${formatISTDate(getSlotStartTime(legacyOrCurrentDate, 0, 0))}**.` });
            return true;
        }

        const res = await this.confirmSlot(clanKey, slotCode, actorName, { meetingDate: legacyOrCurrentDate });
        if (!res.ok) {
            await interaction.editReply({ content: `❌ ${res.error}` });
            return true;
        }

        await this.refreshPromptMessage(interaction, tracker, legacyOrCurrentDate);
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
    getISTDateKey,
    getSlotStartTime,
    isValidISTDateKey,
    isAuthorizedClanOrganizer,
};
