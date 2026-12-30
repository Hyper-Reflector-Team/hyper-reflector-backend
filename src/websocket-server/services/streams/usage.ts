// Counts the bandwidth streams use, so they can't eat the server's monthly allowance.
import { readFileSync, renameSync, writeFileSync } from 'fs';

import { STREAM_DAILY_GB, STREAM_MONTHLY_GB, STREAM_USAGE_FILE } from '../../config';

const GB = 1e9;
/** From here on, streams take fewer viewers. */
const NEARLY_USED = 0.8;

type Usage = { month: string; day: string; monthBytes: number; dayBytes: number };

let usage: Usage = load();

function load(): Usage {
    try {
        const saved = JSON.parse(readFileSync(STREAM_USAGE_FILE, 'utf8'));
        return {
            month: String(saved.month),
            day: String(saved.day),
            monthBytes: Number(saved.monthBytes) || 0,
            dayBytes: Number(saved.dayBytes) || 0,
        };
    } catch (error: any) {
        if (STREAM_USAGE_FILE && error.code !== 'ENOENT') console.error('Could not read the stream usage, counting from zero:', error);
        return { month: '', day: '', monthBytes: 0, dayBytes: 0 };
    }
}

function current(): Usage {
    const day = new Date().toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    if (usage.day !== day) {
        usage = { month, day, monthBytes: usage.month === month ? usage.monthBytes : 0, dayBytes: 0 };
    }
    return usage;
}

export function addUsage(bytes: number) {
    if (bytes <= 0) return;
    const now = current();
    now.monthBytes += bytes;
    now.dayBytes += bytes;
    if (!STREAM_USAGE_FILE) return;
    try {
        writeFileSync(`${STREAM_USAGE_FILE}.tmp`, JSON.stringify(now));
        renameSync(`${STREAM_USAGE_FILE}.tmp`, STREAM_USAGE_FILE);
    } catch (error) {
        console.error('Could not save the stream usage:', error);
    }
}

export const isBudgetSpent = () => current().monthBytes >= STREAM_MONTHLY_GB * GB || current().dayBytes >= STREAM_DAILY_GB * GB;

export const isBudgetNearlySpent = () => current().monthBytes >= STREAM_MONTHLY_GB * GB * NEARLY_USED;
