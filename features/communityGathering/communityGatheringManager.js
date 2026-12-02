const { GatheringTracker } = require('./gatheringTracker');
const { CommunityGatheringScheduler } = require('./gatheringScheduler');

const COMMUNITY_CLAN_KEYS = ['AURA7F', 'BELMONTS', 'LUMINA', 'SHADASTERIAADEPTI'];

class CommunityGatheringManager {
    constructor(client, options = {}) {
        this.client = client;
        this.trackers = new Map(
            COMMUNITY_CLAN_KEYS.map(clanKey => [clanKey, new GatheringTracker(client, clanKey, null, options)])
        );
        this.scheduler = new CommunityGatheringScheduler(this, options);
    }

    getTracker(clanKey) {
        return this.trackers.get(String(clanKey || '').toUpperCase()) || null;
    }

    async initialize() {
        await Promise.all(Array.from(this.trackers.values(), tracker => tracker.initialize()));
    }

    startDailyScheduler() {
        this.scheduler.startDailySchedule();
    }

    broadcastDailySlotPrompts(clanKey = null, options = {}) {
        return this.scheduler.broadcastDailySlotPrompts(clanKey, options);
    }

    handleSlotInteraction(interaction) {
        return this.scheduler.handleSlotInteraction(interaction);
    }

    async handleVoiceStateUpdate(oldState, newState) {
        await Promise.all(
            Array.from(this.trackers.values(), tracker => tracker.handleVoiceStateUpdate(oldState, newState))
        );
    }

    dispose() {
        this.scheduler.dispose();
        for (const tracker of this.trackers.values()) {
            tracker.dispose();
        }
    }
}

module.exports = { CommunityGatheringManager, COMMUNITY_CLAN_KEYS };
