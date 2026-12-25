import {tool} from "ai";
import {z} from "zod";
import {listSkills, readSkillFile} from "../../skills/manager.ts";

/**
 * Tool for listing all discovered local skills with metadata and availability status.
 */
export function createListSkillsTool(baseDir = "./skills") {
    return tool({
        description:
            "List all available local skills, including their name, version, description, " +
            "always flag, and availability status.",
        inputSchema: z.object({}),
        execute: async () => {
            console.info("[tool] list_skills");
            const loaded = listSkills(baseDir);
            if (loaded.length === 0) {
                return "No skills found.";
            }

            const lines = loaded.map((sk) => {
                const status = sk.available ?
                    "available" :
                    `unavailable (missing: ${sk.missingDeps.join(", ")})`;
                return `- ${sk.name} (v${sk.version}): ${sk.description || sk.name} ` +
                    `[always=${sk.always}, ${status}]`;
            });
            return lines.join("\n");
        },
    });
}

/**
 * Tool for reading a skill's SKILL.md (default) or a relative resource file
 * inside that skill directory.
 */
export function createReadSkillTool(baseDir = "./skills") {
    return tool({
        description:
            "Read the full instructions (SKILL.md) or a specific resource file from an " +
            "available local skill by name. Use this when a skill listed in " +
            "<available_skills> matches the user's request.",
        inputSchema: z.object({
            skillName: z.string().min(1).describe("The exact name of the skill to read."),
            fileName: z
                .string()
                .optional()
                .describe("Relative file path inside the skill directory (defaults to 'SKILL.md')."),
        }),
        execute: async ({skillName, fileName}) => {
            console.info("[tool] read_skill", {skillName, fileName});
            const result = readSkillFile(skillName, fileName ?? "SKILL.md", baseDir);
            if (!result.ok) {
                return `Failed to read skill: ${result.error}`;
            }
            return result.content;
        },
    });
}
