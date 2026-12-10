import { t } from './i18n';
import fs from 'fs';
import path from 'path';
import type { Action, Plan } from './types';

const preferenceFile = path.resolve(__dirname, '../.cache/operation-warnings.json');
const legacyFile = path.resolve(__dirname, '../.cache/update-warnings.json');
const updateConfirmationsFile = path.resolve(__dirname, '../.cache/update-confirmations.json');
type Preferences = Partial<Record<Action, string[]>>;

function readPreferences(filename: string): Preferences {
    try {
        const value: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('misc.warnings.invalidFormat'));
        const result: Preferences = {};
        for (const [action, warnings] of Object.entries(value)) {
            if (!Array.isArray(warnings) || !warnings.every(text => typeof text === 'string')) throw new Error(t('misc.warnings.invalidContent'));
            Object.defineProperty(result, action, { value: warnings, enumerable: true, writable: true, configurable: true });
        }
        return result;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(t('misc.warnings.cannotReadRead'), error);
        return {};
    }
}

// A note with a stable id is remembered by '#' + id, so rewording it keeps it read; others by their text.
const KEY = '#';
export function warningMemory(plan: Pick<Plan, 'warningKeys'>, text: string): string {
    const key = plan.warningKeys && Object.prototype.hasOwnProperty.call(plan.warningKeys, text) ? plan.warningKeys[text] : undefined;
    return typeof key === 'string' && key ? KEY + key : text;
}

export function groupPlanWarnings(plan: Pick<Plan, 'warnings' | 'generalWarnings' | 'warningKeys'>, acknowledged: readonly string[]) {
    const general = new Set(plan.generalWarnings || []), seen = new Set(acknowledged);
    const read = (text: string) => seen.has(text) || seen.has(warningMemory(plan, text));
    return {
        general: plan.warnings.filter(text => general.has(text)),
        known: plan.warnings.filter(text => general.has(text) && read(text)),
        fresh: plan.warnings.filter(text => !general.has(text) || !read(text)),
    };
}

export function canRepeatUpdate(action: Action, plan: Plan, confirmed: boolean, acknowledged: readonly string[], now = Date.now()): boolean {
    return action === 'updateAll' && !!plan.repeatConfirmationKey && confirmed && plan.expiresAt > now
        && !plan.paths.length && !plan.patch && !!plan.generalWarnings?.length
        && groupPlanWarnings(plan, acknowledged).fresh.length === 0;
}

/** Whether a project update plan covers exactly these repositories (ids before ' · ' in plan.repositories), in order. */
export function sameUpdateScope(plan: Pick<Plan, 'repositories'>, ids: readonly string[]): boolean {
    const current = (plan.repositories || []).map(line => line.split(' · ')[0]);
    return current.length === ids.length && current.every((id, index) => id === ids[index]);
}

export class WarningPreferences {
    constructor(private filename = preferenceFile, private legacy = legacyFile, private confirmations = updateConfirmationsFile) {}

    private updateKeys(): string[] {
        try {
            const value: unknown = JSON.parse(fs.readFileSync(this.confirmations, 'utf8'));
            if (Array.isArray(value) && value.every(key => typeof key === 'string')) return value;
            console.warn(t('misc.warnings.updateConfirmInvalid'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(t('misc.warnings.cannotReadUpdateConfirm'), error);
        }
        return [];
    }

    confirmedUpdate(key: string): boolean { return this.updateKeys().includes(key); }

    confirmUpdate(key: string): void {
        try {
            const keys = [...this.updateKeys().filter(item => item !== key), key].slice(-64);
            fs.mkdirSync(path.dirname(this.confirmations), { recursive: true });
            fs.writeFileSync(this.confirmations, JSON.stringify(keys), 'utf8');
        } catch (error) { console.warn(t('misc.warnings.cannotSaveUpdateConfirm'), error); }
    }

    read(action: Action): string[] {
        const preferences = readPreferences(this.filename);
        if (Object.prototype.hasOwnProperty.call(preferences, action)) return preferences[action] || [];
        if (action === 'updateAll') {
            try {
                const value: unknown = JSON.parse(fs.readFileSync(this.legacy, 'utf8'));
                if (Array.isArray(value) && value.every(text => typeof text === 'string')) return value;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(t('misc.warnings.cannotReadLegacy'), error);
            }
        }
        return [];
    }

    acknowledge(action: Action, warnings: string[]): void {
        if (!warnings.length) return;
        try {
            const preferences = readPreferences(this.filename);
            // Keep what was read before: a note about one repository stays read while another run leaves it out.
            preferences[action] = [...new Set([...warnings, ...(preferences[action] || [])])].slice(0, 200);
            fs.mkdirSync(path.dirname(this.filename), { recursive: true });
            fs.writeFileSync(this.filename, JSON.stringify(preferences), 'utf8');
        } catch (error) { console.warn(t('misc.warnings.cannotSaveRead'), error); }
    }

    /** Forget every remembered update confirmation and read note, so the next update shows the full dialog again. */
    resetUpdate(): boolean {
        try {
            const preferences = readPreferences(this.filename);
            preferences.updateAll = [];
            fs.mkdirSync(path.dirname(this.filename), { recursive: true });
            fs.writeFileSync(this.filename, JSON.stringify(preferences), 'utf8');
            fs.writeFileSync(this.confirmations, JSON.stringify([]), 'utf8');
            return true;
        } catch (error) { console.warn(t('panel.actions.resetWarning'), error); return false; }
    }
}
