const nodeAssert = require('assert');
let assertionCount = 0;
const assert = (...args) => {
    assertionCount++;
    return nodeAssert(...args);
};
assert.strictEqual = (...args) => {
    assertionCount++;
    return nodeAssert.strictEqual(...args);
};
assert.deepStrictEqual = (...args) => {
    assertionCount++;
    return nodeAssert.deepStrictEqual(...args);
};
const {
    CommunityGatheringScheduler,
    DEFAULT_SLOTS,
    buildSlotPromptPayload,
    getISTDateKey,
    getSlotStartTime,
    isValidISTDateKey,
} = require('../features/communityGathering/gatheringScheduler');
const { GatheringTracker } = require('../features/communityGathering/gatheringTracker');
const { GatheringStorage } = require('../features/communityGathering/gatheringStorage');
const { COMMUNITY_CLAN_KEYS } = require('../features/communityGathering/communityGatheringManager');

function nextISTDate() {
    const [year, month, day] = getISTDateKey(new Date()).split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function addISTDays(dateKey, days) {
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function createTracker(clanKey) {
    const bookings = [];
    const config = {
        enabled: true,
        guildId: 'guild-1',
        clanId: clanKey,
        clanKey,
        clanName: clanKey,
        voiceChannelId: `voice-${clanKey}`,
        reportChannelId: `report-${clanKey}`,
        proposalChannelId: `proposal-${clanKey}`,
        captainBashUserIds: [`organizer-${clanKey}`],
        captainBashRoleIds: [],
    };
    const tracker = {
        clanKey,
        initialized: true,
        config,
        options: {},
        activeSession: null,
        bookings,
        getFallbackConfig: () => config,
        async initialize() {},
        async refreshConfig() {},
        async startScheduledSession() {},
        storage: {
            async getSlotBookings(guildId, clanId, meetingDate) {
                return bookings.filter(row => row.community_server_id === guildId
                    && row.clan_id === clanId
                    && row.meeting_date === meetingDate);
            },
            async getUpcomingSlotBookings(guildId, clanId, fromDate) {
                return bookings.filter(row => row.community_server_id === guildId
                    && row.clan_id === clanId
                    && row.meeting_date >= fromDate
                    && ['booked', 'confirmed'].includes(row.status));
            },
            async createSlotBooking(booking) {
                const duplicate = bookings.some(row => row.community_server_id === booking.communityServerId
                    && row.clan_id === booking.clanId
                    && row.meeting_date === booking.meetingDate
                    && row.start_time === booking.start_time
                    && ['booked', 'confirmed'].includes(row.status));
                if (duplicate) {
                    const error = new Error('duplicate booking');
                    error.code = '23505';
                    throw error;
                }
                const row = {
                    booking_id: booking.bookingId,
                    community_server_id: booking.communityServerId,
                    clan_id: booking.clanId,
                    clan_name: booking.clanName,
                    meeting_date: booking.meetingDate,
                    start_time: booking.start_time,
                    status: 'confirmed',
                    confirmed_by: booking.confirmedBy,
                    created_at: new Date().toISOString(),
                };
                bookings.push(row);
                return row;
            },
            async cancelSlotBookings(guildId, clanId, meetingDate, cancelledBy, cancelledAt) {
                return bookings.filter(row => row.community_server_id === guildId
                    && row.clan_id === clanId
                    && row.meeting_date === meetingDate
                    && ['booked', 'confirmed'].includes(row.status))
                    .map(row => {
                        row.status = 'cancelled';
                        row.cancelled_by = cancelledBy;
                        row.cancelled_at = cancelledAt.toISOString();
                        return row;
                    });
            },
        },
    };
    return tracker;
}

function createButtonInteraction({ clanKey, meetingDate, userId, channelId }) {
    let response = null;
    return {
        customId: `cg_slot:${clanKey}:${meetingDate}:2100`,
        guildId: 'guild-1',
        channelId,
        user: { id: userId, username: userId },
        member: { displayName: userId, roles: { cache: { map: () => [] } } },
        memberPermissions: { has: () => false },
        message: { components: [{ components: [] }], async edit() {} },
        async deferReply() {},
        async editReply(payload) { response = payload; },
        get response() { return response; },
    };
}

async function runTests() {
    const date = nextISTDate();
    assert.strictEqual(DEFAULT_SLOTS.length, 5);
    assert.deepStrictEqual(DEFAULT_SLOTS.map(slot => slot.label), [
        '7:00 PM', '7:30 PM', '8:00 PM', '8:30 PM', '9:00 PM',
    ]);
    assert.strictEqual(getSlotStartTime('2026-01-02', 19, 0).toISOString(), '2026-01-02T13:30:00.000Z');
    assert.strictEqual(isValidISTDateKey('2026-02-29'), false);
    assert.strictEqual(isValidISTDateKey('2028-02-29'), true);

    const trackers = new Map(COMMUNITY_CLAN_KEYS.map(key => [key, createTracker(key)]));
    for (const [clanKey, tracker] of trackers) {
        const prompt = buildSlotPromptPayload(tracker, new Date(), date);
        const rows = prompt.components.map(row => row.toJSON());
        assert.strictEqual(rows[0].components.length, 5, `${clanKey} has five start-time buttons`);
        assert.strictEqual(rows[1].components.length, 1, `${clanKey} has a separate cancel row`);
        assert(rows[0].components.every(button => button.custom_id.includes(`:${clanKey}:${date}:`)));
        assert(rows[0].components.every(button => button.label.endsWith('Available')));
    }

    const manager = { trackers, getTracker: key => trackers.get(String(key).toUpperCase()) || null };
    const scheduler = new CommunityGatheringScheduler(manager);
    const clanBookings = await Promise.all(COMMUNITY_CLAN_KEYS.map(clanKey =>
        scheduler.confirmSlot(clanKey, '1900', 'Organizer', { meetingDate: date })
    ));
    assert(clanBookings.every(result => result.ok), 'the same slot can be confirmed independently by all clans');
    assert.strictEqual(scheduler.clanSchedules.size, 4, 'each clan keeps its own scheduled timer');
    for (const clanKey of COMMUNITY_CLAN_KEYS) {
        const rows = trackers.get(clanKey).bookings;
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].clan_id, clanKey);
        assert.strictEqual(rows[0].status, 'confirmed');
    }

    assert.strictEqual(
        (await scheduler.confirmSlot('AURA7F', '1930', 'Organizer', { meetingDate: date })).ok,
        false,
        'overlapping meetings cannot be scheduled for one clan tracker'
    );
    const duplicateDate = addISTDays(date, 1);
    const [duplicateA, duplicateB] = await Promise.all([
        scheduler.confirmSlot('AURA7F', '1930', 'Organizer', { meetingDate: duplicateDate }),
        scheduler.confirmSlot('AURA7F', '1930', 'Organizer', { meetingDate: duplicateDate }),
    ]);
    assert.strictEqual([duplicateA, duplicateB].filter(result => result.ok).length, 1);
    assert.strictEqual(trackers.get('AURA7F').bookings.filter(row => row.meeting_date === duplicateDate && row.start_time === '19:30:00').length, 1);
    assert.strictEqual((await scheduler.confirmSlot('AURA7F', '2130', 'Organizer', { meetingDate: date })).ok, false);

    const wrongClanOrganizer = createButtonInteraction({
        clanKey: 'LUMINA',
        meetingDate: date,
        userId: 'organizer-AURA7F',
        channelId: 'proposal-LUMINA',
    });
    await scheduler.handleSlotInteraction(wrongClanOrganizer);
    assert(wrongClanOrganizer.response.content.includes('Only Captain Bash'));
    assert.strictEqual(trackers.get('LUMINA').bookings.length, 1);
    const wrongClanChannel = createButtonInteraction({
        clanKey: 'LUMINA',
        meetingDate: date,
        userId: 'organizer-LUMINA',
        channelId: 'proposal-AURA7F',
    });
    await scheduler.handleSlotInteraction(wrongClanChannel);
    assert(wrongClanChannel.response.content.includes('configured channel'));
    assert.strictEqual(trackers.get('LUMINA').bookings.length, 1);

    const cancelled = await scheduler.cancelSlot('AURA7F', 'Organizer', date);
    assert.strictEqual(cancelled.ok, true);
    assert.strictEqual(trackers.get('AURA7F').bookings
        .filter(row => row.meeting_date === date)
        .every(row => row.status === 'cancelled'), true);
    assert.strictEqual(trackers.get('BELMONTS').bookings[0].status, 'confirmed');
    assert.strictEqual(Array.from(scheduler.clanSchedules.keys()).some(key => key.startsWith(`AURA7F:${date}:`)), false);
    const cancelledPrompt = buildSlotPromptPayload(
        trackers.get('AURA7F'),
        new Date(),
        date,
        trackers.get('AURA7F').bookings.filter(row => row.meeting_date === date)
    ).components[0].toJSON();
    assert(cancelledPrompt.components[0].label.endsWith('Cancelled'));
    assert.strictEqual(cancelledPrompt.components[0].disabled, false);
    const rebooked = await scheduler.confirmSlot('AURA7F', '1900', 'Organizer', { meetingDate: date });
    assert.strictEqual(rebooked.ok, true, 'a cancelled slot can be booked again');
    assert.strictEqual(trackers.get('AURA7F').bookings.filter(row => row.meeting_date === date).length, 2);
    assert.strictEqual(trackers.get('AURA7F').bookings.filter(row => row.meeting_date === date && row.status === 'cancelled').length, 1);

    const sessionUpdates = [];
    let attendanceWrites = 0;
    const gatheringTracker = new GatheringTracker(null, 'AURA7F', {
        dbAvailable: () => true,
        async updateSession(session) { sessionUpdates.push({ ...session }); },
        async upsertAttendance() { attendanceWrites++; },
        async closeInterval() { throw new Error('cancel must not close attendance intervals'); },
    });
    gatheringTracker.config = { reportChannelId: 'reports' };
    gatheringTracker.activeSession = {
        gatheringId: 'cancel-me',
        startTime: new Date(Date.now() - 90 * 60 * 1000),
        status: 'live',
        durationSeconds: 0,
    };
    gatheringTracker.attendance.set('member-1', {
        gatheringId: 'cancel-me',
        discordUserId: 'member-1',
        currentVoiceStatus: 'in-channel',
        intervals: [{ joinedAt: new Date(Date.now() - 60 * 60 * 1000), leftAt: null }],
    });
    const stopped = await gatheringTracker.stop('cancelled', { cancelledBy: 'Organizer' });
    assert.strictEqual(stopped.status, 'cancelled');
    assert.strictEqual(stopped.durationSeconds, 0);
    assert.strictEqual(stopped.endTime, null);
    assert.strictEqual(stopped.cancelledBy, 'Organizer');
    assert.strictEqual(sessionUpdates.length, 1);
    assert.strictEqual(sessionUpdates[0].status, 'cancelled');
    assert.strictEqual(sessionUpdates[0].durationSeconds, 0);
    assert.strictEqual(attendanceWrites, 0);
    assert.strictEqual(gatheringTracker.activeSession, null);
    assert.strictEqual(gatheringTracker.attendance.size, 0);
    assert.strictEqual(gatheringTracker.lastCompletedSession, null);

    const completedBookings = [];
    const completedTracker = new GatheringTracker(null, 'BELMONTS', {
        dbAvailable: () => true,
        async updateSession() {},
        async completeSlotBooking(...args) { completedBookings.push(args); },
    });
    completedTracker.activeSession = {
        gatheringId: 'completed-session',
        slotBookingId: 'booking-1',
        startTime: new Date(Date.now() - 60 * 60 * 1000),
        status: 'live',
        durationSeconds: 0,
    };
    const completedSession = await completedTracker.stop('completed');
    assert.strictEqual(completedSession.status, 'completed');
    assert.deepStrictEqual(completedBookings, [['booking-1', 'completed-session']]);

    const cancelledStorage = new GatheringStorage({
        from() {
            const query = {
                select() { return query; },
                eq() { return query; },
                order() { return query; },
                limit() { return query; },
                async maybeSingle() { return { data: { status: 'cancelled' }, error: null }; },
            };
            return query;
        },
    }, () => true);
    assert.strictEqual(await cancelledStorage.getLatestCompletedSession('guild-1', 'AURA7F', null), null);

    // Verify 1-hour minimum continues tracking while members remain, and auto-ends once everyone leaves.
    {
        const guildId = 'guild-auto-end';
        const voiceId = 'vc-auto-end';
        const member1 = { id: 'u-stay', guild: { id: guildId }, displayName: 'Stay Member', user: { id: 'u-stay', username: 'stay', bot: false } };
        const fakeClient = {
            guilds: {
                cache: new Map([[guildId, {
                    id: guildId,
                    channels: { cache: new Map([[voiceId, { id: voiceId, members: new Map() }]]) },
                }]]),
            },
        };
        const memStorage = {
            dbAvailable: () => false,
            async getConfig(fallback) { return { ...fallback, enabled: true, guildId, voiceChannelId: voiceId }; },
            async getClanMemberIds() { return new Set(['u-stay']); },
            async getActiveSession() { return null; },
            async createSession() {},
            async updateSession() {},
            async upsertAttendance() {},
            async openInterval() {},
            async closeInterval() {},
        };
        const autoTracker = new GatheringTracker(fakeClient, 'AURA7F', memStorage, {
            minDurationMs: 50,
            hardMaxDurationMs: 5000,
        });
        await autoTracker.initialize();
        await autoTracker.startScheduledSession(new Date());
        await autoTracker.handleVoiceStateUpdate(
            { guild: { id: guildId }, channelId: null, member: member1 },
            { guild: { id: guildId }, channelId: voiceId, member: member1 }
        );

        // Wait past the 50ms minimum duration while member1 is still in voice -> must stay LIVE.
        await new Promise(r => setTimeout(r, 90));
        assert(autoTracker.activeSession !== null, 'Session should stay live while member is still in voice after 1h minimum');

        // Member1 leaves after minimum duration -> session must auto-complete immediately.
        await autoTracker.handleVoiceStateUpdate(
            { guild: { id: guildId }, channelId: voiceId, member: member1 },
            { guild: { id: guildId }, channelId: null, member: member1 }
        );
        assert.strictEqual(autoTracker.activeSession, null, 'Session should auto-complete once last member leaves after minimum duration');
        assert(autoTracker.lastCompletedSession !== null, 'lastCompletedSession should be recorded on auto-complete');
        autoTracker.dispose();
    }

    scheduler.dispose();

    console.log(`✓ Gathering scheduler and cancellation tests passed (${assertionCount}/${assertionCount} assertions)`);
}

runTests().catch(error => {
    console.error('✗ Gathering scheduler and cancellation tests failed:', error);
    process.exit(1);
});
