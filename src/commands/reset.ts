import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
} from "discord.js";
import {resetConversation} from "../agents/chat.ts";

export const resetCommand = {
    data: new SlashCommandBuilder()
        .setName("reset")
        .setDescription("Reset Dunya's conversation memory in this channel or thread."),

    /**
     * Execute the reset command.
     * @param interaction - The chat input command interaction.
     */
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
        resetConversation(interaction.channelId);
        await interaction.reply({
            content: "好喔，這個頻道的對話記憶已經清空了，我們重新開始聊。",
            ephemeral: true,
        });
    },
};
