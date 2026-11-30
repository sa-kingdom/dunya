import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    EmbedBuilder,
} from "discord.js";
import {Op} from "sequelize";
import {getMust} from "../config.ts";
import {useSequelize} from "../init/sequelize.ts";
import Discussion from "../models/discussion.ts";
import Post from "../models/post.ts";

const guildId = getMust("DISCORD_GUILD_ID");

export const hotCommand = {
    data: new SlashCommandBuilder()
        .setName("hot")
        .setDescription("Show hot forum discussions ranked by recent activity.")
        .addIntegerOption((option) =>
            option
                .setName("days")
                .setDescription("Lookback window in days (1-30, default 7).")
                .setRequired(false)
                .setMinValue(1)
                .setMaxValue(30),
        )
        .addIntegerOption((option) =>
            option
                .setName("limit")
                .setDescription("Maximum number of discussions to show (1-15, default 10).")
                .setRequired(false)
                .setMinValue(1)
                .setMaxValue(15),
        ),

    /**
     * Execute the hot command.
     * @param interaction - The chat input command interaction.
     */
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
        const days = interaction.options.getInteger("days") ?? 7;
        const limit = interaction.options.getInteger("limit") ?? 10;

        await interaction.deferReply();

        try {
            const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
            const sequelize = useSequelize();
            const rows = await Post.findAll({
                attributes: [
                    "discussionId",
                    [sequelize.fn("COUNT", sequelize.col("id")), "recentPosts"],
                    [sequelize.fn("MAX", sequelize.col("createdAt")), "lastActiveAt"],
                ],
                where: {createdAt: {[Op.gte]: since}},
                group: "discussionId",
                order: [
                    [sequelize.fn("COUNT", sequelize.col("id")), "DESC"],
                    [sequelize.fn("MAX", sequelize.col("createdAt")), "DESC"],
                ],
                limit,
            });

            if (rows.length === 0) {
                await interaction.editReply(`過去 ${days} 天內沒有活躍的論壇討論串。`);
                return;
            }

            const ids = rows.map((r) => String(r.getDataValue("discussionId")));
            const discussions = await Discussion.findAll({
                where: {id: {[Op.in]: ids}},
            });
            const byId = new Map(discussions.map((d) => [d.id, d]));

            const lines: string[] = [];
            let rank = 1;
            for (const row of rows) {
                const id = String(row.getDataValue("discussionId"));
                const recentPosts = Number(row.getDataValue("recentPosts"));
                const discussion = byId.get(id);
                if (!discussion) continue;

                const url = `https://discord.com/channels/${guildId}/${discussion.id}`;
                const boards = Array.isArray(discussion.tags) && discussion.tags.length > 0 ?
                    ` [${discussion.tags.map((t) => t.name).join(" / ")}]` :
                    "";
                lines.push(
                    `${rank}. [${discussion.name}](${url})${boards} — 近期 ${recentPosts} 則回覆`,
                );
                rank += 1;
            }

            if (lines.length === 0) {
                await interaction.editReply(`過去 ${days} 天內沒有可顯示的論壇討論串。`);
                return;
            }

            const embed = new EmbedBuilder()
                .setTitle(`近期熱門討論（過去 ${days} 天）`)
                .setDescription(lines.join("\n"))
                .setColor(0xFEE75C);

            await interaction.editReply({embeds: [embed]});
        } catch (error) {
            console.error("hot command failed:", error);
            await interaction.editReply("讀取熱門討論時發生錯誤，請稍後再試。");
        }
    },
};
