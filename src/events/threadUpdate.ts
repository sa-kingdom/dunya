import {Events, ChannelType, AnyThreadChannel} from "discord.js";
import {useClient} from "../init/discord.ts";
import {emitWebhookEvent} from "../init/webhook.ts";
import {getMust} from "../config.ts";
import Discussion, {threadToDiscussion, threadToTags} from "../models/discussion.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");
const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

export default (): void => {
    client.on(
        Events.ThreadUpdate,
        async (
            _oldThread: AnyThreadChannel,
            newThread: AnyThreadChannel,
        ) => {
            if (
                !newThread.guild ||
                newThread.guild.id !== guildId ||
                !newThread.parent ||
                newThread.parent.id !== channelIdForum ||
                newThread.parent.type !== ChannelType.GuildForum
            ) {
                return;
            }

            try {
                const discussion = await Discussion.findByPk(newThread.id);
                if (!discussion) {
                    const row = threadToDiscussion(newThread);
                    await Discussion.upsert(row);
                    void emitWebhookEvent("thread.updated", {
                        id: row.id,
                        discussionId: row.id,
                        data: {name: row.name, tags: row.tags},
                    });
                    return;
                }

                discussion.name = newThread.name;
                discussion.tags = threadToTags(newThread);
                if (newThread.lastMessageId) {
                    discussion.lastMessageId = newThread.lastMessageId;
                }
                if (typeof newThread.messageCount === "number") {
                    discussion.messageCount = newThread.messageCount;
                }
                if (typeof newThread.memberCount === "number") {
                    discussion.memberCount = newThread.memberCount;
                }
                await discussion.save();

                void emitWebhookEvent("thread.updated", {
                    id: discussion.id,
                    discussionId: discussion.id,
                    data: {name: discussion.name, tags: discussion.tags},
                });
            } catch (error) {
                console.error("Failed to handle threadUpdate:", error);
            }
        },
    );
};
