import {readFileSync} from "node:fs";

import {
    ToolLoopAgent,
    stepCountIs,
    type ModelMessage,
    type ToolSet,
} from "ai";
import {createOpenAICompatible} from "@ai-sdk/openai-compatible";

import {get, getFallback, getMust} from "../config.ts";
import {toPromptWithContext} from "../utils/text.ts";
import Soul from "../models/soul.ts";
import {
    buildToolSet,
    filterWebTools,
    stripReasoningContentFromMessages,
    webExcludedTools,
} from "./helpers.ts";

export {
    buildToolSet,
    filterWebTools,
    stripReasoningContentFromMessages,
    webExcludedTools,
};

import {
    createCurrentTimeTool,
    createDiscordGetGuilds,
    createDiscordGetTextChannels,
    createDiscordGetMessages,
    createDiscordSendMessages,
    createDiscordChannelSearch,
    createSoulReadTool,
    createSoulWriteTool,
    createSoulAppendTool,
    createSoulFindTool,
    createSoulReplaceTool,
    createSoulClearTool,
    createBrowserSearchTool,
    createBrowserExtractTool,
    createOpenWeatherMapTool,
    createCodeExecutionTool,
    createKnowledgeRetrievalTool,
    createDiscussionGetHotTopics,
    createDiscussionSearchTool,
    createDiscussionGetDetailTool,
    createDiscussionListBoardsTool,
} from "./tools/index.ts";

// Define the system prompt with a clear and authoritative persona for the agent
const systemPrompt = readFileSync("settings.txt", "utf-8").trim();

// Track per-channel in-memory conversation history and turn counts
const MAX_TURNS_PER_EPOCH = 30;
const threadMessages = new Map<string, ModelMessage[]>();
const threadTurnCounts = new Map<string, number>();

/**
 * Reset the in-memory conversation history for a channel or thread.
 * @param channelId - Discord channel ID or web chat session key.
 */
export function resetConversation(channelId: string): void {
    threadMessages.delete(channelId);
    threadTurnCounts.set(channelId, 0);
}

/**
 * Read the current in-memory message history for a channel (for testing/inspection).
 * @param channelId - Discord channel ID or web chat session key.
 * @returns Stored message array for the channel.
 */
export function getConversationHistory(channelId: string): ModelMessage[] {
    return threadMessages.get(channelId) ?? [];
}

// Get model and provider settings from config
const modelName = getFallback("AGENT_MODEL", "openai/gpt-oss-120b");
const maxSteps = Number(get("AGENT_MAX_STEPS")) || 10;

// Initialize the OpenAI-compatible provider
const provider = createOpenAICompatible({
    name: "openai-compatible",
    baseURL: get("OPENAI_BASE_URL") || "https://api.openai.com/v1",
    apiKey: get("OPENAI_API_KEY"),
    transformRequestBody: stripReasoningContentFromMessages,
});

const model = provider(modelName);

// Define tools for agent capabilities
const tools: ToolSet = buildToolSet({
    current_time: createCurrentTimeTool(),
    discord_get_guilds: createDiscordGetGuilds(),
    discord_get_text_channels: createDiscordGetTextChannels(),
    discord_get_messages: createDiscordGetMessages(),
    discord_send_messages: createDiscordSendMessages(),
    discord_channel_search: createDiscordChannelSearch(),
    soul_read: createSoulReadTool(),
    soul_write: createSoulWriteTool(),
    soul_append: createSoulAppendTool(),
    soul_find: createSoulFindTool(),
    soul_replace: createSoulReplaceTool(),
    soul_clear: createSoulClearTool(),
    browser_search: createBrowserSearchTool(get("TAVILY_API_KEY")),
    browser_extract: createBrowserExtractTool(get("TAVILY_API_KEY")),
    open_weather: createOpenWeatherMapTool(get("OPENWEATHER_API_KEY")),
    code_execution: createCodeExecutionTool(),
    retrieve_knowledge: createKnowledgeRetrievalTool(),
    discussion_get_hot_topics: createDiscussionGetHotTopics(),
    discussion_search: createDiscussionSearchTool(),
    discussion_get_detail: createDiscussionGetDetailTool(),
    discussion_list_boards: createDiscussionListBoardsTool(),
});

// Create the production-ready ReAct agent using Vercel AI SDK ToolLoopAgent
export const agent = new ToolLoopAgent({
    model,
    instructions: systemPrompt,
    tools,
    stopWhen: stepCountIs(maxSteps),
});

// Restricted agent instance for the anonymous web chat channel.
export const webChatAgent = new ToolLoopAgent({
    model,
    instructions: systemPrompt,
    tools: filterWebTools(tools),
    stopWhen: stepCountIs(maxSteps),
});

/**
 * Chat context interface for user and channel details.
 */
export interface ChatContext {
    channelId: string;
    channelName?: string;
    channelType?: string;
    channelLocale?: string;
    guildId?: string;
    userId?: string;
    displayName?: string;
    localeCode?: string;
    authorUsername?: string;
    referMessageId?: string;
    referencedMessageAuthorName?: string;
    referencedMessageContent?: string;
    threadName?: string;
    threadTags?: string;
    attachmentsSummary?: string;
    [key: string]: unknown;
}

/**
 * Read the current persona content from the database.
 * @returns The soul content.
 */
async function readSoul(): Promise<string> {
    try {
        const soulId = getMust("SOUL_ID");
        const soul = await Soul.findByPk(soulId);
        return soul?.content || "(empty)";
    } catch (error) {
        console.error("Failed to read soul:", error);
        return "(unavailable)";
    }
}

/**
 * Unified interface to chat with the AI persona.
 * @param context - The channel and user context.
 * @param textPrompt - The user prompt text.
 * @returns The AI generated response text.
 */
export async function chatWithAI(
    context: ChatContext,
    textPrompt: string,
): Promise<string> {
    const turns = threadTurnCounts.get(context.channelId) ?? 0;
    if (turns >= MAX_TURNS_PER_EPOCH) {
        resetConversation(context.channelId);
    }
    threadTurnCounts.set(context.channelId, (threadTurnCounts.get(context.channelId) ?? 0) + 1);

    const soulContent = await readSoul();

    const promptContext: Record<string, string> = {
        yourSoul: soulContent,
        guildId: context.guildId || "(none)",
        channelId: context.channelId,
        channelLocale: context.channelLocale || context.localeCode || "zh-TW",
        authorId: context.userId || "(none)",
        authorName: context.displayName || context.authorUsername || "Anonymous",
        authorUsername: context.authorUsername || context.displayName || "Anonymous",
        referMessageId: context.referMessageId || "(none)",
    };

    if (context.channelName) {
        promptContext.channelName = context.channelName;
    }
    if (context.threadName) {
        promptContext.threadName = context.threadName;
    }
    if (context.threadTags) {
        promptContext.threadTags = context.threadTags;
    }
    if (context.attachmentsSummary) {
        promptContext.attachmentsSummary = context.attachmentsSummary;
    }
    if (context.referencedMessageAuthorName && context.referencedMessageContent) {
        promptContext.referencedMessageAuthorName = context.referencedMessageAuthorName;
        promptContext.referencedMessageContent = context.referencedMessageContent;
    }

    const promptWithContext = toPromptWithContext(textPrompt, promptContext);
    const userMessage: ModelMessage = {role: "user", content: promptWithContext};
    const history = threadMessages.get(context.channelId) ?? [];

    // Select the agent instance by channel type: the anonymous web chat
    // runs the restricted instance without Discord and persona tools.
    const activeAgent = context.channelType === "chat" ? webChatAgent : agent;

    const streamResult = await activeAgent.stream({
        messages: [...history, userMessage],
    });
    const [rawText, response] = await Promise.all([
        streamResult.text,
        streamResult.response,
    ]);

    threadMessages.set(context.channelId, [
        ...history,
        userMessage,
        ...response.messages,
    ]);

    const responseText = rawText.trim();
    return responseText || "抱歉，我暫時無法回應你的訊息。";
}
