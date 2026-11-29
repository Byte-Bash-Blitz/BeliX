const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getLeaderboard } = require('../database/db');

function buildLeaderboardEmbed(leaderboardData, page = 1) {
    const itemsPerPage = 10;
    const totalPages = Math.ceil(leaderboardData.length / itemsPerPage) || 1;
    const startIndex = (page - 1) * itemsPerPage;
    const pageUsers = leaderboardData.slice(startIndex, startIndex + itemsPerPage);

    if (!pageUsers.length) {
        return new EmbedBuilder()
            .setColor('#1e293b')
            .setDescription('No ranked members yet.')
            .setFooter({ text: 'Leaderboard' });
    }

    const medals = ['🥇', '🥈', '🥉'];
    const lines = pageUsers.map((entry, i) => {
        const pos = startIndex + i + 1;
        const name = entry.members?.display_name || entry.members?.username || 'Unknown';
        const prefix = pos <= 3 ? medals[pos - 1] : `\`${pos}.\``;
        return `${prefix} **${name}** — ${entry.points} pts`;
    });

    return new EmbedBuilder()
        .setColor('#1e293b')
        .setAuthor({ name: 'Clan Leaderboard' })
        .setDescription(lines.join('\n'))
        .setFooter({ text: `Page ${page}/${totalPages} · ${leaderboardData.length} members` });
}

function getLeaderboardButtons(page = 1, totalPages = 1) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`leaderboard_back_${page}`)
            .setLabel('◀')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 1),
        new ButtonBuilder()
            .setCustomId(`leaderboard_next_${page}`)
            .setLabel('▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === totalPages)
    );
}

function buildMyPointsEmbed(memberData, pointsData) {
    const username = memberData?.display_name || memberData?.username || 'Unknown';
    const totalPoints = pointsData?.points || 0;
    const lastUpdate = pointsData?.last_update
        ? new Date(pointsData.last_update).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })
        : 'Never';

    return new EmbedBuilder()
        .setColor('#1e293b')
        .setAuthor({ name: `${username}'s Stats` })
        .setDescription(
            `**Points:** ${totalPoints}\n` +
            `**Last Updated:** ${lastUpdate}`
        )
        .setFooter({ text: 'Keep showing up to climb the board.' });
}

module.exports = {
    buildLeaderboardEmbed,
    getLeaderboardButtons,
    buildMyPointsEmbed,
};
