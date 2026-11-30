import {Events, ChannelType, AnyThreadChannel} from "discord.js";
import {useClient, syncSingleThread} from "../init/discord.ts";
import {emitWebhookEvent} from "../init/webhook.ts";
import {getMust} from "../config.ts";
import Discussion, {threadToDiscussion} from "../models/discussion.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");
const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

export default (): void => {
    client.on(Events.ThreadCreate, async (thread: AnyThreadChannel) => {
        if (
            !thread.guild ||
            thread.guild.id !== guildId ||
            !thread.parent ||
            thread.parent.id !== channelIdForum ||
            thread.parent.type !== ChannelType.GuildForum
        ) {
            return;
        }

        try {
            await Discussion.upsert(threadToDiscussion(thread));

            // Sync starter message and any early replies to avoid race conditions
            await syncSingleThread(thread, false).catch((error) => {
                console.warn("Failed to sync initial thread messages:", error);
            });

            void emitWebhookEvent("thread.created", {
                id: thread.id,
                discussionId: thread.id,
                data: {name: thread.name, userId: thread.ownerId},
            });
        } catch (error) {
            console.error("Failed to handle threadCreate:", error);
        }
    });
};
