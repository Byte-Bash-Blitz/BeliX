const crypto = require('crypto');
const { GatheringStorage } = require('./gatheringStorage');
const { buildGatheringReportEmbed } = require('./gatheringReport');
const { getSupabase, isDatabaseAvailable } = require('../../database/db');

const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000; // 1 hour minimum continuous meeting window
const DEFAULT_HARD_MAX_DURATION_MS = 4 * 60 * 60 * 1000; // 4 hour safety cap for AFK sessions

function resolveDurationMs(optionValue, envVarName, fallbackMs) {
    const raw = optionValue !== undefined ? optionValue : process.env[envVarName];
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallbackMs;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return fallbackMs;
}

function secondsBetween(start, end = new Date()) {
    return Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000));
}

function mergeIntervals(intervals, now = new Date()) {
    const valid = (intervals || [])
        .map(interval => ({
            start: new Date(interval.joinedAt || interval.joined_at),
            end: interval.leftAt ? new Date(interval.leftAt) : (interval.left_at ? new Date(interval.left_at) : now),
        }))
        .filter(interval => !Number.isNaN(interval.start.getTime()) && !Number.isNaN(interval.end.getTime()) && interval.end >= interval.start)
        .sort((a, b) => a.start - b.start);

    let total = 0;
    let current = null;
    for (const interval of valid) {
        if (!current) {
            current = { start: interval.start, end: interval.end };
        } else if (interval.start <= current.end) {
            if (interval.end > current.end) current.end = interval.end;
        } else {
            total += secondsBetween(current.start, current.end);
            current = interval;
        }
    }
    if (current) total += secondsBetween(current.start, current.end);
    return total;
}

class GatheringTracker {
    constructor(client, clanKey, storage = null, options = {}) {
        this.client = client;
        this.clanKey = clanKey;
        this.storage = storage || new GatheringStorage(getSupabase(), isDatabaseAvailable);
        this.options = options || {};
        this.autoStartOnJoin = options.autoStartOnJoin === true;
        this.config = null;
        this.activeSession = null;
        this.lastCompletedSession = null;
        this.attendance = new Map();
        this.initialized = false;
        this._queue = Promise.resolve();
        this._maxDurationTimer = null;
    }

    _clearSessionTimers() {
        if (this._maxDurationTimer) {
            clearTimeout(this._maxDurationTimer);
            this._maxDurationTimer = null;
        }
    }

    dispose() {
        this._clearSessionTimers();
    }

    getMinTrackingDurationMs() {
        return resolveDurationMs(
            this.options.minDurationMs ?? this.options.maxDurationMs,
            'COMMUNITY_GATHERING_MAX_DURATION_MS',
            DEFAULT_MAX_DURATION_MS
        );
    }

    getHardMaxDurationMs() {
        return resolveDurationMs(
            this.options.hardMaxDurationMs,
            'COMMUNITY_GATHERING_HARD_MAX_DURATION_MS',
            DEFAULT_HARD_MAX_DURATION_MS
        );
    }

    getActiveInChannelCount() {
        let count = 0;
        for (const attendance of this.attendance.values()) {
            if (attendance.currentVoiceStatus === 'in-channel') count++;
        }
        return count;
    }

    hasMinDurationElapsed(now = new Date()) {
        if (!this.activeSession) return false;
        const startMs = new Date(this.activeSession.startTime).getTime();
        if (Number.isNaN(startMs)) return false;
        return (now.getTime() - startMs) >= this.getMinTrackingDurationMs();
    }

    _scheduleMaxDurationTimer() {
        if (!this.activeSession || this._maxDurationTimer) return;
        const minMs = this.getMinTrackingDurationMs();
        const hardMaxMs = Math.max(minMs, this.getHardMaxDurationMs());
        const startMs = new Date(this.activeSession.startTime).getTime();
        const elapsedMs = Number.isNaN(startMs) ? 0 : Math.max(0, Date.now() - startMs);
        const rawRemaining = minMs - elapsedMs;
        // Defer past-due crash-recovery check briefly so startup inspection finishes first.
        const delayMs = rawRemaining > 0
            ? rawRemaining
            : (minMs >= 5000 ? 250 : 10);

        this._maxDurationTimer = setTimeout(() => {
            this._maxDurationTimer = null;
            if (!this.activeSession) return;
            const inChannelCount = this.getActiveInChannelCount();
            if (inChannelCount === 0) {
                console.log(`⏰ [Gathering:${this.clanKey}] 1-hour minimum passed and voice channel is empty; finalizing attendance & sending report.`);
                this.stop('completed').catch(err => {
                    console.warn(`⚠ [Gathering:${this.clanKey}] Auto-stop on completion failed:`, err.message);
                });
                return;
            }

            console.log(`⏳ [Gathering:${this.clanKey}] 1-hour minimum reached with ${inChannelCount} member(s) still in voice; continuing until everyone leaves.`);
            const currentElapsed = Number.isNaN(startMs) ? 0 : Math.max(0, Date.now() - startMs);
            const hardRemaining = hardMaxMs - currentElapsed;
            if (hardRemaining > 0) {
                this._maxDurationTimer = setTimeout(() => {
                    this._maxDurationTimer = null;
                    if (!this.activeSession) return;
                    console.log(`⏰ [Gathering:${this.clanKey}] Safety max duration reached; finalizing attendance & sending report.`);
                    this.stop('completed').catch(err => {
                        console.warn(`⚠ [Gathering:${this.clanKey}] Auto-stop on safety cap failed:`, err.message);
                    });
                }, hardRemaining);
                if (typeof this._maxDurationTimer.unref === 'function') {
                    this._maxDurationTimer.unref();
                }
            }
        }, delayMs);
        if (typeof this._maxDurationTimer.unref === 'function') {
            this._maxDurationTimer.unref();
        }
    }

    enqueue(task) {
        const next = this._queue.then(() => task());
        // Keep queue chain alive even if an individual task rejects.
        this._queue = next.catch(() => {});
        return next;
    }

    async resolveChannelInGuild(guild, channelId) {
        if (!channelId) return null;
        if (guild) {
            let channel = guild.channels?.cache?.get(channelId) || null;
            if (!channel && typeof guild.channels?.fetch === 'function') {
                channel = await guild.channels.fetch(channelId).catch(() => null);
            }
            if (channel) return channel;
        }
        let clientChannel = this.client?.channels?.cache?.get(channelId) || null;
        if (!clientChannel && typeof this.client?.channels?.fetch === 'function') {
            clientChannel = await this.client.channels.fetch(channelId).catch(() => null);
        }
        if (clientChannel && guild?.id) {
            const chGuildId = clientChannel.guild?.id || clientChannel.guildId;
            if (chGuildId && chGuildId !== guild.id) return null;
        }
        return clientChannel;
    }

    async resolveGuildAndChannel() {
        if (!this.config?.guildId || !this.config?.voiceChannelId) {
            return { guild: null, channel: null };
        }
        let guild = this.client.guilds?.cache?.get(this.config.guildId) || null;
        if (!guild && typeof this.client.guilds?.fetch === 'function') {
            guild = await this.client.guilds.fetch(this.config.guildId).catch(() => null);
        }
        if (!guild) return { guild: null, channel: null };

        const channel = await this.resolveChannelInGuild(guild, this.config.voiceChannelId);
        return { guild, channel };
    }

    getFallbackConfig() {
        if (!/^[A-Z0-9_]+$/.test(this.clanKey)) {
            throw new Error('Clan key must contain only letters, numbers, and underscores.');
        }
        const clanEnvPrefix = `CLAN_${this.clanKey}_`;
        const parseIds = value => String(value || '')
            .split(',')
            .map(id => id.trim())
            .filter(Boolean);

        return {
            guildId: process.env.COMMUNITY_GUILD_ID || process.env.COMMUNITY_SERVER_ID || process.env.OTHER_GUILD_ID || null,
            voiceChannelId: process.env[`${clanEnvPrefix}VOICE_CHANNEL_ID`] || null,
            reportChannelId: process.env[`${clanEnvPrefix}REPORT_CHANNEL_ID`]
                || process.env[`${clanEnvPrefix}PROPOSAL_CHANNEL_ID`]
                || process.env.COMMUNITY_REPORT_CHANNEL_ID
                || null,
            proposalChannelId: process.env[`${clanEnvPrefix}PROPOSAL_CHANNEL_ID`] || null,
            screenshotChannelId: process.env[`${clanEnvPrefix}SCREENSHOT_CHANNEL_ID`] || process.env.COMMUNITY_SCREENSHOT_CHANNEL_ID || null,
            roleId: process.env[`${clanEnvPrefix}ROLE_ID`] || null,
            clanId: process.env[`${clanEnvPrefix}CLAN_ID`] || this.clanKey,
            clanKey: this.clanKey,
            clanName: process.env[`${clanEnvPrefix}NAME`] || this.clanKey,
            captainBashRoleIds: parseIds(process.env[`${clanEnvPrefix}ORGANIZER_ROLE_IDS`]),
            captainBashUserIds: parseIds(process.env[`${clanEnvPrefix}ORGANIZER_USER_IDS`]),
            enabled: String(process.env.COMMUNITY_GATHERING_TRACKER_ENABLED || 'false').toLowerCase() === 'true',
        };
    }

    initialize() {
        return this.enqueue(() => this._initialize());
    }

    async _initialize() {
        if (this.initialized) return;
        this.initialized = true;
        this.config = await this.storage.getConfig(this.getFallbackConfig());
        if (!this.isEnabledForConfig()) {
            console.log(
                `✓ [Gathering:${this.clanKey}] Tracker disabled or missing config `
                + `(enabled=${Boolean(this.config?.enabled)}, guildConfigured=${Boolean(this.config?.guildId)}, voiceChannelConfigured=${Boolean(this.config?.voiceChannelId)})`
            );
            return;
        }

        console.log(
            `✓ [Gathering:${this.clanKey}] Initialized for guild=${this.config.guildId} voiceChannel=${this.config.voiceChannelId} dbAvailable=${this.storage.dbAvailable()}`
        );

        try {
            await this._restoreActiveSession();
        } catch (error) {
            console.error(`[Gathering:${this.clanKey}] Restore failed:`, error.message);
        }
    }

    isEnabledForConfig() {
        return Boolean(this.config?.enabled && this.config.guildId && this.config.voiceChannelId);
    }

    async refreshConfig() {
        this.config = await this.storage.getConfig(this.getFallbackConfig());
        return this.config;
    }

    restoreActiveSession() {
        return this.enqueue(() => this._restoreActiveSession());
    }

    async _restoreActiveSession() {
        if (this.activeSession) return this.activeSession;
        const persisted = await this.storage.getActiveSession(this.config.guildId, this.config.clanId);
        if (!persisted) {
            await this.reconcileCurrentVoiceMembers();
            return null;
        }

        const now = new Date();
        this.activeSession = {
            gatheringId: persisted.gathering_id,
            communityServerId: persisted.community_server_id,
            clanId: persisted.clan_id,
            clanName: persisted.clan_name,
            voiceChannelId: persisted.voice_channel_id,
            startTime: new Date(persisted.start_time),
            endTime: null,
            durationSeconds: secondsBetween(new Date(persisted.start_time), now),
            totalClanMembersParticipated: persisted.total_clan_members_participated || 0,
            slotBookingId: persisted.slot_booking_id || null,
            status: 'live',
            cancelledBy: persisted.cancelled_by || null,
            cancelledAt: persisted.cancelled_at ? new Date(persisted.cancelled_at) : null,
        };

        const rows = await this.storage.getAttendance(persisted.gathering_id);
        for (const row of rows) {
            this.attendance.set(row.discord_user_id, {
                gatheringId: row.gathering_id,
                discordUserId: row.discord_user_id,
                clanId: row.clan_id,
                firstJoinTime: new Date(row.first_join_time),
                lastLeaveTime: row.last_leave_time ? new Date(row.last_leave_time) : null,
                totalAttendanceSeconds: row.total_attendance_seconds || 0,
                rejoinCount: row.rejoin_count || 0,
                currentVoiceStatus: 'outside',
                attendanceStatus: 'present',
                intervals: [],
            });
        }

        const openIntervals = await this.storage.getOpenIntervals(persisted.gathering_id);
        for (const interval of openIntervals) {
            const joinedAt = new Date(interval.joined_at);
            await this.storage.closeInterval(
                persisted.gathering_id,
                interval.discord_user_id,
                joinedAt,
                joinedAt,
                interval.interval_id || null
            );
        }
        const intervals = await this.storage.getIntervals(persisted.gathering_id);
        for (const interval of intervals) {
            const attendance = this.attendance.get(interval.discord_user_id);
            if (!attendance) continue;
            attendance.intervals.push({
                joinedAt: new Date(interval.joined_at),
                leftAt: interval.left_at ? new Date(interval.left_at) : null,
            });
        }
        for (const attendance of this.attendance.values()) {
            attendance.totalAttendanceSeconds = mergeIntervals(attendance.intervals, now);
        }
        await this.reconcileCurrentVoiceMembers(true);

        // Persist reconciled 'outside' status for any previously in-channel members who left during downtime.
        for (const attendance of this.attendance.values()) {
            if (attendance.currentVoiceStatus === 'outside') {
                await this.storage.upsertAttendance(attendance);
            }
        }

        this._scheduleMaxDurationTimer();

        console.log(`✓ [Gathering:${this.clanKey}] Restored session ${this.activeSession.gatheringId} (closed ${openIntervals.length} orphaned intervals without counting downtime)`);
        return this.activeSession;
    }

    async reconcileCurrentVoiceMembers(recovering = false, joinAtOverride = null) {
        const { channel } = await this.resolveGuildAndChannel();
        if (!channel?.members) return;

        for (const member of channel.members.values()) {
            if (!member.user?.bot && await this.isRegisteredClanMember(member)) {
                await this.handleJoin(member, channel.id, { recovering, joinAtOverride });
            }
        }
    }

    async isRegisteredClanMember(memberOrId) {
        if (!this.config?.enabled) return false;
        const discordUserId = typeof memberOrId === 'object'
            ? (memberOrId?.id || memberOrId?.user?.id)
            : memberOrId;
        if (!discordUserId) return false;

        const mapped = await this.storage.getClanMemberIds(this.config.clanId, this.config.clanName);
        if (mapped.has(String(discordUserId))) return true;

        if (this.config.roleId && typeof memberOrId === 'object') {
            const cache = memberOrId?.roles?.cache;
            if (cache && typeof cache.has === 'function' && cache.has(this.config.roleId)) {
                return true;
            }
            if (Array.isArray(memberOrId?.roles) && memberOrId.roles.includes(this.config.roleId)) {
                return true;
            }
        }
        return false;
    }

    async closeOpenIntervalsForAttendance(attendance, leftAt) {
        const openIntervals = attendance.intervals.filter(item => item.leftAt === null);
        for (const interval of openIntervals) {
            interval.leftAt = leftAt;
            await this.storage.closeInterval(this.activeSession.gatheringId, attendance.discordUserId, interval.joinedAt, leftAt);
        }
    }

    async ensureSession(options = {}) {
        if (this.activeSession) return;
        const now = options.startTime ? new Date(options.startTime) : new Date();
        const candidateSession = {
            gatheringId: `gathering_${now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`,
            communityServerId: this.config.guildId,
            clanId: this.config.clanId,
            clanName: this.config.clanName,
            voiceChannelId: this.config.voiceChannelId,
            startTime: now,
            endTime: null,
            durationSeconds: 0,
            totalClanMembersParticipated: 0,
            status: 'live',
            slotBookingId: options.slotBookingId || null,
            cancelledBy: null,
            cancelledAt: null,
        };
        await this.storage.createSession(candidateSession);
        this.activeSession = candidateSession;
        this._scheduleMaxDurationTimer();
        const persistenceNote = this.storage.dbAvailable() ? 'persisted=true' : 'persisted=false (in-memory only)';
        console.log(`✓ [Gathering:${this.clanKey}] Session started: ${this.activeSession.gatheringId} (${persistenceNote})`);
    }

    formatMemberLabel(member) {
        const name = member?.displayName || member?.user?.username || member?.user?.tag;
        return name ? `${name} (${member.id})` : String(member?.id || 'unknown');
    }

    async handleJoin(member, channelId, { recovering = false, fromChannelId = null, joinAtOverride = null } = {}) {
        if (!this.isEnabledForConfig() || member.guild.id !== this.config.guildId) return;
        if (channelId !== this.config.voiceChannelId || member.user.bot) return;
        if (!await this.isRegisteredClanMember(member)) {
            if (!recovering) {
                console.log(`[Gathering:${this.clanKey}] ignored join: user=${this.formatMemberLabel(member)} channel=${channelId} (not registered in community_clan_members)`);
            }
            return;
        }

        if (!this.activeSession) {
            if (!this.autoStartOnJoin && !recovering) {
                return;
            }
            await this.ensureSession();
        }
        this._scheduleMaxDurationTimer();
        let attendance = this.attendance.get(member.id);
        if (attendance && !recovering && attendance.currentVoiceStatus === 'in-channel' && attendance.intervals.length && !attendance.intervals.at(-1).leftAt) {
            return;
        }
        const joinTimestamp = joinAtOverride ? new Date(joinAtOverride) : new Date();
        const isReconnect = Boolean(attendance && !recovering && attendance.currentVoiceStatus !== 'in-channel');
        if (!attendance) {
            attendance = {
                gatheringId: this.activeSession.gatheringId,
                discordUserId: member.id,
                clanId: this.config.clanId,
                firstJoinTime: joinTimestamp,
                lastLeaveTime: null,
                totalAttendanceSeconds: 0,
                rejoinCount: 0,
                currentVoiceStatus: 'in-channel',
                attendanceStatus: 'present',
                intervals: [],
            };
            this.attendance.set(member.id, attendance);
        } else {
            if (isReconnect) attendance.rejoinCount++;
            attendance.lastLeaveTime = null;
            attendance.currentVoiceStatus = 'in-channel';
            attendance.attendanceStatus = 'present';
        }

        if (!attendance.intervals.length || attendance.intervals.at(-1).leftAt) {
            attendance.intervals.push({ joinedAt: joinTimestamp, leftAt: null });
            await this.storage.openInterval(this.activeSession.gatheringId, member.id, joinTimestamp);
        }

        this.activeSession.totalClanMembersParticipated = this.attendance.size;
        await this.storage.upsertAttendance(attendance);
        await this.storage.updateSession(this.activeSession);
        const eventType = recovering ? 'recover' : (isReconnect ? 'reconnect' : 'join');
        const switchInfo = fromChannelId && fromChannelId !== channelId ? ` fromChannel=${fromChannelId}` : '';
        console.log(`✓ [Gathering:${this.clanKey}] ${eventType}: user=${this.formatMemberLabel(member)} channel=${channelId}${switchInfo} session=${this.activeSession.gatheringId}`);
    }

    async handleLeave(member, oldChannelId, { toChannelId = null } = {}) {
        if (!this.isEnabledForConfig() || member.guild.id !== this.config.guildId) return;
        if (oldChannelId !== this.config.voiceChannelId || member.user.bot) return;
        if (!this.activeSession) return;

        const attendance = this.attendance.get(member.id);
        if (!attendance) return;
        const leftAt = new Date();
        await this.closeOpenIntervalsForAttendance(attendance, leftAt);
        attendance.lastLeaveTime = leftAt;
        attendance.currentVoiceStatus = 'outside';
        attendance.attendanceStatus = 'absent';
        attendance.totalAttendanceSeconds = mergeIntervals(attendance.intervals);
        await this.storage.upsertAttendance(attendance);
        const switchInfo = toChannelId && toChannelId !== oldChannelId ? ` toChannel=${toChannelId}` : '';
        console.log(`✓ [Gathering:${this.clanKey}] leave: user=${this.formatMemberLabel(member)} channel=${oldChannelId}${switchInfo} totalSeconds=${attendance.totalAttendanceSeconds}`);

        if (this.hasMinDurationElapsed(leftAt) && this.getActiveInChannelCount() === 0) {
            console.log(`✓ [Gathering:${this.clanKey}] All members left after 1-hour minimum; auto-ending meeting & sending report.`);
            await this._stop('completed');
        }
    }

    handleVoiceStateUpdate(oldState, newState) {
        return this.enqueue(() => this._handleVoiceStateUpdate(oldState, newState));
    }

    async _handleVoiceStateUpdate(oldState, newState) {
        if (!this.isEnabledForConfig()) return;
        const guildId = newState.guild?.id || oldState.guild?.id;
        if (guildId !== this.config.guildId) return;
        const member = newState.member || oldState.member;
        if (!member || member.user?.bot) return;

        const oldChannelId = oldState.channelId;
        const newChannelId = newState.channelId;
        if (oldChannelId === newChannelId) return;

        try {
            if (newChannelId === this.config.voiceChannelId) {
                await this.handleJoin(member, newChannelId, { fromChannelId: oldChannelId });
            } else if (oldChannelId === this.config.voiceChannelId) {
                await this.handleLeave(member, oldChannelId, { toChannelId: newChannelId });
            }
        } catch (error) {
            console.error(`[Gathering:${this.clanKey}] Voice event failed for ${member.id}:`, error.message);
        }
    }

    startManual() {
        return this.enqueue(() => this._startSession({}));
    }

    startScheduledSession(startTime = new Date(), slotBookingId = null) {
        return this.enqueue(() => this._startSession({ startTime, slotBookingId }));
    }

    async _startSession({ startTime = null, slotBookingId = null } = {}) {
        await this.refreshConfig();
        if (!this.isEnabledForConfig()) throw new Error('Gathering tracker is disabled or missing guild/channel configuration.');
        if (!this.activeSession) {
            await this._restoreActiveSession();
        }
        if (this.activeSession) return this.activeSession;

        const { channel } = await this.resolveGuildAndChannel();
        if (!channel) throw new Error('Configured gathering voice channel was not found.');

        const sessionStart = startTime ? new Date(startTime) : new Date();
        await this.ensureSession({ startTime: sessionStart, slotBookingId });
        await this.reconcileCurrentVoiceMembers(false, sessionStart);
        return this.activeSession;
    }

    stop(status = 'completed', cancellation = {}) {
        return this.enqueue(() => this._stop(status, cancellation));
    }

    async _stop(status = 'completed', cancellation = {}) {
        if (!this.activeSession) return null;
        this._clearSessionTimers();
        const now = new Date();
        if (status !== 'cancelled') {
            for (const attendance of this.attendance.values()) {
                if (attendance.currentVoiceStatus === 'in-channel') {
                    await this.closeOpenIntervalsForAttendance(attendance, now);
                    attendance.lastLeaveTime = now;
                    attendance.currentVoiceStatus = 'outside';
                    attendance.attendanceStatus = 'present';
                    attendance.totalAttendanceSeconds = mergeIntervals(attendance.intervals, now);
                    await this.storage.upsertAttendance(attendance);
                }
            }
        }
        this.activeSession.endTime = status === 'cancelled' ? null : now;
        this.activeSession.durationSeconds = status === 'cancelled'
            ? 0
            : secondsBetween(this.activeSession.startTime, now);
        this.activeSession.status = status;
        if (status === 'cancelled') {
            this.activeSession.cancelledBy = cancellation.cancelledBy || null;
            this.activeSession.cancelledAt = now;
            this.lastCompletedSession = null;
        }
        const finalAttendance = status === 'cancelled' ? [] : this.getLiveAttendance(now);
        await this.storage.updateSession(this.activeSession);
        const completed = this.activeSession;
        if (status === 'completed' && completed.slotBookingId && this.storage.completeSlotBooking) {
            await this.storage.completeSlotBooking(completed.slotBookingId, completed.gatheringId);
        }
        const persistenceNote = this.storage.dbAvailable() ? 'persisted=true' : 'persisted=false';
        console.log(`✓ [Gathering:${this.clanKey}] Session ${status}: ${completed.gatheringId} duration=${completed.durationSeconds}s (${persistenceNote})`);

        let reportResult = { posted: false, channelId: this.config?.reportChannelId || null };
        if (status === 'completed') {
            this.lastCompletedSession = { session: completed, attendance: finalAttendance };
            reportResult = await this.publishReport(completed, finalAttendance);
        }

        this.activeSession = null;
        this.attendance.clear();
        return { ...completed, reportResult };
    }

    async publishReport(session, attendance = []) {
        const reportChannelId = this.config?.reportChannelId;
        if (!reportChannelId || !this.client) {
            return { posted: false, channelId: reportChannelId || null, reason: 'No report channel configured' };
        }
        try {
            const { guild, channel: voiceChannel } = await this.resolveGuildAndChannel();
            const targetGuild = guild || (
                this.config?.guildId
                    ? (this.client.guilds?.cache?.get(this.config.guildId)
                        || (typeof this.client.guilds?.fetch === 'function'
                            ? await this.client.guilds.fetch(this.config.guildId).catch(() => null)
                            : null))
                    : null
            );
            const reportChannel = await this.resolveChannelInGuild(targetGuild, reportChannelId);
            if (!reportChannel || typeof reportChannel.send !== 'function' || (reportChannel.isTextBased && !reportChannel.isTextBased())) {
                console.warn(`⚠ [Gathering:${this.clanKey}] Report channel unavailable (${reportChannelId})`);
                return { posted: false, channelId: reportChannelId, reason: 'Report channel unavailable' };
            }

            const embed = await buildGatheringReportEmbed({
                session,
                attendance,
                guild: targetGuild,
                voiceChannel,
            });
            const msg = await reportChannel.send({ embeds: [embed] });
            console.log(`✓ [Gathering:${this.clanKey}] Meeting report sent to server ${this.config.guildId} channel ${reportChannelId}`);
            return { posted: true, channelId: reportChannelId, messageId: msg?.id || null };
        } catch (error) {
            console.warn(`⚠ [Gathering:${this.clanKey}] Failed to publish meeting report to ${reportChannelId}:`, error.message);
            return { posted: false, channelId: reportChannelId, error: error.message };
        }
    }

    getStatus() {
        const now = new Date();
        if (!this.activeSession) return { active: false, config: this.config };
        const attendance = this.getLiveAttendance(now);
        return {
            active: true,
            config: this.config,
            session: this.activeSession,
            membersPresent: attendance.filter(row => row.currentVoiceStatus === 'in-channel').length,
            attendance,
        };
    }

    getLiveAttendance(now = new Date()) {
        return Array.from(this.attendance.values()).map(attendance => ({
            discordUserId: attendance.discordUserId,
            clanId: attendance.clanId,
            firstJoinTime: attendance.firstJoinTime,
            lastLeaveTime: attendance.lastLeaveTime,
            totalAttendanceSeconds: mergeIntervals(attendance.intervals, now),
            rejoinCount: attendance.rejoinCount,
            currentVoiceStatus: attendance.currentVoiceStatus,
            attendanceStatus: attendance.attendanceStatus,
            intervals: (attendance.intervals || []).map(iv => ({
                joinedAt: iv.joinedAt,
                leftAt: iv.leftAt,
            })),
        })).sort((a, b) => b.totalAttendanceSeconds - a.totalAttendanceSeconds);
    }
}

module.exports = { GatheringTracker, mergeIntervals, secondsBetween };
