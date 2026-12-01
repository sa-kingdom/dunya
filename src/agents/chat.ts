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
    ConversationStore,
    filterWebTools,
    stripReasoningContentFromMessages,
    webExcludedTools,
} from "./helpers.ts";

export {
    buildToolSet,
    ConversationStore,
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

// Track per-channel in-memory conversation history with TTL, LRU, and sliding window
const EMPTY_RESPONSE_FALLBACK = "我剛剛走神了一下，你再說一次看看";
const conversationStore = new ConversationStore({
    maxChannels: Number(get("AGENT_MAX_CHANNELS")) || 500,
    ttlMs: Number(get("AGENT_CONVERSATION_TTL_MS")) || 6 * 60 * 60 * 1000,
    maxTurns: Number(get("AGENT_MAX_TURNS")) || 30,
    maxMessages: Number(get("AGENT_MAX_MESSAGES")) || 60,
});

/**
 * Reset the in-memory conversation history for a channel or thread.
 * @param channelId - Discord channel ID or web chat session key.
 */
export function resetConversation(channelId: string): void {
    conversationStore.reset(channelId);
}

/**
 * Read the current in-memory message history for a channel (for testing/inspection).
 * @param channelId - Discord channel ID or web chat session key.
 * @returns Stored message array for the channel.
 */
export function getConversationHistory(channelId: string): ModelMessage[] {
    return conversationStore.getHistory(channelId);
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
    recentMessages?: string;
    linkedMessages?: string;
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
 * Build prompt context, select the appropriate agent instance, and snapshot
 * conversation history for a single chat turn.
 * @param context - The channel and user context.
 * @param textPrompt - The user prompt text.
 * @returns Prepared agent, user message, and prior history.
 */
async function prepareChatTurn(
    context: ChatContext,
    textPrompt: string,
): Promise<{
    activeAgent: typeof agent;
    history: ModelMessage[];
    userMessage: ModelMessage;
    storedUserMessage: ModelMessage;
}> {
    const history = conversationStore.prepareTurn(context.channelId);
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
    if (context.recentMessages) {
        promptContext.recentMessages = context.recentMessages;
    }
    if (context.linkedMessages) {
        promptContext.linkedMessages = context.linkedMessages;
    }
    if (context.referencedMessageAuthorName && context.referencedMessageContent) {
        promptContext.referencedMessageAuthorName = context.referencedMessageAuthorName;
        promptContext.referencedMessageContent = context.referencedMessageContent;
    }

    const promptWithContext = toPromptWithContext(textPrompt, promptContext);
    const userMessage: ModelMessage = {role: "user", content: promptWithContext};
    const storedUserMessage: ModelMessage = {role: "user", content: textPrompt};

    // Select the agent instance by channel type: the anonymous web chat
    // runs the restricted instance without Discord and persona tools.
    const activeAgent = context.channelType === "chat" ? webChatAgent : agent;

    return {activeAgent, history, userMessage, storedUserMessage};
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
    const {
        activeAgent,
        history,
        userMessage,
        storedUserMessage,
    } = await prepareChatTurn(context, textPrompt);

    const streamResult = await activeAgent.stream({
        messages: [...history, userMessage],
    });
    const [rawText, response] = await Promise.all([
        streamResult.text,
        streamResult.response,
    ]);

    conversationStore.commitTurn(context.channelId, [
        storedUserMessage,
        ...response.messages,
    ]);

    const responseText = rawText.trim();
    return responseText || EMPTY_RESPONSE_FALLBACK;
}

/**
 * Streaming interface to chat with the AI persona.
 * Yields incremental text deltas as they arrive and commits conversation
 * history once the stream completes cleanly.
 * @param context - The channel and user context.
 * @param textPrompt - The user prompt text.
 * @yields Incremental text delta strings.
 * @returns Final trimmed response text.
 */
export async function* chatWithAIStream(
    context: ChatContext,
    textPrompt: string,
): AsyncGenerator<string, string, void> {
    const {
        activeAgent,
        history,
        userMessage,
        storedUserMessage,
    } = await prepareChatTurn(context, textPrompt);

    const streamResult = await activeAgent.stream({
        messages: [...history, userMessage],
    });

    let accumulated = "";
    for await (const delta of streamResult.textStream) {
        if (delta) {
            accumulated += delta;
            yield delta;
        }
    }

    const response = await streamResult.response;
    conversationStore.commitTurn(context.channelId, [
        storedUserMessage,
        ...response.messages,
    ]);

    const finalText = accumulated.trim();
    return finalText || EMPTY_RESPONSE_FALLBACK;
}
