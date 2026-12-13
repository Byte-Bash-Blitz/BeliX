const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { formatClanDisplayName, formatDuration, resolveMemberDisplayName } = require('./gatheringReport');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

function getMinMembersRequired(options = {}) {
    const raw = options.minMembers ?? process.env.GATHERING_MIN_MEMBERS ?? 5;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 5;
}

function getMinMemberSecondsRequired(options = {}) {
    const rawMinutes = options.minMemberMinutes ?? process.env.GATHERING_MIN_MEMBER_MINUTES ?? 60;
    const parsed = Number(rawMinutes);
    const minutes = Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
    return Math.max(3600, Math.floor(minutes * 60));
}

function getISTDayStart(now = new Date()) {
    const shifted = new Date(now.getTime() + IST_OFFSET_MS);
    const utcMs = Date.UTC(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth(),
        shifted.getUTCDate(),
        0, 0, 0, 0
    ) - IST_OFFSET_MS;
    return new Date(utcMs);
}

function findScreenshotAttachment(message) {
    const attachments = message?.attachments;
    if (!attachments) return null;
    const values = typeof attachments.values === 'function'
        ? Array.from(attachments.values())
        : (Array.isArray(attachments) ? attachments : []);

    return values.find(att => {
        const contentType = String(att?.contentType || '').toLowerCase();
        const name = String(att?.name || att?.url || '');
        return contentType.startsWith('image/') || IMAGE_EXTENSIONS.test(name);
    }) || null;
}

function isUserOrganizerForConfig(message, config) {
    const userId = message?.author?.id;
    if (!userId || !config) return false;
    if (config.captainBashUserIds?.includes(userId)) return true;

    const roleCache = message.member?.roles?.cache;
    const memberRoleIds = roleCache
        ? (typeof roleCache.map === 'function' ? roleCache.map(role => role.id) : Array.from(roleCache.keys()))
        : (Array.isArray(message.member?.roles) ? message.member.roles : []);
    if (memberRoleIds.some(roleId => config.captainBashRoleIds?.includes(roleId))) {
        return true;
    }

    return Boolean(message.member?.permissions?.has?.(PermissionFlagsBits.Administrator));
}

function getTrackerChannelMatch(config, channelId, globalPbcsChannelId) {
    if (!config?.enabled || !channelId) return false;
    if (config.screenshotChannelId && config.screenshotChannelId === channelId) return true;
    return Boolean(globalPbcsChannelId && globalPbcsChannelId === channelId);
}

function matchClanInText(text, trackers) {
    const normalized = String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!normalized) return null;
    for (const tracker of trackers) {
        const config = tracker.config || tracker.getFallbackConfig();
        const keyNorm = String(config.clanKey || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const nameNorm = String(config.clanName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const displayNorm = formatClanDisplayName(config.clanName, config.clanId).toLowerCase().replace(/[^a-z0-9]/g, '');
        if ((keyNorm && normalized.includes(keyNorm))
            || (nameNorm && normalized.includes(nameNorm))
            || (displayNorm && normalized.includes(displayNorm))) {
            return tracker;
        }
    }
    return null;
}

async function loadLatestSessionForTracker(tracker, dayStart) {
    const config = tracker.config || tracker.getFallbackConfig();
    if (tracker.storage?.dbAvailable?.()) {
        const session = await tracker.storage.getLatestCompletedSession(
            config.guildId,
            config.clanId,
            dayStart.toISOString()
        );
        if (session) {
            const attendance = await tracker.storage.getAttendance(session.gathering_id);
            return {
                gatheringId: session.gathering_id,
                startTime: new Date(session.start_time),
                endTime: session.end_time ? new Date(session.end_time) : null,
                durationSeconds: session.duration_seconds || 0,
                status: session.status,
                attendance: attendance.map(row => ({
                    discordUserId: row.discord_user_id,
                    totalAttendanceSeconds: row.total_attendance_seconds || 0,
                })),
            };
        }
    }

    const mem = tracker.lastCompletedSession;
    if (mem?.session
        && (!mem.session.status || mem.session.status === 'completed')
        && new Date(mem.session.startTime) >= dayStart) {
        return {
            gatheringId: mem.session.gatheringId,
            startTime: new Date(mem.session.startTime),
            endTime: mem.session.endTime ? new Date(mem.session.endTime) : null,
            durationSeconds: mem.session.durationSeconds || 0,
            status: mem.session.status || 'completed',
            attendance: mem.attendance || [],
        };
    }

    return null;
}

async function resolveTrackerForSubmission(message, gatheringManager, dayStart, globalPbcsChannelId) {
    const candidates = [];
    for (const tracker of gatheringManager.trackers.values()) {
        if (!tracker.initialized) await tracker.initialize();
        const config = tracker.config || tracker.getFallbackConfig();
        if (!config.guildId || message.guildId !== config.guildId) continue;
        if (!getTrackerChannelMatch(config, message.channelId, globalPbcsChannelId)) continue;
        if (isUserOrganizerForConfig(message, config)) {
            candidates.push(tracker);
        }
    }

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    const byUserId = candidates.filter(t => (t.config || t.getFallbackConfig()).captainBashUserIds?.includes(message.author.id));
    if (byUserId.length === 1) return byUserId[0];

    const pool = byUserId.length > 0 ? byUserId : candidates;
    const byText = matchClanInText(message.content, pool);
    if (byText) return byText;

    for (const tracker of pool) {
        const session = await loadLatestSessionForTracker(tracker, dayStart);
        if (session) return tracker;
    }

    return pool[0];
}

async function verifyPBCSGatheringSubmission(message, gatheringManager, options = {}) {
    if (!message || message.author?.bot || !message.guildId) return null;

    const screenshot = findScreenshotAttachment(message);
    if (!screenshot) return null;

    const globalPbcsChannelId = options.pbcsChannelId
        || process.env.PBCS_CHANNEL_ID
        || process.env.COMMUNITY_SCREENSHOT_CHANNEL_ID
        || null;

    const dayStart = getISTDayStart(options.now || new Date());
    const tracker = await resolveTrackerForSubmission(message, gatheringManager, dayStart, globalPbcsChannelId);
    if (!tracker) return null;

    const description = String(message.content || '').trim();
    if (!description) {
        await message.reply({
            content: '⚠️ Please include a short **meeting discussion description** along with your screenshot so BeliX can verify this gathering.',
        }).catch(() => {});
        return { verified: false, reason: 'missing_description' };
    }

    const config = tracker.config || tracker.getFallbackConfig();
    const minMembers = getMinMembersRequired(options);
    const minMemberSeconds = getMinMemberSecondsRequired(options);
    const minMinutesLabel = Math.round(minMemberSeconds / 60);
    const clanDisplay = formatClanDisplayName(config.clanName, config.clanId);

    const sessionData = await loadLatestSessionForTracker(tracker, dayStart);
    const attendance = sessionData?.attendance || [];
    const qualified = attendance.filter(row => (row.totalAttendanceSeconds || 0) >= minMemberSeconds);

    let verificationStatus = 'rejected_no_session';
    let eligible = false;
    if (sessionData) {
        eligible = sessionData.status !== 'cancelled'
            && sessionData.durationSeconds >= minMemberSeconds
            && qualified.length >= minMembers;
        verificationStatus = eligible ? 'verified' : 'rejected_low_attendance';
    }

    const submissionRecord = {
        submissionId: message.id,
        gatheringId: sessionData?.gatheringId || null,
        communityServerId: config.guildId,
        clanId: config.clanId,
        channelId: message.channelId,
        messageId: message.id,
        submittedBy: message.author.id,
        screenshotUrl: screenshot.url,
        description: description.slice(0, 2000),
        qualifiedMemberCount: qualified.length,
        totalParticipantCount: attendance.length,
        minMembersRequired: minMembers,
        minMemberSecondsRequired: minMemberSeconds,
        eligible,
        verificationStatus,
    };

    if (tracker.storage?.saveSubmission) {
        await tracker.storage.saveSubmission(submissionRecord);
    }

    const guild = message.guild || tracker.client?.guilds?.cache?.get(config.guildId) || null;
    const memberLines = await Promise.all(
        attendance
            .slice()
            .sort((a, b) => (b.totalAttendanceSeconds || 0) - (a.totalAttendanceSeconds || 0))
            .slice(0, 15)
            .map(async (row, idx) => {
                const name = await resolveMemberDisplayName(guild, row.discordUserId);
                const passed = (row.totalAttendanceSeconds || 0) >= minMemberSeconds;
                return `${idx + 1}. ${name} — ${formatDuration(row.totalAttendanceSeconds)} ${passed ? '✅' : '❌'}`;
            })
    );

    const embed = new EmbedBuilder()
        .setColor(eligible ? '#27ae60' : '#e74c3c')
        .setTitle(eligible
            ? `✅ ${clanDisplay} — Gathering Verified (Eligible for Points)`
            : `❌ ${clanDisplay} — Gathering Not Eligible`)
        .setDescription(
            eligible
                ? `Screenshot, discussion summary, and **${qualified.length}/${minMembers}** members meeting the **${minMinutesLabel}-minute** attendance requirement are verified.`
                : (sessionData
                    ? `Only **${qualified.length}/${minMembers}** registered clan members met the **${minMinutesLabel}-minute** attendance requirement.`
                    : `No completed BeliX gathering session was found for **${clanDisplay}** today.`)
        )
        .addFields(
            { name: 'Clan', value: clanDisplay, inline: true },
            { name: `Qualified (${minMinutesLabel}m+)`, value: `${qualified.length} / ${minMembers}`, inline: true },
            { name: 'Total Participants', value: String(attendance.length), inline: true },
            { name: 'Gathering ID', value: sessionData?.gatheringId || 'None found today', inline: false },
            { name: 'Attendance Breakdown', value: memberLines.length ? memberLines.join('\n').slice(0, 1024) : 'No attendance recorded.', inline: false }
        )
        .setThumbnail(screenshot.url)
        .setTimestamp();

    await message.reply({ embeds: [embed] }).catch(err => {
        console.warn(`[Gathering:${config.clanKey}] PBCS verification reply failed:`, err.message);
    });

    console.log(
        `✓ [Gathering:${config.clanKey}] PBCS submission ${verificationStatus}: `
        + `qualified=${qualified.length}/${minMembers} (min=${minMinutesLabel}m) msg=${message.id}`
    );

    return { ...submissionRecord, embed };
}

module.exports = {
    verifyPBCSGatheringSubmission,
    findScreenshotAttachment,
    getMinMembersRequired,
    getMinMemberSecondsRequired,
    getISTDayStart,
};
