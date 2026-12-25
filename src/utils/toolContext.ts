import {AsyncLocalStorage} from "node:async_hooks";

/**
 * Per-turn tool context, propagated via AsyncLocalStorage so tools can
 * default to the channel the current conversation is happening in.
 */
export interface ToolContext {
    channelId: string;
}

export const toolContext = new AsyncLocalStorage<ToolContext>();

/**
 * Read the current channel ID from the active tool context, if any.
 * @returns Current channel ID or null when called outside a chat turn.
 */
export function getCurrentChannelId(): string | null {
    return toolContext.getStore()?.channelId ?? null;
}
