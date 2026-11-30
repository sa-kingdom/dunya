import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    AutocompleteInteraction,
    ChannelType,
    PermissionsBitField,
    ThreadChannel,
    ForumChannel,
} from "discord.js";
import {getMust, get} from "../config.ts";

const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

/**
 * Get the moderator role IDs allowed to assign boards.
 * @returns Array of role IDs.
 */
const getModeratorRoleIds = (): string[] => {
    return (get("DISCORD_MODERATOR_ROLE_IDS") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
};

/**
 * Check whether the user may change the boards of the given thread.
 * Allowed for the thread author, configured moderator roles,
 * and members with the "Manage Threads" permission.
 * @param interaction - The chat input command interaction.
 * @param thread - The forum thread to assign boards.
 * @returns True when the user is allowed to change the boards.
 */
async function canAssign(
    interaction: ChatInputCommandInteraction,
    thread: ThreadChannel,
): Promise<boolean> {
    if (thread.ownerId === interaction.user.id) {
        return true;
    }
    const member = await interaction.guild?.members.fetch(interaction.user.id);
    if (!member) {
        return false;
    }
    if (member.permissions.has(PermissionsBitField.Flags.ManageThreads)) {
        return true;
    }
    return getModeratorRoleIds().some((id) => member.roles.cache.has(id));
}

export const assignCommand = {
    data: new SlashCommandBuilder()
        .setName("assign")
        .setDescription("Assign or move this forum post between boards.")
        .addStringOption((option) =>
            option
                .setName("to")
                .setDescription("The name of the board to assign.")
                .setRequired(true)
                .setAutocomplete(true),
        )
        .addStringOption((option) =>
            option
                .setName("from")
                .setDescription("The name of the board to move from. Omit to add a board.")
                .setRequired(false)
                .setAutocomplete(true),
        ),

    /**
     * Autocomplete board names for the `to` and `from` options.
     * @param interaction - The autocomplete interaction.
     */
    async autocomplete(interaction: AutocompleteInteraction): Promise<void> {
        const channel = interaction.channel;
        if (
            !channel ||
            !channel.isThread() ||
            !channel.parent ||
            channel.parent.id !== channelIdForum ||
            channel.parent.type !== ChannelType.GuildForum
        ) {
            await interaction.respond([]);
            return;
        }

        const parent = channel.parent as ForumChannel;
        const focused = interaction.options.getFocused(true);
        const query = focused.value.trim().toLowerCase();

        const candidates = focused.name === "from" ?
            parent.availableTags.filter((tag) => channel.appliedTags.includes(tag.id)) :
            parent.availableTags;

        const choices = candidates
            .filter((tag) => !query || tag.name.toLowerCase().includes(query))
            .slice(0, 25)
            .map((tag) => ({name: tag.name, value: tag.name}));

        await interaction.respond(choices);
    },

    /**
     * Execute the assign command.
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
                content: "這個指令只能在論壇貼文內使用。",
                ephemeral: true,
            });
            return;
        }

        const thread = channel;
        const parent = thread.parent as ForumChannel;
        const availableBoards = parent.availableTags;
        const resolveBoard = (name: string) =>
            availableBoards.find(
                (tag) => tag.name.toLowerCase() === name.toLowerCase(),
            );
        const fromName = interaction.options.getString("from");
        const toName = interaction.options.getString("to", true);
        const from = fromName ? resolveBoard(fromName) : undefined;
        const to = resolveBoard(toName);
        if ((fromName && !from) || !to) {
            const notFound = fromName && !from ? fromName : toName;
            const boardList = availableBoards.map((tag) => tag.name).join("、");
            await interaction.reply({
                content: `找不到看板「${notFound}」。可用看板：${boardList || "（無）"}`,
                ephemeral: true,
            });
            return;
        }

        if (from && !thread.appliedTags.includes(from.id)) {
            const currentBoards = thread.appliedTags
                .flatMap((tagId) => availableBoards.filter((tag) => tag.id === tagId))
                .map((tag) => tag.name)
                .join("、");
            await interaction.reply({
                content: `這篇貼文目前不在「${fromName}」看板。目前看板：${currentBoards || "（無）"}`,
                ephemeral: true,
            });
            return;
        }

        if (from && from.id === to.id) {
            await interaction.reply({
                content: "來源看板與目標看板相同。",
                ephemeral: true,
            });
            return;
        }

        if (!await canAssign(interaction, thread)) {
            await interaction.reply({
                content: "只有原發文者或管理員可以調整這篇貼文的看板。",
                ephemeral: true,
            });
            return;
        }

        try {
            const nextTags = from ?
                [
                    ...thread.appliedTags.filter((tagId) => tagId !== from.id),
                    to.id,
                ] :
                [...new Set([...thread.appliedTags, to.id])];
            await thread.setAppliedTags(nextTags);
            await interaction.reply(
                from ?
                    `已將這篇貼文從「${from.name}」移至「${to.name}」看板。` :
                    `已將這篇貼文加入「${to.name}」看板。`,
            );
        } catch (error: unknown) {
            console.error("assign command failed:", error);
            await interaction.reply({
                content: "看板更新失敗，請稍後再試。",
                ephemeral: true,
            });
        }
    },
};
