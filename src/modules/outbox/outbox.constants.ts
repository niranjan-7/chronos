export const CHRONOS_OUTBOX_CHANNEL = 'chronos_outbox_channel';
export const OUTBOX_BATCH_SIZE = 50;
export const OUTBOX_SWEEPER_INTERVAL_MS = 2000;
export const OUTBOX_MAX_RETRIES = 5;

export const OUTBOX_EVENT_TICKET_CREATED = 'ticket.created';
export const OUTBOX_EVENT_TICKET_STATUS_CHANGED = 'ticket.status_changed';
export const OUTBOX_EVENT_TICKET_CLAIMED = 'ticket.claimed';

/** Rows stuck in PROCESSING longer than this are returned to PENDING (relay crashed mid-batch). */
export const OUTBOX_PROCESSING_TIMEOUT_MS = 60_000;
export const OUTBOX_REAPER_INTERVAL_MS = 15_000;
/** PUBLISHED rows older than this many days are deleted. DEAD_LETTER rows are never auto-deleted. */
export const OUTBOX_RETENTION_DAYS = 7;
export const OUTBOX_RETENTION_INTERVAL_MS = 10 * 60_000;
export const OUTBOX_RETENTION_DELETE_BATCH = 1000;
