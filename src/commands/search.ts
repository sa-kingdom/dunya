import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    EmbedBuilder,
} from "discord.js";
import {getMust} from "../config.ts";
import {searchDiscussions, searchPosts} from "../utils/search.ts";

const guildId = getMust("DISCORD_GUILD_ID");
const SNIPPET_MAX_LEN = 120;

/**
 * Trim a post body into a compact single-line preview snippet.
 * @param content - Raw post text.
 * @returns Compact snippet string.
 */
function toSnippet(content: string): string {
    const clean = content.replace(/\s+/g, " ").trim();
    return clean.length > SNIPPET_MAX_LEN ? `${clean.slice(0, SNIPPET_MAX_LEN)}...` : clean;
}

export const searchCommand = {
    data: new SlashCommandBuilder()
        .setName("search")
        .setDescription("Search synced forum discussions and posts.")
        .addStringOption((option) =>
            option
                .setName("query")
                .setDescription("Keywords to search for.")
                .setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName("type")
                .setDescription("Search target (posts or discussions).")
                .setRequired(false)
                .addChoices(
                    {name: "貼文內文 (Posts)", value: "posts"},
                    {name: "討論串標題 (Discussions)", value: "discussions"},
                ),
        )
        .addIntegerOption((option) =>
            option
                .setName("limit")
                .setDescription("Maximum number of results (1-10).")
                .setRequired(false)
                .setMinValue(1)
                .setMaxValue(10),
        ),

    /**
     * Execute the search command.
     * @param interaction - The chat input command interaction.
     */
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
        const keywords = interaction.options.getString("query", true).trim();
        const type = interaction.options.getString("type") ?? "posts";
        const limit = interaction.options.getInteger("limit") ?? 5;

        if (!keywords) {
            await interaction.reply({
                content: "請輸入要搜尋的關鍵字。",
                ephemeral: true,
            });
            return;
        }

        await interaction.deferReply({ephemeral: true});

        try {
            if (type === "discussions") {
                const results = await searchDiscussions(keywords, {limit});
                if (results.length === 0) {
                    await interaction.editReply(`找不到標題符合「${keywords}」的討論串。`);
                    return;
                }

                const lines = results.map((d, idx) => {
                    const url = `https://discord.com/channels/${guildId}/${d.id}`;
                    return `${idx + 1}. [${d.name}](${url})（${d.messageCount ?? 0} 則訊息）`;
                });

                const embed = new EmbedBuilder()
                    .setTitle(`討論串搜尋結果：${keywords}`)
                    .setDescription(lines.join("\n"))
                    .setColor(0x5865F2);

                await interaction.editReply({embeds: [embed]});
                return;
            }

            const results = await searchPosts(keywords, {limit});
            if (results.length === 0) {
                await interaction.editReply(`找不到內文符合「${keywords}」的貼文。`);
                return;
            }

            const lines = results.map((p, idx) => {
                const url = `https://discord.com/channels/${guildId}/${p.discussionId}/${p.id}`;
                const snippet = toSnippet(p.content);
                return `${idx + 1}. [**${p.discussionName}**](${url})\n${snippet}`;
            });

            const embed = new EmbedBuilder()
                .setTitle(`貼文搜尋結果：${keywords}`)
                .setDescription(lines.join("\n\n"))
                .setColor(0x5865F2);

            await interaction.editReply({embeds: [embed]});
        } catch (error) {
            console.error("search command failed:", error);
            await interaction.editReply("搜尋時發生錯誤，請稍後再試。");
        }
    },
};
