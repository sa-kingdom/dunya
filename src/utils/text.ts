const FENCE_REGEX = /^(`{3,})([^\n]*)$/;

/**
 * Slice the message content into multiple snippets while keeping Markdown
 * fenced code blocks balanced across chunk boundaries.
 * @param content - The content to slice.
 * @param maxLength - The maximum length of each snippet.
 * @param separator - The separator to split the content.
 * @returns The sliced snippets.
 */
export function sliceContent(
    content: string,
    maxLength: number,
    separator: string = "\n",
): string[] {
    // Validation guards
    if (maxLength <= 0) return [];
    if (!content) return [];

    const snippets: string[] = [];
    let current = "";
    let activeFence: {marker: string; header: string} | null = null;

    const closingOverhead = (): number =>
        activeFence ? activeFence.marker.length + 1 : 0;

    // Helper: flush current buffer into snippets, closing any open code fence
    const flushCurrent = (reopenNext: boolean = false) => {
        if (!current.trim()) {
            current = "";
            return;
        }
        if (activeFence && reopenNext) {
            const closing = `\n${activeFence.marker}`;
            snippets.push(`${current.trimEnd()}${closing}`);
            current = `${activeFence.header}\n`;
        } else {
            snippets.push(current.trim());
            current = "";
        }
    };

    // Helper: split a very long single line into maxLength chunks
    const splitIntoChunks = (str: string) => {
        const effectiveMax = Math.max(
            maxLength - closingOverhead() - (activeFence ? activeFence.header.length + 1 : 0),
            1,
        );
        for (let i = 0; i < str.length; i += effectiveMax) {
            const part = str.slice(i, i + effectiveMax);
            const hasMore = i + effectiveMax < str.length;
            if (activeFence) {
                const prefix = current.endsWith(`${activeFence.header}\n`) ?
                    current :
                    `${activeFence.header}\n`;
                const body = `${prefix}${part}`;
                if (hasMore) {
                    snippets.push(`${body.trimEnd()}\n${activeFence.marker}`);
                    current = `${activeFence.header}\n`;
                } else {
                    current = body;
                }
            } else {
                const trimmed = part.trim();
                if (trimmed) snippets.push(trimmed);
            }
        }
    };

    // Track fence state transitions on a line
    const updateFenceState = (rawLine: string) => {
        const match = rawLine.trim().match(FENCE_REGEX);
        if (!match) return;
        const marker = match[1];
        if (!activeFence) {
            activeFence = {marker, header: rawLine.trim()};
        } else if (marker.length >= activeFence.marker.length && match[2].trim() === "") {
            activeFence = null;
        }
    };

    // Process source by lines to keep separator and fence awareness
    const lines = content.split(separator);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const isLast = i === lines.length - 1;
        const lineWithSep = isLast ? line : line + separator;
        const maxWithFence = Math.max(maxLength - closingOverhead(), 1);

        if (!current && lineWithSep.length > maxWithFence) {
            splitIntoChunks(lineWithSep);
            updateFenceState(line);
            continue;
        }

        if (!current || current.length + lineWithSep.length <= maxWithFence) {
            current = current ? current + lineWithSep : lineWithSep;
        } else {
            flushCurrent(Boolean(activeFence));
            const nextLimit = Math.max(maxLength - closingOverhead(), 1);
            if (current.length + lineWithSep.length <= nextLimit) {
                current = current ? current + lineWithSep : lineWithSep;
            } else {
                splitIntoChunks(lineWithSep);
            }
        }

        updateFenceState(line);
    }

    flushCurrent(false);
    return snippets;
}

/**
 * Composes a prompt by combining the given prompt with
 * additional context information. The context is serialized
 * as a JSON string and prefixed to the prompt,
 * separated by a special delimiter.
 * This allows the agent to have access to rich contextual
 * information when processing the prompt, enabling it to
 * generate more relevant and informed responses.
 * @param prompt - The original prompt to be enhanced with context
 * @param context - The additional context information to be included with the prompt
 * @returns A new prompt string that includes the context information
 * The context can include any relevant information
 * about the current interaction, such as the user's identity,
 * the conversation history, or any other metadata that might
 * be useful for the agent to know when generating a response.
 * By including this context in the prompt, the agent can
 * better understand the user's intent and provide more
 * accurate and personalized responses.
 */
export function toPromptWithContext(prompt: string, context: Record<string, string>): string {
    return JSON.stringify({
        context,
    }) + "\x1e\n\n" + prompt;
}

/**
 * Extract user-facing plain text from a LangChain AI message `content` field.
 * Handles both plain strings and structured multimodal/reasoning content block
 * arrays (e.g. `[{type: "thinking"}, {type: "text", text: "..."}]`), ignoring
 * non-text blocks such as `thinking` or `reasoning`.
 * @param content - Raw message content from a LangChain AIMessage.
 * @returns Extracted plain text string.
 */
export function extractTextFromMessageContent(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];
    for (const block of content) {
        if (typeof block === "string") {
            parts.push(block);
            continue;
        }
        if (!block || typeof block !== "object") {
            continue;
        }
        const record = block as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
            parts.push(record.text);
        } else if (!("type" in record) && typeof record.text === "string") {
            parts.push(record.text);
        }
    }
    return parts.join("");
}
