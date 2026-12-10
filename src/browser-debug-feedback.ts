import { t } from './i18n';
export class BrowserDebugFeedback {
    private pending = false;
    private disposed = false;
    private timer?: ReturnType<typeof setTimeout>;
    constructor(private show: (message: string, pending: boolean, failed: boolean) => void) {}
    /** True while an action runs; run() ignores a second action until then. */
    get busy(): boolean { return this.pending; }
    async run(label: string, work: () => Promise<string>): Promise<void> {
        if (this.pending || this.disposed) return;
        this.pending = true;
        this.show(label + '…', true, false);
        this.timer = setTimeout(() => {
            if (!this.disposed) this.show(t('panel.feedback.waiting'), true, false);
        }, 15000);
        try {
            const message = await work();
            if (!this.disposed) this.show(message, false, false);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            const reason = /Message does not exist/.test(detail) ? t('panel.feedback.messageMissing') : detail;
            if (!this.disposed) this.show(t('panel.feedback.failed', { label, reason }), false, true);
        } finally {
            clearTimeout(this.timer);
            this.pending = false;
        }
    }
    dispose(): void { this.disposed = true; clearTimeout(this.timer); }
}

// A status element that closes by itself once an action settles: a success after a short read, a failure
// after a longer one. Hovering holds it a little longer and leaving restarts the countdown, but it always closes:
// in Creator's top toolbar the popover overlaps a docked panel, and the pointerleave that ended an indefinite
// hover pause never arrived, so the toast stayed up for good. Pending progress stays until the action settles.
export class TransientNotice {
    private timer?: ReturnType<typeof setTimeout>;
    private delay = 0;
    private readonly enter = () => { if (!this.element.hidden && this.delay) this.schedule(Math.max(this.delay, this.hoverMs), false); };
    private readonly leave = () => { if (!this.element.hidden && this.delay) this.schedule(this.delay); };
    constructor(private element: HTMLElement, private successMs = 3000, private failureMs = 10000, private hoverMs = 8000) {
        element.addEventListener('pointerenter', this.enter);
        element.addEventListener('pointerleave', this.leave);
    }
    show(message: string, pending: boolean, failed = false): void {
        this.element.textContent = message;
        this.element.hidden = false;
        if (pending) { this.cancel(); this.delay = 0; } else this.schedule(failed ? this.failureMs : this.successMs);
    }
    hide(): void { this.cancel(); this.delay = 0; this.element.hidden = true; }
    /** Closes the notice too: a toolbar that Creator re-mounts on the same element must not leave a toast with no timer. */
    dispose(): void {
        this.hide();
        this.element.removeEventListener('pointerenter', this.enter);
        this.element.removeEventListener('pointerleave', this.leave);
    }
    // The page's own timers, not Node's: Creator loads this module with Node integration in the renderer.
    private timers(): { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } {
        const view = (this.element as { ownerDocument?: Document | null }).ownerDocument?.defaultView;
        return view && typeof view.setTimeout === 'function' ? view as unknown as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } : globalThis;
    }
    private schedule(ms: number, remember = true): void {
        this.cancel();
        if (remember) this.delay = ms;
        this.timer = this.timers().setTimeout(() => { this.timer = undefined; this.delay = 0; this.element.hidden = true; }, ms);
    }
    private cancel(): void { if (this.timer !== undefined) { this.timers().clearTimeout(this.timer); this.timer = undefined; } }
}
