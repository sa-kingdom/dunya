import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    ChannelType,
    PermissionsBitField,
} from "discord.js";
import {get, getMust} from "../config.ts";
import {sync, syncSingleThread} from "../init/discord.ts";

const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

/**
 * Check whether the invoking user is allowed to run manual forum sync.
 * @param interaction - The chat input command interaction.
 * @returns True when the user has ManageThreads or a configured moderator role.
 */
async function canSync(interaction: ChatInputCommandInteraction): Promise<boolean> {
    const member = await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
    if (!member) {
        return false;
    }
    if (member.permissions.has(PermissionsBitField.Flags.ManageThreads)) {
        return true;
    }
    const modRoles = (get("DISCORD_MODERATOR_ROLE_IDS") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    return modRoles.some((id) => member.roles.cache.has(id));
}

export const syncCommand = {
    data: new SlashCommandBuilder()
        .setName("sync")
        .setDescription("Manually sync forum discussions to the database (moderators only).")
        .addStringOption((option) =>
            option
                .setName("scope")
                .setDescription("Sync only the current forum thread or the entire forum.")
                .setRequired(false)
                .addChoices(
                    {name: "目前討論串 (Current Thread)", value: "thread"},
                    {name: "整個論壇 (All Forum Threads)", value: "all"},
                ),
        )
        .addBooleanOption((option) =>
            option
                .setName("force")
                .setDescription("Force re-fetch all messages and media.")
                .setRequired(false),
        ),

    /**
     * Execute the sync command.
     * @param interaction - The chat input command interaction.
     */
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
        if (!await canSync(interaction)) {
            await interaction.reply({
                content: "這個指令僅限管理員或版主使用。",
                ephemeral: true,
            });
            return;
        }

        const channel = interaction.channel;
        const isInForumThread = Boolean(
            channel &&
            channel.isThread() &&
            channel.parent &&
            channel.parent.id === channelIdForum &&
            channel.parent.type === ChannelType.GuildForum,
        );
        const scope = interaction.options.getString("scope") ??
            (isInForumThread ? "thread" : "all");
        const force = interaction.options.getBoolean("force") ?? false;

        if (scope === "thread" && !isInForumThread) {
            await interaction.reply({
                content: "請在論壇討論串內使用單串同步，或將 scope 改為 all 同步整個論壇。",
                ephemeral: true,
            });
            return;
        }

        await interaction.deferReply({ephemeral: true});

        try {
            if (scope === "thread" && channel?.isThread()) {
                const result = await syncSingleThread(channel, force);
                await interaction.editReply(
                    `單串同步完成：共處理 ${result.syncedPosts} 則貼文、${result.syncedMedia} 筆媒體。`,
                );
                return;
            }

            const result = await sync(force);
            await interaction.editReply(
                `論壇同步完成：更新 ${result.threadsProcessed} 個討論串、${result.syncedPosts} 則貼文、${result.syncedMedia} 筆媒體。`,
            );
        } catch (error) {
            console.error("sync command failed:", error);
            await interaction.editReply("同步過程發生錯誤，請檢查伺服器日誌。");
        }
    },
};
