import {Events} from "discord.js";
import {useClient} from "../init/discord.ts";
import {commandMap} from "../commands/index.ts";

const client = useClient();

export default (): void => {
    client.on(Events.InteractionCreate, async (interaction) => {
        if (interaction.isAutocomplete()) {
            const command = commandMap.get(interaction.commandName);
            if (!command?.autocomplete) {
                return;
            }
            try {
                await command.autocomplete(interaction);
            } catch (error) {
                console.error(`Autocomplete failed for /${interaction.commandName}:`, error);
            }
            return;
        }

        if (!interaction.isChatInputCommand()) {
            return;
        }

        const command = commandMap.get(interaction.commandName);
        if (!command) {
            return;
        }

        try {
            await command.execute(interaction);
        } catch (error) {
            console.error(`Command /${interaction.commandName} failed:`, error);
            const fallback = "這邊剛剛卡住了，請等一下再試一次。";
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply(fallback).catch(() => {});
            } else {
                await interaction.reply({content: fallback, ephemeral: true}).catch(() => {});
            }
        }
    });
};
