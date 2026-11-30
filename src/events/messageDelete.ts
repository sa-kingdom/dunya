import {Events, ChannelType, Message, PartialMessage} from "discord.js";
import {useClient} from "../init/discord.ts";
import {emitWebhookEvent} from "../init/webhook.ts";
import {getMust} from "../config.ts";
import Discussion from "../models/discussion.ts";
import Post from "../models/post.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");

export default (): void => {
    client.on(Events.MessageDelete, async (message: Message | PartialMessage) => {
        if (
            !message.guild ||
            message.guild.id !== guildId ||
            message.channel?.type !== ChannelType.PublicThread
        ) {
            return;
        }

        try {
            const post = await Post.findByPk(message.id);
            if (!post) {
                return;
            }

            const discussionId = post.discussionId;
            await post.destroy();

            const discussion = await Discussion.findByPk(discussionId);
            if (discussion) {
                const latestPost = await Post.findOne({
                    where: {discussionId},
                    order: [["createdAt", "DESC"]],
                    attributes: ["id"],
                });
                const remainingCount = await Post.count({where: {discussionId}});
                discussion.messageCount = remainingCount;
                discussion.lastMessageId = latestPost?.id ?? null;
                await discussion.save();
            }

            void emitWebhookEvent("message.deleted", {
                id: post.id,
                discussionId,
            });
        } catch (error) {
            console.error("Failed to handle messageDelete:", error);
        }
    });
};
