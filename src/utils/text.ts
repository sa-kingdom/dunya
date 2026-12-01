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

export interface MarkdownSegment {
    type: "text" | "code";
    content: string;
}

/**
 * Parse markdown content into alternating text and fenced code block segments.
 * @param content - The raw markdown content.
 * @returns Array of parsed segments.
 */
export function parseMarkdown(content: string): MarkdownSegment[] {
    const segments: MarkdownSegment[] = [];
    const lines = content.split("\n");
    let currentLines: string[] = [];
    let inCodeBlock = false;
    let codeBlockTicks = "";

    for (const line of lines) {
        if (!inCodeBlock) {
            const match = line.match(/^(\s*)(`{3,})([^`]*)$/);
            if (match) {
                if (currentLines.length > 0) {
                    segments.push({type: "text", content: currentLines.join("\n")});
                    currentLines = [];
                }
                inCodeBlock = true;
                codeBlockTicks = match[2] ?? "";
                currentLines.push(line);
            } else {
                currentLines.push(line);
            }
        } else {
            const match = line.match(/^(\s*)(`{3,})\s*$/);
            if (match && (match[2] ?? "").length >= codeBlockTicks.length) {
                currentLines.push(line);
                segments.push({type: "code", content: currentLines.join("\n")});
                currentLines = [];
                inCodeBlock = false;
                codeBlockTicks = "";
            } else {
                currentLines.push(line);
            }
        }
    }

    if (currentLines.length > 0) {
        segments.push({
            type: inCodeBlock ? "code" : "text",
            content: currentLines.join("\n"),
        });
    }

    return segments;
}

/**
 * Slice a single fenced code block into smaller chunks line-by-line while
 * preserving its opening and closing fences.
 * @param codeBlock - The fenced code block content.
 * @param maxLength - Maximum character length allowed per chunk.
 * @returns Array of sliced code block chunks.
 */
function sliceCodeBlock(codeBlock: string, maxLength: number): string[] {
    const lines = codeBlock.split("\n");
    if (lines.length <= 2) {
        return sliceContent(codeBlock, maxLength);
    }

    const opening = lines[0] ?? "```";
    const closing = lines[lines.length - 1] ?? "```";
    const wrapLen = opening.length + 1 + closing.length + 1;

    if (wrapLen >= maxLength) {
        return sliceContent(codeBlock, maxLength);
    }

    const innerMaxLength = maxLength - wrapLen;
    const bodyLines = lines.slice(1, -1);
    const chunks: string[] = [];
    let currentBody: string[] = [];
    let currentBodyLen = 0;

    const flushBody = () => {
        if (currentBody.length === 0) return;
        chunks.push(`${opening}\n${currentBody.join("\n")}\n${closing}`);
        currentBody = [];
        currentBodyLen = 0;
    };

    for (const line of bodyLines) {
        if (line.length > innerMaxLength) {
            flushBody();
            for (let i = 0; i < line.length; i += innerMaxLength) {
                const part = line.slice(i, i + innerMaxLength);
                chunks.push(`${opening}\n${part}\n${closing}`);
            }
            continue;
        }

        const delimiterLen = currentBody.length > 0 ? 1 : 0;
        if (currentBodyLen + delimiterLen + line.length > innerMaxLength) {
            flushBody();
        }

        currentBody.push(line);
        currentBodyLen += (currentBody.length > 1 ? 1 : 0) + line.length;
    }

    flushBody();
    return chunks;
}

/**
 * Group markdown atoms into chunks such that each chunk is at most `maxLength`.
 * @param atoms - Parsed text paragraphs and code block atoms.
 * @param maxLength - Maximum character length per chunk.
 * @returns Array of grouped message chunks.
 */
function groupAtoms(atoms: MarkdownSegment[], maxLength: number): string[] {
    const chunks: string[] = [];
    let currentChunk: MarkdownSegment[] = [];
    let currentLen = 0;

    const flush = () => {
        if (currentChunk.length === 0) return;
        chunks.push(currentChunk.map((item) => item.content).join("\n\n"));
        currentChunk = [];
        currentLen = 0;
    };

    for (const atom of atoms) {
        const atomLen = atom.content.length;

        if (atomLen > maxLength) {
            flush();
            if (atom.type === "code") {
                chunks.push(...sliceCodeBlock(atom.content, maxLength));
            } else {
                chunks.push(...sliceContent(atom.content, maxLength));
            }
            continue;
        }

        const delimiterLen = currentChunk.length > 0 ? 2 : 0;
        if (currentLen + delimiterLen + atomLen > maxLength) {
            flush();
        }

        currentChunk.push(atom);
        currentLen += (currentChunk.length > 1 ? 2 : 0) + atomLen;
    }

    flush();
    return chunks;
}

/**
 * Split content into at most `limit` message chunks suitable for chat platforms.
 *
 * Priority:
 *  1. If content exceeds `maxLength`, group atoms up to `maxLength` while keeping
 *     code blocks intact (slicing oversized code blocks line-by-line with fences).
 *  2. Otherwise, split by double newlines (`\n\n`) while keeping code blocks intact.
 *
 * When raw chunks exceed `limit`, they are distributed evenly across `limit` groups.
 * @param content - The message content to split.
 * @param maxLength - Maximum character length per message allowed by the platform.
 * @param limit - Maximum number of messages allowed per send (use Infinity for no cap).
 * @returns Array of message strings, each <= maxLength.
 */
export function buildMessageChunks(
    content: string,
    maxLength: number,
    limit: number = Infinity,
): string[] {
    if (maxLength <= 0 || !content || !content.trim()) {
        return [];
    }

    const segments = parseMarkdown(content);
    const atoms: MarkdownSegment[] = [];

    for (const seg of segments) {
        if (seg.type === "code") {
            atoms.push(seg);
        } else {
            const parts = seg.content.split("\n\n");
            for (const part of parts) {
                const trimmed = part.trim();
                if (trimmed) {
                    atoms.push({type: "text", content: trimmed});
                }
            }
        }
    }

    let raw: string[];
    if (content.length > maxLength) {
        raw = groupAtoms(atoms, maxLength);
    } else {
        raw = atoms.map((a) => a.content);
        if (raw.length === 0) {
            const trimmed = content.trim();
            if (trimmed) {
                raw = [trimmed];
            }
        }
    }

    if (raw.length <= limit) {
        return raw;
    }

    const groups: string[] = [];
    const baseSize = Math.floor(raw.length / limit);
    const extra = raw.length % limit;
    let index = 0;

    for (let i = 0; i < limit; i++) {
        const groupSize = i < extra ? baseSize + 1 : baseSize;
        const groupChunks = raw.slice(index, index + groupSize);
        groups.push(groupChunks.join("\n\n"));
        index += groupSize;
    }

    return groups;
}

export interface RecentChannelMessageItem {
    authorName: string;
    isSelf?: boolean;
    content: string;
    timestampMs: number;
    attachments?: string[];
}

export interface DiscordMessageLink {
    guildId: string;
    channelId: string;
    messageId: string;
}

const DISCORD_MESSAGE_LINK_REGEX =
    /https?:\/\/(?:[a-zA-Z0-9-]+\.)?discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d+)\/(\d+)/gi;
const MAX_SINGLE_CONTEXT_MESSAGE_CHARS = 300;

/**
 * Format recent channel messages chronologically within a character budget,
 * prioritizing the newest messages so the model has accurate room context.
 * @param items - Recent channel messages (any order; sorted ascending internally).
 * @param maxChars - Total character budget for the formatted block.
 * @returns Formatted multi-line context string, or empty string when none.
 */
export function formatRecentChannelMessages(
    items: RecentChannelMessageItem[],
    maxChars: number = 3000,
): string {
    if (items.length === 0 || maxChars <= 0) {
        return "";
    }

    const sorted = [...items].sort((a, b) => a.timestampMs - b.timestampMs);
    const formattedLines: string[] = [];

    for (const item of sorted) {
        const cleanBody = item.content.replace(/\s+/g, " ").trim();
        const truncatedBody = cleanBody.length > MAX_SINGLE_CONTEXT_MESSAGE_CHARS ?
            `${cleanBody.slice(0, MAX_SINGLE_CONTEXT_MESSAGE_CHARS)}...` :
            cleanBody;
        const attachmentNote = item.attachments && item.attachments.length > 0 ?
            ` [attachments: ${item.attachments.join(", ")}]` :
            "";
        if (!truncatedBody && !attachmentNote) {
            continue;
        }
        const timeStr = new Date(item.timestampMs).toISOString().slice(11, 16);
        const selfTag = item.isSelf ? " (you)" : "";
        formattedLines.push(
            `[${timeStr}] ${item.authorName}${selfTag}: ${truncatedBody}${attachmentNote}`.trim(),
        );
    }

    if (formattedLines.length === 0) {
        return "";
    }

    // Keep as many newest lines as fit inside maxChars
    const kept: string[] = [];
    let usedChars = 0;
    for (let i = formattedLines.length - 1; i >= 0; i--) {
        const line = formattedLines[i];
        const needed = line.length + (kept.length > 0 ? 1 : 0);
        if (usedChars + needed > maxChars) {
            break;
        }
        kept.push(line);
        usedChars += needed;
    }

    return kept.reverse().join("\n");
}

/**
 * Extract deduplicated Discord message links from message text.
 * @param content - Raw message text.
 * @param maxLinks - Maximum number of unique links to return.
 * @returns Array of parsed Discord message link coordinates.
 */
export function extractDiscordMessageLinks(
    content: string,
    maxLinks: number = 3,
): DiscordMessageLink[] {
    if (!content || maxLinks <= 0) {
        return [];
    }

    const results: DiscordMessageLink[] = [];
    const seen = new Set<string>();
    const regex = new RegExp(DISCORD_MESSAGE_LINK_REGEX.source, "gi");

    for (const match of content.matchAll(regex)) {
        const [, linkGuildId, linkChannelId, linkMessageId] = match;
        if (!linkGuildId || !linkChannelId || !linkMessageId) continue;
        const key = `${linkGuildId}:${linkChannelId}:${linkMessageId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
            guildId: linkGuildId,
            channelId: linkChannelId,
            messageId: linkMessageId,
        });
        if (results.length >= maxLinks) break;
    }

    return results;
}
