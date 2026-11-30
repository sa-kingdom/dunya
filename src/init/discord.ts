import {
    Client,
    Partials,
    GatewayIntentBits,
    ChannelType,
    PresenceUpdateStatus,
    ActivityType,
    Events,
    type AnyThreadChannel,
    type ForumChannel,
    type GuildMember,
    type Message,
    type User as DiscordUser,
} from "discord.js";
import {once} from "node:events";
import {getMust} from "../config.ts";
import {Op} from "sequelize";
import {useSequelize} from "./sequelize.ts";
import Discussion, {threadToDiscussion} from "../models/discussion.ts";
import Post, {messageToPost} from "../models/post.ts";
import PostMedia from "../models/postMedia.ts";
import User, {memberToUser, discordUserToUser} from "../models/user.ts";
import Member from "../models/member.ts";
import Media, {attachmentToMedia} from "../models/media.ts";
import {
    fetchAllArchivedThreads,
    fetchAllThreadMessages,
} from "../utils/discordPagination.ts";

export {Events} from "discord.js";
export {
    fetchAllArchivedThreads,
    fetchAllThreadMessages,
} from "../utils/discordPagination.ts";

const THREAD_FETCH_BATCH_SIZE = 5;

const client = new Client({
    partials: [
        Partials.Channel,
        Partials.Message,
        Partials.Reaction,
    ],
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.DirectMessageTyping,
        GatewayIntentBits.MessageContent,
    ],
    presence: {
        status: PresenceUpdateStatus.Idle,
        activities: [{
            type: ActivityType.Listening,
            name: "Radiant Heart",
        }],
    },
});

/**
 * Resolve User rows for a set of Discord messages, gracefully falling back to
 * standalone Discord User profiles when a member has left the guild.
 * @param guild - Target Discord guild.
 * @param messages - Synced Discord messages.
 * @param isForceRefresh - Whether to force refresh avatars and existing users.
 * @returns Array of User table payloads ready for bulk upsert.
 */
async function resolveUsersForMessages(
    guild: ForumChannel["guild"],
    messages: Message[],
    isForceRefresh: boolean,
): Promise<Awaited<ReturnType<typeof memberToUser>>[]> {
    const authorById = new Map<string, DiscordUser>();
    for (const msg of messages) {
        if (!authorById.has(msg.author.id)) {
            authorById.set(msg.author.id, msg.author);
        }
    }
    const remoteUserIds = Array.from(authorById.keys());
    if (remoteUserIds.length === 0) {
        return [];
    }

    let userIdsToFetch = remoteUserIds;
    if (!isForceRefresh) {
        const localUsers = await User.findAll({
            where: {id: {[Op.in]: remoteUserIds}},
            attributes: ["id"],
        });
        const localUserIds = new Set(localUsers.map((u) => u.id));
        userIdsToFetch = remoteUserIds.filter((id) => !localUserIds.has(id));
    }

    if (userIdsToFetch.length === 0) {
        return [];
    }

    const fetchedMembers = new Map<string, GuildMember>();
    try {
        const remoteMembers = await guild.members.fetch({user: userIdsToFetch});
        for (const [id, member] of remoteMembers) {
            fetchedMembers.set(id, member);
        }
    } catch (error) {
        console.warn("[sync] Bulk member fetch partially failed, falling back per user:", error);
    }

    const userPayloads = await Promise.all(userIdsToFetch.map(async (userId) => {
        const member = fetchedMembers.get(userId);
        if (member) {
            return memberToUser(member, isForceRefresh);
        }
        const fallbackUser = authorById.get(userId);
        if (fallbackUser) {
            return discordUserToUser(fallbackUser, isForceRefresh);
        }
        return null;
    }));

    return userPayloads.filter(
        (u): u is NonNullable<typeof u> => u !== null,
    );
}

/**
 * Sync a single forum thread and its messages into the database.
 * @param thread - Target forum thread.
 * @param isForceRefresh - When true, re-fetches all messages and media.
 * @returns Summary counts of synced posts and media.
 */
export async function syncSingleThread(
    thread: AnyThreadChannel,
    isForceRefresh: boolean = false,
): Promise<{threadId: string; syncedPosts: number; syncedMedia: number}> {
    const existing = isForceRefresh ? null : await Discussion.findByPk(thread.id);
    const messages = await fetchAllThreadMessages(
        thread,
        existing?.lastMessageId ?? null,
    );

    const discussionRow = threadToDiscussion(thread);
    const appendPosts = await Promise.all(
        messages.map((m) => messageToPost(m, isForceRefresh)),
    );
    const appendUsers = await resolveUsersForMessages(
        thread.guild,
        messages,
        isForceRefresh,
    );

    const mediaMap = new Map<string, Awaited<ReturnType<typeof attachmentToMedia>>>();
    const postMediaMap = new Map<string, {postId: string; mediumId: string}>();
    for (const post of appendPosts) {
        for (const m of post.media) {
            mediaMap.set(m.id, m);
            postMediaMap.set(`${post.id}:${m.id}`, {postId: post.id, mediumId: m.id});
        }
    }
    const allMedia = Array.from(mediaMap.values());
    const postMediaLinks = Array.from(postMediaMap.values());

    const sequelize = useSequelize();
    await sequelize.transaction(async (t: import("sequelize").Transaction) => {
        if (appendUsers.length > 0) {
            await User.bulkCreate(appendUsers, {
                updateOnDuplicate: ["username", "displayName", "avatarHash"],
                transaction: t,
            });
        }

        await Discussion.bulkCreate([discussionRow], {
            updateOnDuplicate: [
                "name", "lastMessageId", "messageCount", "memberCount", "tags",
            ],
            transaction: t,
        });

        if (allMedia.length > 0) {
            await Media.bulkCreate(allMedia, {
                updateOnDuplicate: [
                    "name", "description", "contentType", "size",
                    "url", "proxyUrl", "height", "width",
                    "ephemeral", "duration", "waveform",
                ],
                transaction: t,
            });
        }

        if (appendPosts.length > 0) {
            const postRows = appendPosts.map(({media: _m, ...rest}) => rest);
            await Post.bulkCreate(postRows, {
                updateOnDuplicate: ["content", "userId", "discussionId"],
                transaction: t,
            });
        }

        if (postMediaLinks.length > 0) {
            await PostMedia.bulkCreate(postMediaLinks, {
                ignoreDuplicates: true,
                transaction: t,
            });
        }
    });

    await Promise.allSettled(
        messages.map((m) => Member.syncMetadata(m, m.member)),
    );

    return {
        threadId: thread.id,
        syncedPosts: appendPosts.length,
        syncedMedia: allMedia.length,
    };
}

export const sync = async (
    isForceRefresh: boolean = false,
): Promise<{threadsProcessed: number; syncedPosts: number; syncedMedia: number}> => {
    const channelIdForum = getMust("DISCORD_CHANNEL_ID_FORUM");
    console.info("[sync] Starting synchronization...");

    const channel = await client.channels.fetch(channelIdForum);
    if (!channel || channel.type !== ChannelType.GuildForum) {
        throw new Error("Target channel is not a forum channel");
    }

    // Threads (active + all paginated archived threads)
    console.info("[sync] Fetching threads from Discord...");
    const channelThreadActivated = await channel.threads.fetchActive();
    const archivedThreads = await fetchAllArchivedThreads(channel);
    const threadMap = new Map<string, AnyThreadChannel>();
    for (const thread of channelThreadActivated.threads.values()) {
        threadMap.set(thread.id, thread);
    }
    for (const thread of archivedThreads) {
        threadMap.set(thread.id, thread);
    }
    const remoteThreads = Array.from(threadMap.values());
    const remoteThreadIds = remoteThreads.map(({id}) => id);
    console.info(`[sync] Found ${remoteThreads.length} threads on Discord.`);

    const localById = new Map<string, Discussion>();
    if (!isForceRefresh && remoteThreadIds.length > 0) {
        const localThreads = await Discussion.findAll({
            where: {id: {[Op.in]: remoteThreadIds}},
            attributes: ["id", "name", "lastMessageId", "messageCount", "memberCount", "tags"],
        });
        for (const t of localThreads) {
            localById.set(t.id, t);
        }
    }

    // Determine which threads need full/incremental message fetching or metadata updates
    const threadsToUpdateMetadata: AnyThreadChannel[] = [];
    const threadsToFetchMessages: {thread: AnyThreadChannel; afterId: string | null}[] = [];

    for (const thread of remoteThreads) {
        if (isForceRefresh) {
            threadsToUpdateMetadata.push(thread);
            threadsToFetchMessages.push({thread, afterId: null});
            continue;
        }
        const local = localById.get(thread.id);
        if (!local) {
            threadsToUpdateMetadata.push(thread);
            threadsToFetchMessages.push({thread, afterId: null});
            continue;
        }

        const remoteRow = threadToDiscussion(thread);
        const hasNewMessages = Boolean(
            thread.lastMessageId && thread.lastMessageId !== local.lastMessageId,
        );
        const tagsChanged =
            JSON.stringify(remoteRow.tags) !== JSON.stringify(local.tags ?? []);
        const metaChanged =
            remoteRow.name !== local.name ||
            remoteRow.messageCount !== local.messageCount ||
            remoteRow.memberCount !== local.memberCount ||
            tagsChanged;

        if (hasNewMessages) {
            threadsToUpdateMetadata.push(thread);
            threadsToFetchMessages.push({
                thread,
                afterId: local.lastMessageId ?? null,
            });
        } else if (metaChanged) {
            threadsToUpdateMetadata.push(thread);
        }
    }

    console.info(
        `[sync] Updating ${threadsToUpdateMetadata.length} thread(s), ` +
        `fetching messages for ${threadsToFetchMessages.length} thread(s).`,
    );

    const appendThreads = threadsToUpdateMetadata.map((t) => threadToDiscussion(t));

    // Fetch messages in controlled batches to respect Discord rate limits
    const fetchedMessages: Message[] = [];
    for (let i = 0; i < threadsToFetchMessages.length; i += THREAD_FETCH_BATCH_SIZE) {
        const batch = threadsToFetchMessages.slice(i, i + THREAD_FETCH_BATCH_SIZE);
        const batchResults = await Promise.all(
            batch.map(({thread, afterId}) => fetchAllThreadMessages(thread, afterId)),
        );
        for (const msgs of batchResults) {
            fetchedMessages.push(...msgs);
        }
    }

    const appendPosts = await Promise.all(
        fetchedMessages.map((m) => messageToPost(m, isForceRefresh)),
    );
    console.info(`[sync] Fetched ${appendPosts.length} posts.`);

    // Users (with departed-member fallback)
    console.info("[sync] Resolving users from Discord...");
    const appendUsers = await resolveUsersForMessages(
        channel.guild,
        fetchedMessages,
        isForceRefresh,
    );

    // Extract unique media across all posts
    const mediaMap = new Map<string, Awaited<ReturnType<typeof attachmentToMedia>>>();
    const postMediaMap = new Map<string, {postId: string; mediumId: string}>();
    for (const post of appendPosts) {
        for (const m of post.media) {
            mediaMap.set(m.id, m);
            postMediaMap.set(`${post.id}:${m.id}`, {postId: post.id, mediumId: m.id});
        }
    }
    const allMedia = Array.from(mediaMap.values());
    const postMediaLinks = Array.from(postMediaMap.values());

    // Layered bulk saves in a transaction
    const sequelize = useSequelize();
    await sequelize.transaction(async (t: import("sequelize").Transaction) => {
        if (appendUsers.length > 0) {
            console.info(`[sync] Saving ${appendUsers.length} users...`);
            await User.bulkCreate(appendUsers, {
                updateOnDuplicate: ["username", "displayName", "avatarHash"],
                transaction: t,
            });
        }

        if (appendThreads.length > 0) {
            console.info(`[sync] Saving ${appendThreads.length} discussions...`);
            await Discussion.bulkCreate(appendThreads, {
                updateOnDuplicate: [
                    "name", "lastMessageId", "messageCount", "memberCount", "tags",
                ],
                transaction: t,
            });
        }

        if (allMedia.length > 0) {
            console.info(`[sync] Saving ${allMedia.length} media records...`);
            await Media.bulkCreate(allMedia, {
                updateOnDuplicate: [
                    "name", "description", "contentType", "size",
                    "url", "proxyUrl", "height", "width",
                    "ephemeral", "duration", "waveform",
                ],
                transaction: t,
            });
        }

        if (appendPosts.length > 0) {
            console.info(`[sync] Saving ${appendPosts.length} posts...`);
            const postRows = appendPosts.map(({media: _m, ...rest}) => rest);
            await Post.bulkCreate(postRows, {
                updateOnDuplicate: ["content", "userId", "discussionId"],
                transaction: t,
            });
        }

        if (postMediaLinks.length > 0) {
            console.info(`[sync] Saving ${postMediaLinks.length} post-media links...`);
            await PostMedia.bulkCreate(postMediaLinks, {
                ignoreDuplicates: true,
                transaction: t,
            });
        }
    });

    await Promise.allSettled(
        fetchedMessages.map((m) => Member.syncMetadata(m, m.member)),
    );

    console.info("[sync] Synchronization completed ✓");
    return {
        threadsProcessed: threadsToUpdateMetadata.length,
        syncedPosts: appendPosts.length,
        syncedMedia: allMedia.length,
    };
};

export const initialize = async (
    isForceRefresh: boolean = false,
): Promise<void> => {
    const botToken = getMust("DISCORD_BOT_TOKEN");
    await client.login(botToken);
    await registerCommands();
    await sync(isForceRefresh);
};

/**
 * Register guild-scoped slash commands for the configured guild.
 */
const registerCommands = async (): Promise<void> => {
    if (!client.isReady()) {
        await once(client, Events.ClientReady);
    }
    const guildId = getMust("DISCORD_GUILD_ID");
    if (!client.application) {
        throw new Error("Client application is not available");
    }
    const {commands} = await import("../commands/index.ts");
    await client.application.commands.set(
        commands.map((cmd) => cmd.data),
        guildId,
    );
    console.info(
        `[commands] Registered ${commands.length} guild command(s) for ${guildId}.`,
    );
};

export const useClient = (): Client => client;
