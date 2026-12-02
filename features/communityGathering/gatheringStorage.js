class GatheringStorage {
    constructor(supabase, dbAvailable) {
        this.supabase = supabase;
        this.dbAvailable = () => Boolean(dbAvailable());
    }

    async getConfig(fallback) {
        if (!this.dbAvailable() || !fallback?.guildId) return fallback;
        try {
            const { data, error } = await this.supabase
                .from('community_gathering_config')
                .select('*')
                .eq('guild_id', fallback.guildId)
                .eq('clan_id', fallback.clanId)
                .maybeSingle();
            if (error) throw error;
            if (!data) return fallback;
            return {
                ...fallback,
                guildId: data.guild_id,
                voiceChannelId: data.gathering_voice_channel_id,
                reportChannelId: data.report_channel_id || fallback.reportChannelId,
                screenshotChannelId: data.screenshot_channel_id || fallback.screenshotChannelId,
                clanId: data.clan_id || fallback.clanId,
                clanName: data.clan_name || fallback.clanName,
                enabled: typeof data.enabled === 'boolean' ? data.enabled : fallback.enabled,
            };
        } catch (error) {
            console.warn('Gathering config database lookup failed; using environment config:', error.message);
            return fallback;
        }
    }

    async getClanMemberIds(clanId, clanName) {
        const ids = new Set();
        if (this.dbAvailable()) {
            try {
                let query = this.supabase
                    .from('community_clan_members')
                    .select('discord_user_id')
                    .eq('active', true);
                query = clanId ? query.eq('clan_id', clanId) : query.eq('clan_name', clanName);
                const { data, error } = await query;
                if (!error) {
                    (data || []).forEach(row => ids.add(String(row.discord_user_id)));
                } else {
                    throw error;
                }
            } catch (error) {
                console.warn('Community clan mapping lookup failed:', error.message);
            }
        }
        return ids;
    }

    async getActiveSession(guildId, clanId) {
        if (!this.dbAvailable()) return null;
        const { data, error } = await this.supabase
            .from('community_gathering_sessions')
            .select('*')
            .eq('community_server_id', guildId)
            .eq('clan_id', clanId)
            .eq('status', 'live')
            .order('start_time', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async createSession(session) {
        if (!this.dbAvailable()) return;
        const row = this.sessionRow(session);
        const { error } = await this.supabase
            .from('community_gathering_sessions')
            .upsert(row, { onConflict: 'gathering_id' });
        if (error) throw error;
    }

    async updateSession(session) {
        if (!this.dbAvailable()) return;
        const { error } = await this.supabase
            .from('community_gathering_sessions')
            .update(this.sessionRow(session))
            .eq('gathering_id', session.gatheringId);
        if (error) throw error;
    }

    sessionRow(session) {
        return {
            gathering_id: session.gatheringId,
            community_server_id: session.communityServerId,
            clan_id: session.clanId,
            clan_name: session.clanName,
            voice_channel_id: session.voiceChannelId,
            start_time: session.startTime.toISOString(),
            end_time: session.endTime ? session.endTime.toISOString() : null,
            duration_seconds: session.durationSeconds || 0,
            total_clan_members_participated: session.totalClanMembersParticipated || 0,
            status: session.status,
            updated_at: new Date().toISOString(),
        };
    }

    async upsertAttendance(attendance) {
        if (!this.dbAvailable()) return;
        const row = {
            attendance_id: `${attendance.gatheringId}:${attendance.discordUserId}`,
            gathering_id: attendance.gatheringId,
            discord_user_id: attendance.discordUserId,
            clan_id: attendance.clanId,
            first_join_time: attendance.firstJoinTime.toISOString(),
            last_leave_time: attendance.lastLeaveTime ? attendance.lastLeaveTime.toISOString() : null,
            total_attendance_seconds: attendance.totalAttendanceSeconds || 0,
            rejoin_count: attendance.rejoinCount || 0,
            current_voice_status: attendance.currentVoiceStatus,
            attendance_status: attendance.attendanceStatus,
            updated_at: new Date().toISOString(),
        };
        const { error } = await this.supabase
            .from('community_gathering_attendance')
            .upsert(row, { onConflict: 'gathering_id,discord_user_id' });
        if (error) throw error;
    }

    async openInterval(gatheringId, discordUserId, joinedAt) {
        if (!this.dbAvailable()) return;
        const intervalId = `${gatheringId}:${discordUserId}:${joinedAt.toISOString()}`;
        const { error } = await this.supabase
            .from('community_gathering_intervals')
            .upsert({
                interval_id: intervalId,
                gathering_id: gatheringId,
                discord_user_id: discordUserId,
                joined_at: joinedAt.toISOString(),
                left_at: null,
                duration_seconds: 0,
            }, { onConflict: 'gathering_id,discord_user_id,joined_at' });
        if (error) throw error;
    }

    async closeInterval(gatheringId, discordUserId, joinedAt, leftAt, intervalIdOverride = null) {
        if (!this.dbAvailable()) return;
        const intervalId = intervalIdOverride || `${gatheringId}:${discordUserId}:${joinedAt.toISOString()}`;
        const duration = Math.max(0, Math.floor((leftAt - joinedAt) / 1000));
        const { error } = await this.supabase
            .from('community_gathering_intervals')
            .update({ left_at: leftAt.toISOString(), duration_seconds: duration })
            .eq('interval_id', intervalId);
        if (error) throw error;
    }

    async getOpenIntervals(gatheringId) {
        if (!this.dbAvailable()) return [];
        const { data, error } = await this.supabase
            .from('community_gathering_intervals')
            .select('*')
            .eq('gathering_id', gatheringId)
            .is('left_at', null);
        if (error) throw error;
        return data || [];
    }

    async getIntervals(gatheringId) {
        if (!this.dbAvailable()) return [];
        const { data, error } = await this.supabase
            .from('community_gathering_intervals')
            .select('*')
            .eq('gathering_id', gatheringId);
        if (error) throw error;
        return data || [];
    }

    async getAttendance(gatheringId) {
        if (!this.dbAvailable()) return [];
        const { data, error } = await this.supabase
            .from('community_gathering_attendance')
            .select('*')
            .eq('gathering_id', gatheringId);
        if (error) throw error;
        return data || [];
    }
}

module.exports = { GatheringStorage };
