const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { COMMUNITY_CLAN_KEYS } = require('./communityGatheringManager');
const { formatDuration, resolveMemberDisplayName, formatClanDisplayName } = require('./gatheringReport');
const { isAuthorizedClanOrganizer, parseSlotDefinition } = require('./gatheringScheduler');

function buildGatheringCommand() {
    const addClanOption = (command, required = true) => command.addStringOption(option => option
        .setName('clan')
        .setDescription('Clan tracker to use.')
        .setRequired(required)
        .addChoices(...COMMUNITY_CLAN_KEYS.map(clanKey => ({ name: clanKey, value: clanKey }))));

    return new SlashCommandBuilder()
        .setName('gathering')
        .setDescription('Community gathering tracker commands.')
        .addSubcommand(command => addClanOption(command.setName('status').setDescription('Show the current gathering status.')))
        .addSubcommand(command => addClanOption(command.setName('members').setDescription('Show registered clan members currently in the gathering channel.')))
        .addSubcommand(command => addClanOption(command.setName('attendance').setDescription('Show live gathering attendance.')))
        .addSubcommand(command => addClanOption(command.setName('config').setDescription('Show gathering tracker configuration.')))
        .addSubcommand(command => addClanOption(command.setName('slots').setDescription('Post today\'s time slot booking prompt in clan text channel(s).'), false)
            .addStringOption(option => option
                .setName('time')
                .setDescription('Optional custom IST time slot (e.g. "11:18 PM" or "23:18").')
                .setRequired(false)))
        .addSubcommand(command => addClanOption(command.setName('start').setDescription('Manually start a gathering session.')))
        .addSubcommand(command => addClanOption(command.setName('stop').setDescription('Manually stop a gathering session.')));
}

function buildConfigEmbed(tracker) {
    const config = tracker.config || tracker.getFallbackConfig();
    return new EmbedBuilder()
        .setColor(config.enabled ? '#27ae60' : '#95a5a6')
        .setTitle('Community Gathering — Configuration')
        .addFields(
            { name: 'Enabled', value: String(config.enabled), inline: true },
            { name: 'Community Server', value: config.guildId || 'Not configured', inline: true },
            { name: 'Clan', value: `${config.clanName || 'Not configured'}${config.clanId ? ` (${config.clanId})` : ''}`, inline: false },
            { name: 'Gathering Voice Channel', value: config.voiceChannelId || 'Not configured', inline: true },
            { name: 'Report Channel', value: config.reportChannelId ? `<#${config.reportChannelId}> (${config.reportChannelId})` : 'Not configured', inline: true },
            { name: 'Proposal Channel', value: config.proposalChannelId || 'Not configured', inline: true },
            { name: 'Screenshot Channel', value: config.screenshotChannelId || 'Future use', inline: true }
        )
        .setTimestamp();
}

async function buildStatusEmbed(tracker) {
    const status = tracker.getStatus();
    const config = status.config || tracker.getFallbackConfig();
    const guild = config?.guildId ? tracker.client?.guilds?.cache?.get(config.guildId) : null;
    const channel = config?.voiceChannelId ? guild?.channels?.cache?.get(config.voiceChannelId) : null;
    const serverLabel = guild?.name ? `${guild.name} (${config.guildId})` : (config?.guildId || 'Not configured');
    const channelLabel = config?.voiceChannelId
        ? (channel?.name ? `${channel.name} (<#${config.voiceChannelId}>)` : `<#${config.voiceChannelId}>`)
        : 'Not configured';

    if (!status.active) {
        return new EmbedBuilder()
            .setColor('#95a5a6')
            .setTitle('Gathering Status: IDLE')
            .setDescription(`**Clan:** ${config?.clanName || 'Not configured'}`)
            .addFields(
                { name: 'Community Server', value: serverLabel, inline: true },
                { name: 'Gathering Voice Channel', value: channelLabel, inline: true },
                { name: 'Status', value: 'No active gathering session', inline: false }
            )
            .setTimestamp();
    }

    const duration = status.session.endTime
        ? status.session.durationSeconds
        : Math.max(0, Math.floor((Date.now() - status.session.startTime.getTime()) / 1000));
    const startUnix = Math.floor(status.session.startTime.getTime() / 1000);
    const presentRows = status.attendance.filter(row => row.currentVoiceStatus === 'in-channel');
    const presentLines = await Promise.all(presentRows.map(async (row, index) => {
        const name = await resolveMemberDisplayName(guild, row.discordUserId);
        return `${index + 1}. ${name} — ${formatDuration(row.totalAttendanceSeconds)}`;
    }));

    return new EmbedBuilder()
        .setColor('#27ae60')
        .setTitle('Gathering Status: LIVE')
        .setDescription(`**Clan:** ${config?.clanName || 'Community Clan'}`)
        .addFields(
            { name: 'Community Server', value: serverLabel, inline: true },
            { name: 'Gathering Voice Channel', value: channelLabel, inline: true },
            { name: 'Session Start Time', value: `<t:${startUnix}:F>`, inline: true },
            { name: 'Participants Currently Present', value: String(status.membersPresent), inline: true },
            { name: 'Total Unique Participants', value: String(status.attendance.length), inline: true },
            { name: 'Session Duration', value: formatDuration(duration), inline: true },
            {
                name: 'Currently Present',
                value: presentLines.length ? presentLines.join('\n').slice(0, 1024) : 'No clan members currently in channel.',
                inline: false,
            },
            { name: 'Gathering ID', value: status.session.gatheringId, inline: false }
        )
        .setTimestamp();
}

async function buildAttendanceEmbed(tracker) {
    const status = tracker.getStatus();
    const embed = new EmbedBuilder()
        .setColor(status.active ? '#27ae60' : '#95a5a6')
        .setTitle('Community Gathering — LIVE');

    if (!status.active) {
        embed.setDescription('No active gathering session.');
        return embed;
    }

    const guild = tracker.client.guilds.cache.get(tracker.config.guildId);
    const rows = await Promise.all(status.attendance.map(async (row, index) => {
        let name = row.discordUserId;
        try {
            const member = await guild?.members.fetch(row.discordUserId);
            name = member?.displayName || member?.user.username || row.discordUserId;
        } catch (error) {
            // Discord IDs remain usable if a member can no longer be fetched.
        }
        return `${index + 1}. ${name} — ${formatDuration(row.totalAttendanceSeconds)}${row.currentVoiceStatus === 'in-channel' ? ' (present)' : ''}`;
    }));

    const duration = Math.max(0, Math.floor((Date.now() - status.session.startTime.getTime()) / 1000));
    embed
        .setDescription(`Clan: ${status.config?.clanName || 'Community Clan'}\nStatus: Tracking`)
        .addFields(
            { name: `Members Present: ${status.membersPresent}`, value: rows.length ? rows.join('\n').slice(0, 1024) : 'No clan members present.', inline: false },
            { name: 'Total Session Duration', value: formatDuration(duration), inline: false }
        )
        .setTimestamp();
    return embed;
}

async function buildMembersEmbed(tracker) {
    const config = tracker.config || tracker.getFallbackConfig();
    if (!config?.enabled) {
        return new EmbedBuilder().setColor('#95a5a6').setTitle('Community Gathering — Members').setDescription('Tracker is disabled.');
    }
    const guild = tracker.client.guilds.cache.get(config.guildId);
    const channel = guild?.channels.cache.get(config.voiceChannelId);
    if (!channel?.members) {
        return new EmbedBuilder().setColor('#95a5a6').setTitle('Community Gathering — Members').setDescription('Configured voice channel is unavailable.');
    }
    const members = [];
    for (const member of channel.members.values()) {
        if (!member.user.bot && await tracker.isRegisteredClanMember(member)) {
            members.push(member);
        }
    }
    const embed = new EmbedBuilder()
        .setColor('#27ae60')
        .setTitle('Community Gathering — Members')
        .setDescription(`Registered clan members currently in the gathering channel: ${members.length}`)
        .setTimestamp();
    if (members.length) {
        embed.addFields({ name: 'Members', value: members.map(member => member.displayName || member.user.username).join('\n').slice(0, 1024) });
    }
    return embed;
}

function resolveSlotBroadcastOptions(interaction) {
    const timeInput = interaction.options.getString('time');
    if (!timeInput) return { options: {} };
    const customSlot = parseSlotDefinition(timeInput);
    if (!customSlot) {
        return { error: `❌ Invalid time format \`${timeInput}\`. Try e.g. \`11:18 PM\` or \`23:18\`.` };
    }
    return { options: { slots: [customSlot] } };
}

async function handleGatheringInteraction(interaction, gatheringManager) {
    const subcommand = interaction.options.getSubcommand();
    const clanKey = interaction.options.getString('clan');

    if (subcommand === 'slots' && !clanKey) {
        const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
        if (!isAdmin) {
            return interaction.editReply({ content: '❌ Administrator permission is required to send slot prompts to all clans at once (or choose a specific clan).' });
        }
        const parsed = resolveSlotBroadcastOptions(interaction);
        if (parsed.error) return interaction.editReply({ content: parsed.error });
        const results = await gatheringManager.broadcastDailySlotPrompts(null, parsed.options);
        const lines = results.map(r => {
            const label = formatClanDisplayName(r.clanKey, r.clanKey);
            if (r.ok) return `• ✅ **${label}** ➔ <#${r.channelId}>`;
            return `• ⚠️ **${label}**: ${r.reason || r.error || 'Skipped'}`;
        });
        return interaction.editReply({ content: `📅 **Daily Slot Booking Prompts Sent:**\n${lines.join('\n')}` });
    }

    const tracker = gatheringManager.getTracker(clanKey);
    if (!tracker) {
        return interaction.editReply({ content: '❌ Unknown clan tracker.' });
    }
    if (!tracker.initialized) {
        await tracker.initialize();
    }
    const config = tracker.config || tracker.getFallbackConfig();
    if (!config?.guildId || interaction.guildId !== config.guildId) {
        return interaction.editReply({ content: '❌ Gathering commands are only available in the configured community server.' });
    }

    if (!isAuthorizedClanOrganizer(interaction, config)) {
        return interaction.editReply({ content: '❌ A configured Captain Bash member/role or server administrator is required.' });
    }
    if (subcommand === 'slots') {
        const parsed = resolveSlotBroadcastOptions(interaction);
        if (parsed.error) return interaction.editReply({ content: parsed.error });
        const results = await gatheringManager.broadcastDailySlotPrompts(config.clanKey, parsed.options);
        const res = results[0];
        if (res?.ok) {
            return interaction.editReply({ content: `✅ Slot booking prompt sent to <#${res.channelId}> for **${formatClanDisplayName(config.clanName, config.clanId)}**.` });
        }
        return interaction.editReply({ content: `❌ Could not send slot prompt: ${res?.reason || res?.error || 'Channel unavailable'}` });
    }
    if (subcommand === 'status') return interaction.editReply({ embeds: [await buildStatusEmbed(tracker)] });
    if (subcommand === 'config') return interaction.editReply({ embeds: [buildConfigEmbed(tracker)] });
    if (subcommand === 'members') return interaction.editReply({ embeds: [await buildMembersEmbed(tracker)] });
    if (subcommand === 'attendance') return interaction.editReply({ embeds: [await buildAttendanceEmbed(tracker)] });
    if (subcommand === 'start') {
        try {
            await tracker.startManual();
            return interaction.editReply({ embeds: [await buildStatusEmbed(tracker)] });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${error.message}` });
        }
    }
    if (subcommand === 'stop') {
        const stopped = await tracker.stop('completed');
        if (!stopped) return interaction.editReply({ content: 'No active gathering session to stop.' });
        const reportNote = stopped.reportResult?.posted
            ? `\n📊 Meeting report sent to <#${stopped.reportResult.channelId}>.`
            : (config.reportChannelId
                ? `\n⚠️ Meeting report could not be sent to <#${config.reportChannelId}>.`
                : '');
        return interaction.editReply({ content: `✅ Gathering completed: ${stopped.gatheringId}${reportNote}` });
    }
    return interaction.editReply({ content: 'Unknown gathering command.' });
}

module.exports = { buildGatheringCommand, handleGatheringInteraction, buildStatusEmbed, formatDuration };
