import {Events, ChannelType, Message, PartialMessage} from "discord.js";
import {useClient} from "../init/discord.ts";
import {emitWebhookEvent} from "../init/webhook.ts";
import {getMust} from "../config.ts";
import {useSequelize} from "../init/sequelize.ts";
import Media from "../models/media.ts";
import Post, {messageToPost} from "../models/post.ts";
import PostMedia from "../models/postMedia.ts";
import Member from "../models/member.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");

export default (): void => {
    client.on(
        Events.MessageUpdate,
        async (
            _oldMessage: Message | PartialMessage,
            newMessage: Message | PartialMessage,
        ) => {
            if (newMessage.partial) {
                try {
                    newMessage = await newMessage.fetch();
                } catch (error) {
                    console.error("Failed to fetch partial message:", error);
                    return;
                }
            }

            if (
                !newMessage.guild ||
                newMessage.guild.id !== guildId ||
                newMessage.channel?.type !== ChannelType.PublicThread
            ) {
                return;
            }

            try {
                const post = await Post.findByPk(newMessage.id);
                if (!post) {
                    return;
                }

                const fullMessage = newMessage as Message;
                const postData = await messageToPost(fullMessage);
                const sequelize = useSequelize();

                await sequelize.transaction(async (t) => {
                    post.content = postData.content ?? "";
                    await post.save({transaction: t});

                    if (postData.media.length > 0) {
                        await Media.bulkCreate(postData.media, {
                            updateOnDuplicate: [
                                "name", "description", "contentType", "size",
                                "url", "proxyUrl", "height", "width",
                                "ephemeral", "duration", "waveform",
                            ],
                            transaction: t,
                        });
                    }

                    // Replace post-media links to reflect added/removed attachments or embeds
                    await PostMedia.destroy({
                        where: {postId: post.id},
                        transaction: t,
                    });

                    if (postData.media.length > 0) {
                        const seenMediumIds = new Set<string>();
                        const links: {postId: string; mediumId: string}[] = [];
                        for (const m of postData.media) {
                            if (!seenMediumIds.has(m.id)) {
                                seenMediumIds.add(m.id);
                                links.push({postId: post.id, mediumId: m.id});
                            }
                        }
                        await PostMedia.bulkCreate(links, {
                            ignoreDuplicates: true,
                            transaction: t,
                        });
                    }
                });

                await Member.syncMetadata(fullMessage, fullMessage.member);

                void emitWebhookEvent("message.updated", {
                    id: post.id,
                    discussionId: post.discussionId,
                    data: {content: post.content},
                });
            } catch (error) {
                console.error("Failed to handle messageUpdate:", error);
            }
        },
    );
};

