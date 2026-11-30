import type {
    AutocompleteInteraction,
    ChatInputCommandInteraction,
    SlashCommandBuilder,
} from "discord.js";
import {assignCommand} from "./assign.ts";
import {searchCommand} from "./search.ts";
import {hotCommand} from "./hot.ts";
import {summarizeCommand} from "./summarize.ts";
import {syncCommand} from "./sync.ts";
import {resetCommand} from "./reset.ts";

export interface SlashCommand {
    data:
        | SlashCommandBuilder
        | Omit<SlashCommandBuilder, "addSubcommand" | "addSubcommandGroup">;
    execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
    autocomplete?: (interaction: AutocompleteInteraction) => Promise<void>;
}

export const commands: SlashCommand[] = [
    assignCommand,
    searchCommand,
    hotCommand,
    summarizeCommand,
    syncCommand,
    resetCommand,
];

export const commandMap = new Map<string, SlashCommand>(
    commands.map((cmd) => [cmd.data.name, cmd]),
);
