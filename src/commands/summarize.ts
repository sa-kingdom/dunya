import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    ChannelType,
} from "discord.js";
import {getMust} from "../config.ts";
import {chatWithAI} from "../agents/chat.ts";
import {formatDiscussionDetail} from "../agents/tools/discussion.ts";
import {buildMessageChunks} from "../utils/text.ts";

const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

export const summarizeCommand = {
    data: new SlashCommandBuilder()
        .setName("summarize")
        .setDescription("Ask Dunya to summarize this forum discussion.")
        .addIntegerOption((option) =>
            option
                .setName("limit")
                .setDescription("Maximum number of posts to include in summary (5-60, default 30).")
                .setRequired(false)
                .setMinValue(5)
                .setMaxValue(60),
        ),

    /**
     * Execute the summarize command.
     * @param interaction - The chat input command interaction.
     */
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
        const channel = interaction.channel;
        if (
            !channel ||
            !channel.isThread() ||
            !channel.parent ||
            channel.parent.id !== channelIdForum ||
            channel.parent.type !== ChannelType.GuildForum
        ) {
            await interaction.reply({
                content: "這個指令只能在論壇討論串內使用。",
                ephemeral: true,
            });
            return;
        }

        const limit = interaction.options.getInteger("limit") ?? 30;
        await interaction.deferReply();

        try {
            const detail = await formatDiscussionDetail(channel.id, limit);
            if (!detail) {
                await interaction.editReply("這篇討論串目前還沒同步到資料庫，可以先用 /sync 同步一下。");
                return;
            }

            const prompt =
                "請幫我用簡潔清楚的條列方式（純數字編號），整理以下這篇論壇討論串的核心重點、" +
                "主要觀點或結論，以及未解問題（若有的話）：\n\n" +
                detail;

            const responseText = await chatWithAI(
                {
                    guildId: interaction.guildId || "(none)",
                    channelId: `summarize:${channel.id}`,
                    channelName: channel.name,
                    threadName: channel.name,
                    channelLocale: interaction.guild?.preferredLocale || "zh-TW",
                    userId: interaction.user.id,
                    displayName: interaction.user.displayName || interaction.user.username,
                    authorUsername: interaction.user.username,
                },
                prompt,
            );

            const snippets = buildMessageChunks(responseText, 1900, Infinity);
            if (snippets.length === 0) {
                await interaction.editReply("我剛剛沒整理出來，你等一下再試一次看看。");
                return;
            }

            const first = snippets.shift()!;
            await interaction.editReply(first);
            for (const snippet of snippets) {
                await interaction.followUp(snippet);
            }
        } catch (error) {
            console.error("summarize command failed:", error);
            await interaction.editReply("這邊剛剛卡住了，摘要沒跑出來，你等一下再試一次。");
        }
    },
};
