import {useSequelize} from "../init/sequelize.ts";
import {DataTypes, Model} from "sequelize";

const sequelize = useSequelize();

/**
 * ScheduledJob Model
 * Persistent background job that prompts the agent on a cron schedule
 * and sends the reply to a Discord channel.
 */
export default class ScheduledJob extends Model {
    declare id: string;
    declare name: string;
    declare channelId: string;
    declare prompt: string;
    declare cron: string;
    declare runOnce: boolean;
    declare enabled: boolean;
    declare lastRunAt: Date | null;
    declare lastError: string | null;
}

ScheduledJob.init({
    id: {
        type: DataTypes.STRING,
        primaryKey: true,
    },
    name: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: "",
    },
    channelId: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    prompt: {
        type: DataTypes.TEXT,
        allowNull: false,
    },
    cron: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    runOnce: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
    },
    enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
    },
    lastRunAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    lastError: {
        type: DataTypes.TEXT,
        allowNull: true,
    },
}, {
    sequelize,
    modelName: "scheduledJob",
    timestamps: true,
});
