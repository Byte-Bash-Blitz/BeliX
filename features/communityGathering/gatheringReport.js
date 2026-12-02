const { EmbedBuilder } = require('discord.js');

const IST_TIMEZONE = 'Asia/Kolkata';

const CLAN_DISPLAY_NAMES = {
    AURA7F: 'Aura 7F',
    BELMONTS: 'Belmonts',
    LUMINA: 'Lumina',
    SHADASTERIAADEPTI: 'Shadastria Adepti',
};

/**
 * Formats a clan key or name into a clean display label.
 */
function formatClanDisplayName(clanName, clanId = null) {
    const key = String(clanName || clanId || '').trim().toUpperCase();
    if (CLAN_DISPLAY_NAMES[key]) return CLAN_DISPLAY_NAMES[key];
    return clanName || clanId || 'Community Clan';
}

/**
 * Formats a duration in seconds into a readable string (e.g. "45 min" or "1h 12m").
 */
function formatDuration(totalSeconds) {
    const seconds = Math.max(0, Math.floor(totalSeconds || 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes} min`;
}

/**
 * Formats a compact duration label for individual voice intervals (e.g. "12m" or "45s").
 */
function formatCompactDuration(seconds) {
    const sec = Math.max(0, Math.round(seconds || 0));
    if (sec < 60) return `${sec}s`;
    const mins = Math.round(sec / 60);
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const rem = mins % 60;
        return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
    }
    return `${mins}m`;
}

/**
 * Formats a Date into IST 12-hour clock time (e.g. "8:30 PM").
 */
function formatISTTime(date) {
    if (!date) return '—';
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('en-US', {
        timeZone: IST_TIMEZONE,
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
    }).format(d);
}

/**
 * Formats a Date into a concise IST date label (e.g. "02 Dec 2026").
 */
function formatISTDate(date) {
    if (!date) return '—';
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: IST_TIMEZONE,
        day: '2-digit',
        month: 'short',
        year: 'numeric',
    }).format(d);
}

/**
 * Normalizes and sorts intervals chronologically, merging only overlapping intervals.
 */
function normalizeIntervals(intervals, fallbackEnd = new Date()) {
    const valid = (intervals || [])
        .map(iv => ({
            start: new Date(iv.joinedAt || iv.joined_at),
            end: new Date(iv.leftAt || iv.left_at || fallbackEnd),
        }))
        .filter(iv => !Number.isNaN(iv.start.getTime()) && !Number.isNaN(iv.end.getTime()) && iv.end >= iv.start)
        .sort((a, b) => a.start - b.start);

    const merged = [];
    for (const iv of valid) {
        const prev = merged[merged.length - 1];
        if (prev && iv.start <= prev.end) {
            if (iv.end > prev.end) prev.end = iv.end;
        } else {
            merged.push({ start: iv.start, end: iv.end });
        }
    }
    return merged;
}

/**
 * Resolves a Discord member's display name from guild cache or API, falling back to their user ID.
 */
async function resolveMemberDisplayName(guild, discordUserId) {
    if (!guild) return discordUserId;
    try {
        const cached = guild.members?.cache?.get(discordUserId);
        if (cached) return cached.displayName || cached.user?.username || discordUserId;
        if (typeof guild.members?.fetch === 'function') {
            const member = await guild.members.fetch(discordUserId);
            return member?.displayName || member?.user?.username || discordUserId;
        }
    } catch (error) {
        // Discord IDs remain usable if a member can no longer be fetched.
    }
    return discordUserId;
}

/**
 * Formats one attendee's summary block including rejoin count and exact join/leave timestamps.
 */
function formatMemberReportBlock(index, name, row, sessionStart, sessionEnd, totalSessionSeconds) {
    const rawIntervals = normalizeIntervals(row.intervals, sessionEnd);
    const intervals = rawIntervals.length > 0
        ? rawIntervals
        : (row.firstJoinTime
            ? [{ start: new Date(row.firstJoinTime), end: new Date(row.lastLeaveTime || sessionEnd) }]
            : []);

    const attendedSec = Number(row.totalAttendanceSeconds || 0);
    const durationText = formatDuration(attendedSec);
    const rejoinCount = Math.max(Number(row.rejoinCount || 0), Math.max(0, intervals.length - 1));
    const qualified = attendedSec >= 45 * 60 || (totalSessionSeconds > 0 && attendedSec >= totalSessionSeconds * 0.75);
    const badge = qualified ? '✅' : '🟡';

    let statusTag = 'Continuous';
    if (rejoinCount > 0) {
        statusTag = `🔁 **${rejoinCount} ${rejoinCount === 1 ? 'rejoin' : 'rejoins'}**`;
    } else if (intervals.length > 0 && (sessionEnd.getTime() - intervals[0].end.getTime()) > 15000) {
        statusTag = 'Left early';
    }

    const lines = [`${index + 1}. ${badge} **${name}** — **${durationText}** • ${statusTag}`];

    if (intervals.length > 0) {
        const sessionParts = intervals.map(iv => {
            const sec = Math.max(0, Math.round((iv.end.getTime() - iv.start.getTime()) / 1000));
            return `${formatISTTime(iv.start)} → ${formatISTTime(iv.end)} (${formatCompactDuration(sec)})`;
        });
        lines.push(`   └ 🕒 ${sessionParts.join(' • ')}`);

        if (intervals.length > 1) {
            const leaveRejoinParts = [];
            for (let i = 1; i < intervals.length; i++) {
                const prevEnd = intervals[i - 1].end;
                const nextStart = intervals[i].start;
                const gapSec = Math.max(0, Math.round((nextStart.getTime() - prevEnd.getTime()) / 1000));
                leaveRejoinParts.push(
                    `Left ${formatISTTime(prevEnd)} → Rejoined ${formatISTTime(nextStart)} (${formatCompactDuration(gapSec)} out)`
                );
            }
            lines.push(`   └ 🚪 ${leaveRejoinParts.join(' • ')}`);
        }
    }

    return {
        text: lines.join('\n'),
        rejoinCount,
    };
}

/**
 * Builds the Discord embed posted to the clan's configured report channel when a gathering completes.
 */
async function buildGatheringReportEmbed({ session, attendance = [], guild = null, voiceChannel = null }) {
    const startTime = new Date(session.startTime);
    const endTime = new Date(session.endTime || new Date());
    const durationSeconds = session.durationSeconds || Math.max(0, Math.floor((endTime - startTime) / 1000));
    const clanDisplay = formatClanDisplayName(session.clanName, session.clanId);
    const voiceLabel = session.voiceChannelId
        ? (voiceChannel?.name ? `${voiceChannel.name} (<#${session.voiceChannelId}>)` : `<#${session.voiceChannelId}>`)
        : 'Voice Channel';

    let totalRejoins = 0;
    const memberBlocks = await Promise.all(
        attendance.map(async (row, index) => {
            const name = await resolveMemberDisplayName(guild, row.discordUserId);
            const block = formatMemberReportBlock(index, name, row, startTime, endTime, durationSeconds);
            totalRejoins += block.rejoinCount;
            return block.text;
        })
    );

    const embed = new EmbedBuilder()
        .setColor('#10B981')
        .setTitle(`📊 ${clanDisplay} — Meeting Report`)
        .addFields(
            { name: '📅 Date', value: formatISTDate(startTime), inline: true },
            { name: '⏰ Meeting Window', value: `${formatISTTime(startTime)} – ${formatISTTime(endTime)} IST`, inline: true },
            { name: '🔊 Voice Room', value: voiceLabel, inline: true },
            { name: '👥 Participants', value: `${attendance.length} member${attendance.length === 1 ? '' : 's'}`, inline: true },
            { name: '🔁 Total Rejoins', value: String(totalRejoins), inline: true },
            { name: '⏱️ Duration', value: formatDuration(durationSeconds), inline: true }
        );

    if (memberBlocks.length === 0) {
        embed.addFields({
            name: '📋 Attendance & Rejoin Log',
            value: 'No registered clan members joined during this meeting window.',
            inline: false,
        });
    } else {
        // Group attendee blocks cleanly into <=1000-char fields without splitting any single member's block.
        const chunks = [];
        let current = '';
        for (const block of memberBlocks) {
            const safeBlock = block.length > 1000 ? `${block.slice(0, 997)}...` : block;
            const candidate = current ? `${current}\n\n${safeBlock}` : safeBlock;
            if (candidate.length > 1000 && current) {
                chunks.push(current);
                current = safeBlock;
            } else {
                current = candidate;
            }
        }
        if (current) chunks.push(current);

        chunks.forEach((value, idx) => {
            embed.addFields({
                name: idx === 0 ? '📋 Attendance & Rejoin Log' : '📋 Attendance & Rejoin Log (cont\'d)',
                value,
                inline: false,
            });
        });
    }

    embed.setFooter({ text: `${clanDisplay} • Session ID: ${session.gatheringId}` }).setTimestamp();
    return embed;
}

module.exports = {
    CLAN_DISPLAY_NAMES,
    formatClanDisplayName,
    formatDuration,
    formatCompactDuration,
    formatISTTime,
    formatISTDate,
    normalizeIntervals,
    resolveMemberDisplayName,
    buildGatheringReportEmbed,
};
