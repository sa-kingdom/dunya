import {Events, ChannelType, Message, GuildMember, type AnyThreadChannel} from "discord.js";
import {useClient} from "../init/discord.ts";
import {chatWithAI, type ChatContext} from "../agents/chat.ts";
import {getMust} from "../config.ts";
import {buildMessageChunks} from "../utils/text.ts";
import Discussion, {threadToDiscussion, threadToTags} from "../models/discussion.ts";
import Media from "../models/media.ts";
import Post, {messageToPost} from "../models/post.ts";
import PostMedia from "../models/postMedia.ts";
import User, {memberToUser, discordUserToUser} from "../models/user.ts";
import Member from "../models/member.ts";
import {useSequelize} from "../init/sequelize.ts";
import {emitWebhookEvent} from "../init/webhook.ts";

const client = useClient();
const guildId = getMust("DISCORD_GUILD_ID");
const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");

const TYPING_INTERVAL_MS = 8_000;
const channelQueues = new Map<string, Promise<void>>();

/**
 * Run an async task while keeping the Discord typing indicator active.
 * @param channel - Discord channel supporting sendTyping.
 * @param task - Async operation to execute.
 * @returns Result of the async operation.
 */
async function withTypingIndicator<T>(
    channel: Message["channel"],
    task: () => Promise<T>,
): Promise<T> {
    if (!("sendTyping" in channel)) {
        return task();
    }
    await channel.sendTyping().catch(() => {});
    const timer = setInterval(() => {
        void channel.sendTyping().catch(() => {});
    }, TYPING_INTERVAL_MS);
    try {
        return await task();
    } finally {
        clearInterval(timer);
    }
}

/**
 * Serialize interactive AI replies per channel to preserve ordering and prevent
 * overlapping responses during rapid messages.
 * @param channelId - Target Discord channel ID.
 * @param task - Handler task to enqueue.
 */
function enqueueChannelReply(channelId: string, task: () => Promise<void>): Promise<void> {
    const previous = channelQueues.get(channelId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    channelQueues.set(channelId, next);
    void next.finally(() => {
        if (channelQueues.get(channelId) === next) {
            channelQueues.delete(channelId);
        }
    });
    return next;
}

async function syncMessage(message: Message): Promise<void> {
    try {
        if (
            !message.guild ||
            message.guild.id !== guildId ||
            message.channel.type !== ChannelType.PublicThread
        ) {
            return;
        }

        const thread = message.channel as AnyThreadChannel;
        if (thread.parentId !== channelIdForum) {
            return;
        }

        // Recover gracefully if MessageCreate arrives before ThreadCreate finishes
        let discussion = await Discussion.findByPk(thread.id);
        if (!discussion) {
            const [created] = await Discussion.upsert(threadToDiscussion(thread));
            discussion = created;
        }

        const authorMember: GuildMember | null = message.member ||
            await message.guild.members.fetch(message.author.id).catch(() => null);
        const authorUser = authorMember ?
            await memberToUser(authorMember) :
            await discordUserToUser(message.author);
        await User.upsert(authorUser);
        await Member.syncMetadata(message, authorMember);

        const postData = await messageToPost(message);
        const sequelize = useSequelize();
        await sequelize.transaction(async (t) => {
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

            const {media: _media, ...postRow} = postData;
            await Post.upsert(postRow, {transaction: t});

            if (postData.media.length > 0) {
                const seenMediumIds = new Set<string>();
                const postMediaLinks: {postId: string; mediumId: string}[] = [];
                for (const m of postData.media) {
                    if (!seenMediumIds.has(m.id)) {
                        seenMediumIds.add(m.id);
                        postMediaLinks.push({postId: message.id, mediumId: m.id});
                    }
                }
                await PostMedia.bulkCreate(postMediaLinks, {
                    ignoreDuplicates: true,
                    transaction: t,
                });
            }

            // Keep Discussion activity metadata up-to-date for feed ordering and counts
            const currentMessageCount = discussion?.messageCount ?? 0;
            const nextMessageCount = typeof thread.messageCount === "number" ?
                Math.max(thread.messageCount, currentMessageCount + 1) :
                currentMessageCount + 1;
            const nextMemberCount = typeof thread.memberCount === "number" ?
                thread.memberCount :
                (discussion?.memberCount ?? 0);
            await Discussion.update(
                {
                    lastMessageId: message.id,
                    messageCount: nextMessageCount,
                    memberCount: nextMemberCount,
                    updatedAt: new Date(message.createdTimestamp),
                },
                {
                    where: {id: thread.id},
                    transaction: t,
                },
            );
        });

        void emitWebhookEvent("message.created", {
            id: message.id,
            discussionId: message.channelId,
            data: {userId: message.author.id},
        });
    } catch (error) {
        console.error("Failed to sync message:", error);
    }
}

async function replyMessage(message: Message): Promise<void> {
    if (message.author.bot || message.guildId !== guildId || !client.user) {
        return;
    }

    const isMentioned = message.mentions.has(client.user);
    let referencedMessage: Message | null = null;
    if (message.reference) {
        try {
            referencedMessage = await message.fetchReference();
        } catch (error) {
            console.warn("Failed to fetch referenced message:", error);
        }
    }
    const isReplyingToBot = referencedMessage?.author.id === client.user.id;

    if (!isMentioned && !isReplyingToBot) {
        return;
    }

    const cleanContent = message.content
        .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
        .trim();
    const attachmentItems = Array.from(message.attachments.values()).map((att) =>
        `${att.name} (${att.contentType || "file"}, ${att.url})`,
    );

    if (!cleanContent && attachmentItems.length === 0) {
        return;
    }

    const effectivePrompt = cleanContent || "（使用者傳送了附件，沒有額外文字）";

    await enqueueChannelReply(message.channelId, async () => {
        const context: ChatContext = {
            guildId: message.guildId || "(none)",
            channelId: message.channelId,
            channelName: "name" in message.channel ? message.channel.name ?? undefined : undefined,
            channelLocale: message.guild?.preferredLocale || "zh-TW",
            userId: message.author.id,
            displayName:
                message.member?.nickname ||
                message.member?.displayName ||
                message.author.username,
            authorUsername: message.author.username,
            referMessageId: message.id,
        };

        if (message.channel.isThread()) {
            context.threadName = message.channel.name;
            const tags = threadToTags(message.channel);
            if (tags.length > 0) {
                context.threadTags = tags.map((t) => t.name).join(", ");
            }
        }

        if (attachmentItems.length > 0) {
            context.attachmentsSummary = attachmentItems.join("; ");
        }

        if (referencedMessage) {
            context.referencedMessageAuthorName =
                referencedMessage.member?.displayName || referencedMessage.author.username;
            context.referencedMessageContent = referencedMessage.content;
        }

        try {
            const responseText = await withTypingIndicator(
                message.channel,
                () => chatWithAI(context, effectivePrompt),
            );

            // Split content into chunks respecting Discord's message length limit
            const contentSlices = buildMessageChunks(responseText, 1900, Infinity);
            const firstSlice = contentSlices.shift() ?? "我剛剛走神了一下，你再問我一次看看";

            try {
                await message.reply({
                    content: firstSlice,
                    allowedMentions: {repliedUser: false},
                });
            } catch (replyError) {
                console.warn("[Discord] reply() failed, falling back to channel.send():", replyError);
                if ("send" in message.channel) {
                    await message.channel.send(firstSlice);
                }
            }

            if ("send" in message.channel) {
                for (const slice of contentSlices) {
                    await message.channel.send(slice);
                }
            }
        } catch (error) {
            console.error("Agent error:", error);
            try {
                await message.reply({
                    content: "這邊剛剛卡住了，你等一下再問我一次",
                    allowedMentions: {repliedUser: false},
                });
            } catch {
                if ("send" in message.channel) {
                    await message.channel.send("這邊剛剛卡住了，你等一下再問我一次").catch(() => {});
                }
            }
        }
    });
}

export default (): void => {
    client.on(Events.MessageCreate, async (message: Message) => {
        await Promise.allSettled([
            syncMessage(message),
            replyMessage(message),
        ]);
    });
};
