import {readFileSync, statSync} from "node:fs";

import {
    ToolLoopAgent,
    stepCountIs,
    type ModelMessage,
    type ToolSet,
} from "ai";
import {createOpenAICompatible} from "@ai-sdk/openai-compatible";

import {get, getFallback, getMust} from "../config.ts";
import {toPromptWithContext} from "../utils/text.ts";
import {toolContext} from "../utils/toolContext.ts";
import {buildSkillsPrompt, listSkills} from "../skills/manager.ts";
import {SessionQueue, SessionQueueFullError} from "../utils/sessionQueue.ts";
import Soul from "../models/soul.ts";
import {
    buildToolSet,
    classifyChatError,
    ConversationStore,
    estimateMessageTokens,
    estimateTokens,
    filterWebTools,
    formatStoredUserMessage,
    getInCharacterErrorFallback,
    pruneMessagesForBudget,
    stripReasoningContentFromMessages,
    webExcludedTools,
} from "./helpers.ts";

export {
    buildToolSet,
    classifyChatError,
    ConversationStore,
    estimateMessageTokens,
    estimateTokens,
    filterWebTools,
    formatStoredUserMessage,
    getInCharacterErrorFallback,
    pruneMessagesForBudget,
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
    createListSkillsTool,
    createReadSkillTool,
    createDiscussionGetHotTopics,
    createDiscussionSearchTool,
    createDiscussionGetDetailTool,
    createDiscussionListBoardsTool,
    createScheduleListJobsTool,
    createScheduleCreateJobTool,
    createScheduleUpdateJobTool,
    createScheduleDisableJobTool,
    createScheduleEnableJobTool,
    createScheduleDeleteJobTool,
} from "./tools/index.ts";

const SETTINGS_FILE_PATH = "settings.txt";
const EMPTY_RESPONSE_FALLBACK = "我剛剛走神了一下，你再說一次看看";
const CONVERGENCE_SYSTEM_NOTICE =
    "時間快到了，請不要再呼叫任何工具，直接根據目前掌握的資訊用原本的語氣給出精簡完整的回覆。";
const RETRY_BACKOFF_MS = 2000;

let cachedSystemPrompt = readFileSync(SETTINGS_FILE_PATH, "utf-8").trim();
let cachedSystemPromptMtime = -1;
try {
    cachedSystemPromptMtime = statSync(SETTINGS_FILE_PATH).mtimeMs;
} catch {
    // Keep initial prompt loaded above if stat fails
}

/**
 * Load system instructions from settings.txt, hot-reloading automatically
 * whenever the file modification timestamp changes.
 * @returns Current trimmed system prompt text.
 */
function loadSystemPrompt(): string {
    try {
        const mtime = statSync(SETTINGS_FILE_PATH).mtimeMs;
        if (mtime !== cachedSystemPromptMtime) {
            cachedSystemPrompt = readFileSync(SETTINGS_FILE_PATH, "utf-8").trim();
            cachedSystemPromptMtime = mtime;
        }
    } catch (error) {
        console.warn("[Chat] Failed to reload settings.txt; using cached prompt:", error);
    }
    return cachedSystemPrompt;
}

// Track per-channel in-memory conversation history with TTL, LRU, and sliding window
const conversationStore = new ConversationStore({
    maxChannels: Number(get("AGENT_MAX_CHANNELS")) || 500,
    ttlMs: Number(get("AGENT_CONVERSATION_TTL_MS")) || 6 * 60 * 60 * 1000,
    maxTurns: Number(get("AGENT_MAX_TURNS")) || 30,
    maxMessages: Number(get("AGENT_MAX_MESSAGES")) || 60,
});

// Serialize concurrent turns per channel to prevent history race conditions
const sessionQueue = new SessionQueue({
    maxPending: Number(get("AGENT_QUEUE_MAX_PENDING")) || 3,
});

// Token budget and deadline configuration
const contextLimit = Number(get("MODEL_CONTEXT_LIMIT")) || 131_072;
const maxOutputTokens = Number(get("MODEL_MAX_OUTPUT")) || 8_192;
const safetyMarginTokens = Number(get("MODEL_SAFETY_MARGIN")) || 8_192;
const defaultTokenBudget = Math.max(
    4_096,
    contextLimit - maxOutputTokens - safetyMarginTokens,
);
const defaultSoftDeadlineMs = Number(get("AGENT_SOFT_DEADLINE_MS")) || 45_000;
const defaultHardDeadlineMs = Number(get("AGENT_TIMEOUT_MS")) || 90_000;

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
    list_skills: createListSkillsTool(),
    read_skill: createReadSkillTool(),
    discussion_get_hot_topics: createDiscussionGetHotTopics(),
    discussion_search: createDiscussionSearchTool(),
    discussion_get_detail: createDiscussionGetDetailTool(),
    discussion_list_boards: createDiscussionListBoardsTool(),
    schedule_list_jobs: createScheduleListJobsTool(),
    schedule_create_job: createScheduleCreateJobTool(),
    schedule_update_job: createScheduleUpdateJobTool(),
    schedule_disable_job: createScheduleDisableJobTool(),
    schedule_enable_job: createScheduleEnableJobTool(),
    schedule_delete_job: createScheduleDeleteJobTool(),
});

const webTools: ToolSet = filterWebTools(tools);

// Exported agent instances for direct reference / compatibility
export const agent = new ToolLoopAgent({
    model,
    instructions: cachedSystemPrompt,
    tools,
    stopWhen: stepCountIs(maxSteps),
});

export const webChatAgent = new ToolLoopAgent({
    model,
    instructions: cachedSystemPrompt,
    tools: webTools,
    stopWhen: stepCountIs(maxSteps),
});

/**
 * Create a lightweight per-turn ToolLoopAgent bound to fresh instructions,
 * token-budget pruning, and soft-deadline convergence without sharing mutable
 * per-turn state across concurrent channels.
 * @param activeTools - ToolSet permitted for this channel.
 * @param instructions - Current system instructions.
 * @param tokenBudget - Token budget for prepareStep message pruning.
 * @param softDeadlineMs - Soft deadline duration in milliseconds.
 * @returns Configured ToolLoopAgent for this single turn.
 */
function createTurnAgent(
    activeTools: ToolSet,
    instructions: string,
    tokenBudget: number,
    softDeadlineMs: number,
): ToolLoopAgent {
    const softDeadlineAt = Date.now() + softDeadlineMs;
    let convergenceTriggered = false;

    return new ToolLoopAgent({
        model,
        instructions,
        tools: activeTools,
        stopWhen: stepCountIs(maxSteps),
        prepareStep: async ({messages, stepNumber}) => {
            const prunedMessages = pruneMessagesForBudget(messages, tokenBudget);
            if (Date.now() >= softDeadlineAt) {
                if (!convergenceTriggered) {
                    convergenceTriggered = true;
                    console.warn(
                        `[Chat] Soft deadline reached at step ${stepNumber}; forcing convergence`,
                    );
                }
                return {
                    messages: prunedMessages,
                    toolChoice: "none" as const,
                    system: `${instructions}\n\n${CONVERGENCE_SYSTEM_NOTICE}`,
                };
            }
            return {messages: prunedMessages};
        },
    });
}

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
 * Build prompt context, select the appropriate toolset, and snapshot
 * conversation history for a single chat turn.
 * @param context - The channel and user context.
 * @param textPrompt - The user prompt text.
 * @returns Prepared tools, instructions, history, and request/stored user messages.
 */
async function prepareChatTurn(
    context: ChatContext,
    textPrompt: string,
): Promise<{
    activeTools: ToolSet;
    instructions: string;
    history: ModelMessage[];
    userMessage: ModelMessage;
    storedUserMessage: ModelMessage;
}> {
    const history = conversationStore.prepareTurn(context.channelId);
    const baseInstructions = loadSystemPrompt();
    const skillsInstructions = buildSkillsPrompt(listSkills());
    const instructions = [baseInstructions, skillsInstructions]
        .filter(Boolean)
        .join("\n\n");
    const soulContent = await readSoul();

    const authorName = context.displayName || context.authorUsername || "Anonymous";
    const promptContext: Record<string, string> = {
        yourSoul: soulContent,
        guildId: context.guildId || "(none)",
        channelId: context.channelId,
        channelLocale: context.channelLocale || context.localeCode || "zh-TW",
        authorId: context.userId || "(none)",
        authorName,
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
    const storedUserMessage: ModelMessage = {
        role: "user",
        content: formatStoredUserMessage(textPrompt, {
            authorId: context.userId,
            authorName,
        }),
    };

    // Select the toolset by channel type: the anonymous web chat
    // runs the restricted toolset without Discord and persona tools.
    const activeTools = context.channelType === "chat" ? webTools : tools;

    return {activeTools, instructions, history, userMessage, storedUserMessage};
}

/**
 * Delay execution for a given duration.
 * @param ms - Delay in milliseconds.
 * @returns Promise resolved after ms milliseconds.
 */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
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
    try {
        return await sessionQueue.enqueue(context.channelId, async () => {
            const {
                activeTools,
                instructions,
                history,
                userMessage,
                storedUserMessage,
            } = await prepareChatTurn(context, textPrompt);

            const executeAttempt = async (tokenBudget: number): Promise<string> => {
                const turnAgent = createTurnAgent(
                    activeTools,
                    instructions,
                    tokenBudget,
                    defaultSoftDeadlineMs,
                );
                return toolContext.run({channelId: context.channelId}, async () => {
                    const streamResult = await turnAgent.stream({
                        messages: [...history, userMessage],
                        abortSignal: AbortSignal.timeout(defaultHardDeadlineMs),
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
                });
            };

            try {
                return await executeAttempt(defaultTokenBudget);
            } catch (error) {
                const kind = classifyChatError(error);
                console.error(`[Chat] Turn failed (${kind}):`, error);

                if (kind === "context_length") {
                    try {
                        console.warn("[Chat] Retrying with aggressive token budget pruning");
                        return await executeAttempt(Math.max(2_048, Math.floor(defaultTokenBudget * 0.5)));
                    } catch (retryError) {
                        console.error("[Chat] Context-length retry failed:", retryError);
                        return getInCharacterErrorFallback(classifyChatError(retryError));
                    }
                }

                if (kind === "rate_limit_or_server") {
                    try {
                        console.warn(`[Chat] Retrying after ${RETRY_BACKOFF_MS}ms backoff`);
                        await delay(RETRY_BACKOFF_MS);
                        return await executeAttempt(defaultTokenBudget);
                    } catch (retryError) {
                        console.error("[Chat] Backoff retry failed:", retryError);
                        return getInCharacterErrorFallback(classifyChatError(retryError));
                    }
                }

                return getInCharacterErrorFallback(kind);
            }
        });
    } catch (error) {
        if (error instanceof SessionQueueFullError) {
            console.warn(`[Chat] ${error.message}`);
            return getInCharacterErrorFallback("queue_full");
        }
        console.error("[Chat] Unexpected queue error:", error);
        return getInCharacterErrorFallback(classifyChatError(error));
    }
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
    let release: (() => void) | null = null;
    try {
        release = await sessionQueue.acquire(context.channelId);
    } catch (error) {
        const kind = classifyChatError(error);
        const fallback = getInCharacterErrorFallback(kind);
        console.warn(`[ChatStream] Failed to acquire session queue (${kind}):`, error);
        yield fallback;
        return fallback;
    }

    try {
        // Propagate the current channel to tools (e.g. scheduler defaults).
        // enterWith is used instead of run() because this is an async
        // generator whose body executes lazily during iteration.
        toolContext.enterWith({channelId: context.channelId});

        const {
            activeTools,
            instructions,
            history,
            userMessage,
            storedUserMessage,
        } = await prepareChatTurn(context, textPrompt);

        let tokenBudget = defaultTokenBudget;
        let retried = false;

        while (true) {
            let accumulated = "";
            try {
                const turnAgent = createTurnAgent(
                    activeTools,
                    instructions,
                    tokenBudget,
                    defaultSoftDeadlineMs,
                );
                const streamResult = await turnAgent.stream({
                    messages: [...history, userMessage],
                    abortSignal: AbortSignal.timeout(defaultHardDeadlineMs),
                });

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
            } catch (error) {
                const kind = classifyChatError(error);
                console.error(`[ChatStream] Turn failed (${kind}):`, error);

                // Only attempt self-healing retry if nothing has been streamed to the caller yet
                if (accumulated.length === 0 && !retried) {
                    if (kind === "context_length") {
                        retried = true;
                        tokenBudget = Math.max(2_048, Math.floor(defaultTokenBudget * 0.5));
                        console.warn("[ChatStream] Retrying with aggressive token budget pruning");
                        continue;
                    }
                    if (kind === "rate_limit_or_server") {
                        retried = true;
                        console.warn(`[ChatStream] Retrying after ${RETRY_BACKOFF_MS}ms backoff`);
                        await delay(RETRY_BACKOFF_MS);
                        continue;
                    }
                }

                if (accumulated.trim()) {
                    return accumulated.trim();
                }

                const fallback = getInCharacterErrorFallback(kind);
                yield fallback;
                return fallback;
            }
        }
    } finally {
        release();
    }
}
