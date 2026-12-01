import {tool} from "ai";
import {z} from "zod";
import Soul from "../../models/soul.ts";
import {getMust} from "../../config.ts";

/**
 * Get the soul ID from configuration
 */
const getSoulId = () => getMust("SOUL_ID");

/**
 * Handle content limits (original: 300 characters)
 */
const limitContent = (content: string, limit = 300) => {
    if (content.length > limit) {
        return {
            content: content.substring(0, limit),
            truncated: true,
        };
    }
    return {content, truncated: false};
};

export function createSoulReadTool() {
    return tool({
        description: "Read your current soul (state, identity, and context).",
        inputSchema: z.object({}),
        execute: async () => {
            console.info("[tool] soul_read");
            const soulId = getSoulId();
            const soul = await Soul.findByPk(soulId);
            return soul?.content || "Your soul is currently empty.";
        },
    });
}

export function createSoulWriteTool() {
    return tool({
        description: "Overwrite your entire soul with new content. Note: Max 300 characters.",
        inputSchema: z.object({
            content: z.string().describe("The new content for your soul."),
        }),
        execute: async ({content}) => {
            console.info("[tool] soul_write");
            const soulId = getSoulId();
            const {content: finalContent, truncated} = limitContent(content);

            if (truncated) console.warn("[tool] soul_write: content truncated to 300 characters");

            await Soul.upsert({
                id: soulId,
                content: finalContent,
            });

            return `Soul updated successfully.${truncated ? " (Truncated to 300 characters)" : ""}`;
        },
    });
}

export function createSoulAppendTool() {
    return tool({
        description: "Append new information to your soul.",
        inputSchema: z.object({
            content: z.string().describe("The information to append to your soul."),
        }),
        execute: async ({content}) => {
            console.info("[tool] soul_append");
            const soulId = getSoulId();
            const soul = await Soul.findByPk(soulId);
            const originalContent = soul?.content || "";
            const newContent = originalContent + (originalContent ? "\n" : "") + content;
            const {content: finalContent, truncated} = limitContent(newContent);

            if (truncated) console.warn("[tool] soul_append: content truncated to 300 characters");

            await Soul.upsert({
                id: soulId,
                content: finalContent,
            });

            return `Content appended to soul successfully.${truncated ? " (Truncated to 300 characters)" : ""}`;
        },
    });
}

export function createSoulFindTool() {
    return tool({
        description: "Search for specific patterns in your soul using regex.",
        inputSchema: z.object({
            pattern: z.string().describe("The regex pattern to search for."),
        }),
        execute: async ({pattern}) => {
            console.info("[tool] soul_find");
            const soulId = getSoulId();
            const soul = await Soul.findByPk(soulId);
            if (!soul || !soul.content) return "No matches found.";

            try {
                const regex = new RegExp(pattern, "g");
                const matches = soul.content.match(regex);
                return matches && matches.length > 0 ? matches.join("\n") : "No matches found.";
            } catch (error) {
                console.error("[tool] soul_find error:", (error as Error).message);
                return `Invalid regex pattern: ${(error as Error).message}`;
            }
        },
    });
}

export function createSoulReplaceTool() {
    return tool({
        description: "Replace occurrences of a pattern in your soul.",
        inputSchema: z.object({
            pattern: z.string().describe("The regex pattern to find."),
            replacement: z.string().describe("The string to replace the pattern with."),
        }),
        execute: async ({pattern, replacement}) => {
            console.info("[tool] soul_replace");
            const soulId = getSoulId();
            const soul = await Soul.findByPk(soulId);
            if (!soul || !soul.content) return "Soul content replaced successfully. (No existing content to replace)";

            try {
                const regex = new RegExp(pattern, "g");
                const newContent = soul.content.replace(regex, replacement);
                const {content: finalContent, truncated} = limitContent(newContent);

                await Soul.upsert({
                    id: soulId,
                    content: finalContent,
                });

                return `Soul content replaced successfully.${truncated ? " (Truncated to 300 characters)" : ""}`;
            } catch (error) {
                console.error("[tool] soul_replace error:", (error as Error).message);
                return `Replacement failed: ${(error as Error).message}`;
            }
        },
    });
}

export function createSoulClearTool() {
    return tool({
        description: "Clear your entire soul. Use with extreme caution.",
        inputSchema: z.object({}),
        execute: async () => {
            console.info("[tool] soul_clear");
            const soulId = getSoulId();
            await Soul.destroy({where: {id: soulId}, force: true});
            return "Soul cleared successfully.";
        },
    });
}
