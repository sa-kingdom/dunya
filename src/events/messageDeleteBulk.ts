import {Events, ChannelType} from "discord.js";
import {Op} from "sequelize";
import {useClient} from "../init/discord.ts";
import {emitWebhookEvent} from "../init/webhook.ts";
import {getMust} from "../config.ts";
import Discussion from "../models/discussion.ts";
import Post from "../models/post.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");

export default (): void => {
    client.on(
        Events.MessageBulkDelete,
        async (messages, channel) => {
            if (
                !channel.guild ||
                channel.guild.id !== guildId ||
                channel.type !== ChannelType.PublicThread
            ) {
                return;
            }

            const ids = Array.from(messages.keys());
            if (ids.length === 0) {
                return;
            }

            try {
                const existingPosts = await Post.findAll({
                    where: {id: {[Op.in]: ids}},
                    attributes: ["id", "discussionId"],
                });
                if (existingPosts.length === 0) {
                    return;
                }

                const deletedIds = existingPosts.map((p) => p.id);
                await Post.destroy({where: {id: {[Op.in]: deletedIds}}});

                const discussionId = channel.id;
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

                for (const post of existingPosts) {
                    void emitWebhookEvent("message.deleted", {
                        id: post.id,
                        discussionId: post.discussionId,
                    });
                }
            } catch (error) {
                console.error("Failed to handle messageDeleteBulk:", error);
            }
        },
    );
};
