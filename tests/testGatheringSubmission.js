const assert = require('assert');
const {
    verifyPBCSGatheringSubmission,
    getMinMemberSecondsRequired,
} = require('../features/communityGathering/gatheringSubmission');

function createMockManager({ guildId, clanKey = 'AURA7F', organizerId = 'org-1', pbcsChannelId = 'pbcs-1', session = null, attendance = [] }) {
    const savedSubmissions = [];
    const config = {
        enabled: true,
        guildId,
        clanId: clanKey,
        clanKey,
        clanName: clanKey,
        voiceChannelId: 'vc-1',
        reportChannelId: 'rep-1',
        proposalChannelId: 'prop-1',
        screenshotChannelId: pbcsChannelId,
        captainBashUserIds: [organizerId],
        captainBashRoleIds: [],
    };
    const tracker = {
        clanKey,
        initialized: true,
        config,
        client: {
            guilds: {
                cache: new Map([[guildId, { id: guildId, members: { cache: new Map() } }]]),
            },
        },
        lastCompletedSession: session ? { session, attendance } : null,
        getFallbackConfig: () => config,
        storage: {
            dbAvailable: () => false,
            async saveSubmission(record) {
                savedSubmissions.push(record);
                return record;
            },
        },
    };
    return {
        savedSubmissions,
        trackers: new Map([[clanKey, tracker]]),
        getTracker: key => (key === clanKey ? tracker : null),
    };
}

function createMockMessage({ guildId, channelId, authorId, content = '', hasImage = true }) {
    const replies = [];
    return {
        id: `msg-${Math.random().toString(36).slice(2, 8)}`,
        guildId,
        channelId,
        content,
        author: { id: authorId, bot: false },
        member: { roles: { cache: new Map() }, permissions: { has: () => false } },
        attachments: hasImage
            ? [{ contentType: 'image/png', name: 'meeting.png', url: 'https://cdn.example.com/meeting.png' }]
            : [],
        async reply(payload) {
            replies.push(payload);
            return payload;
        },
        _replies: replies,
    };
}

async function runTests() {
    const guildId = 'guild-1';
    const pbcsChannelId = 'pbcs-chan';
    const organizerId = 'captain-1';
    const now = new Date();

    // 1. 5 members >= 1 hour (3600s) => VERIFIED
    {
        const session = { gatheringId: 'g-1', startTime: now, durationSeconds: 3600 };
        const attendance = ['u1', 'u2', 'u3', 'u4', 'u5'].map(id => ({ discordUserId: id, totalAttendanceSeconds: 3600 }));
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session, attendance });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: 'Discussed phase 2 architecture and tasks.' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.eligible, true);
        assert.strictEqual(res.verificationStatus, 'verified');
        assert.strictEqual(res.qualifiedMemberCount, 5);
        assert.strictEqual(manager.savedSubmissions.length, 1);
        assert.strictEqual(msg._replies.length, 1);
        assert(msg._replies[0].embeds[0].toJSON().title.includes('Verified'));
    }

    // 2. 5 members joined, only 3 stayed 1 hour (2 stayed 20 mins) => NOT ELIGIBLE
    {
        const session = { gatheringId: 'g-2', startTime: now, durationSeconds: 3600 };
        const attendance = [
            { discordUserId: 'u1', totalAttendanceSeconds: 3600 },
            { discordUserId: 'u2', totalAttendanceSeconds: 3600 },
            { discordUserId: 'u3', totalAttendanceSeconds: 3600 },
            { discordUserId: 'u4', totalAttendanceSeconds: 1200 },
            { discordUserId: 'u5', totalAttendanceSeconds: 900 },
        ];
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session, attendance });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: 'Daily sync notes.' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.verificationStatus, 'rejected_low_attendance');
        assert.strictEqual(res.qualifiedMemberCount, 3);
        assert.strictEqual(res.totalParticipantCount, 5);
        assert(msg._replies[0].embeds[0].toJSON().title.includes('Not Eligible'));
    }

    // 3. No completed session today => rejected_no_session
    {
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session: null, attendance: [] });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: 'Discussed roadmap.' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.verificationStatus, 'rejected_no_session');
    }

    // 4. Five qualified members are insufficient if the meeting itself lasted less than one hour.
    {
        const session = { gatheringId: 'g-short', startTime: now, durationSeconds: 3599 };
        const attendance = ['u1', 'u2', 'u3', 'u4', 'u5'].map(id => ({ discordUserId: id, totalAttendanceSeconds: 3600 }));
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session, attendance });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: 'Short meeting notes.' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.verificationStatus, 'rejected_low_attendance');
    }

    // 5. Cancelled sessions cannot qualify, even when stored attendance would otherwise qualify.
    {
        const session = { gatheringId: 'g-cancelled', startTime: now, durationSeconds: 3600, status: 'cancelled' };
        const attendance = ['u1', 'u2', 'u3', 'u4', 'u5'].map(id => ({ discordUserId: id, totalAttendanceSeconds: 3600 }));
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session, attendance });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: 'Cancelled meeting notes.' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.verificationStatus, 'rejected_no_session');
        assert.strictEqual(res.totalParticipantCount, 0);
    }

    assert.strictEqual(getMinMemberSecondsRequired({ minMemberMinutes: 30 }), 3600);

    // 6. Non-Captain-Basher ignored
    {
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session: null });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: 'random-user', content: 'Random screenshot' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res, null);
        assert.strictEqual(msg._replies.length, 0);
    }

    // 7. Image without discussion description prompts user
    {
        const manager = createMockManager({ guildId, organizerId, pbcsChannelId, session: null });
        const msg = createMockMessage({ guildId, channelId: pbcsChannelId, authorId: organizerId, content: '' });

        const res = await verifyPBCSGatheringSubmission(msg, manager, { pbcsChannelId, now });
        assert.strictEqual(res.verified, false);
        assert.strictEqual(res.reason, 'missing_description');
        assert.strictEqual(msg._replies.length, 1);
    }

    console.log('✓ PBCS gathering submission verification tests passed (7/7)');
}

runTests().catch(err => {
    console.error('✗ PBCS gathering submission tests failed:', err);
    process.exit(1);
});
