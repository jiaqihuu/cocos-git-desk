// A tool call refused before anything changed. The bridge reports it as safe to correct and call
// again; every other failure stays "result unknown, do not retry".
// code 可选：给出时随 HTTP 回复带出（大写下划线形式），不给就按类别用 REJECTED_BEFORE_WRITE／CONFLICT_BEFORE_WRITE。
export class RejectedBeforeWrite extends Error {
    constructor(message?: string, readonly code?: string) { super(message); }
}
// Also refused before anything changed, but better arguments are not the answer: someone else changed the
// target or holds unsaved work there, so the state has to be read again or a person has to decide.
export class ConflictBeforeWrite extends RejectedBeforeWrite {}
export async function beforeWrite<T>(check: () => T | Promise<T>): Promise<T> {
    try { return await check(); }
    catch (error) { throw error instanceof RejectedBeforeWrite ? error : new RejectedBeforeWrite(error instanceof Error ? error.message : String(error)); }
}
