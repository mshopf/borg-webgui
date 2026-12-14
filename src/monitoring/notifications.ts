import os from 'node:os';
import { Writable } from 'node:stream';
import express from 'express';
import { z } from 'zod';
import { OutputTail, command } from '../backup/backup-process';
import { formatBytes } from '../backup/borg-log';
import { destinationPlans, scheduled } from '../config/destinations';
import { destinationHealth, lastFailure, staleHours } from './health';
import type { AccessControl } from '../auth/access-control';
import type { Maintenance } from '../backup/maintenance';
import type { ManagementStore } from '../config/management-store';
import type { NotificationData, NotificationState, StateStore } from '../state/state-store';
import type { Config } from '../types';

/** A condition that holds now; `key` identifies it across evaluations. */
export interface Condition extends NotificationData { key: string }
/** What a channel receives; the webhook gets it as JSON. */
export interface Message {
    event: 'problem' | 'recovery' | 'test';
    kind: string;
    level: 'error' | 'warning' | 'ok';
    title: string;
    detail: string;
    /** When the problem began (problems only). */
    since?: string;
    at: string;
    server: string;
    subject?: NotificationData['subject'];
    jobId?: string;
}
export interface DeliveryResult { channel: 'email' | 'webhook'; ok: boolean; error?: string }
export interface NotifierOptions {
    config: () => Config;
    clock?: () => Date;
    /** Re-evaluation of time-based conditions (stale, overdue, disk space); default a minute. */
    intervalMs?: number;
    /** At most one message per condition in this time (default an hour). */
    rateLimitMs?: number;
}

const HOUR_MS = 3600000;
const SENDMAIL_TIMEOUT_MS = 30000;
const WEBHOOK_TIMEOUT_MS = 10000;

/** RFC 2047 encoded word for a header with non-ASCII characters. */
function header (value: string): string {
    return /^[\x20-\x7e]*$/.test (value) ? value : '=?UTF-8?B?' + Buffer.from (value, 'utf8').toString ('base64') + '?=';
}
function reason (error: unknown): string {
    if (!(error instanceof Error)) return 'unknown error';
    return error.cause instanceof Error ? error.message + ': ' + error.cause.message : error.message;
}
/** Passes a mail to `sendmail -t -oi`, which takes the recipients from its headers. */
export async function sendMail (sendmail: string, recipients: readonly string[], subject: string, body: string, timeoutMs = SENDMAIL_TIMEOUT_MS): Promise<void> {
    const mail = ['To: ' + recipients.join (', '), 'Subject: ' + header (subject), 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 8bit', 'Auto-Submitted: auto-generated', '', body.replace (/\r?\n/g, '\n')].join ('\n');
    const stderr = new OutputTail (2048);
    const discard = new Writable ({ write (_chunk, _encoding, callback) { callback (); } });
    const code = await command (sendmail, ['-t', '-oi'], discard, { signal: AbortSignal.timeout (timeoutMs), input: mail, onStderr: stderr.push, pipeStderr: false });
    if (code !== 0) throw Error ('sendmail exited with code ' + String (code) + (stderr.text.trim () ? ': ' + stderr.text.trim () : ''));
}
export async function postWebhook (url: string, token: string | undefined, message: Message, timeoutMs = WEBHOOK_TIMEOUT_MS): Promise<void> {
    const response = await fetch (url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout (timeoutMs), body: JSON.stringify (message),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'borg-webgui', ...token === undefined ? {} : { Authorization: 'Bearer ' + token } } });
    await response.body?.cancel ();
    if (!response.ok) throw Error ('HTTP ' + String (response.status));
}
function mailText (message: Message): { subject: string; body: string } {
    const lines = [message.title, ''];
    if (message.detail) lines.push (message.detail, '');
    if (message.since) lines.push ('Since: ' + message.since);
    if (message.jobId) lines.push ('Job: ' + message.jobId);
    lines.push ('Server: ' + message.server);
    return { subject: '[borg-webgui] ' + (message.event === 'recovery' ? 'OK: ' : '') + message.title, body: lines.join ('\n') + '\n' };
}

/**
 * Notifications about changes: a problem that begins (a failed or missed run, warnings, a stale
 * destination, a failed or overdue check, low disk space) and its end. Conditions are evaluated from the
 * saved jobs and repository health, after every finished job and every minute; what was delivered is kept in
 * var/state.db, so a restart sends what is still due and nothing that was delivered (a crash during a
 * delivery may repeat that one). Each condition gets at most one message an hour, counted from its
 * dispatch; a change that falls into that hour is reported when it is over, if it still holds.
 */
export class Notifier {
    private delivering: Promise<unknown> = Promise.resolve ();
    /** Conditions whose message waits for delivery or is being delivered, so it is not queued twice. */
    private inFlight = new Set<string> ();
    private timer?: ReturnType<typeof setInterval>;
    private soon?: ReturnType<typeof setTimeout>;
    private unsubscribe: (() => void)[] = [];
    constructor (private store: ManagementStore, private state: StateStore, private maintenance: Maintenance, private options: NotifierOptions) {}

    private now (): Date { return this.options.clock?.() ?? new Date (); }

    /** The conditions that hold now, and the keys of every condition that is watched (others are forgotten without a message). */
    conditions (now = this.now ()): { active: Condition[]; watched: Set<string> } {
        const document = this.store.snapshot ();
        const hours = staleHours (document, this.options.config ());
        const active: Condition[] = [];
        const watched = new Set<string> ();
        const watch = (subject: NotificationData['subject'], kind: string, holds: Omit<NotificationData, 'kind' | 'subject'> | undefined) => {
            const key = kind + ':' + subject.type + ':' + subject.id;
            watched.add (key);
            if (holds) active.push ({ key, kind, subject, ...holds });
        };
        for (const plan of destinationPlans (document)) {
            const name = plan.sourceName + ' → ' + plan.name;
            const subject = { type: 'destination' as const, id: plan.id, name, sourceId: plan.sourceId };
            const what = plan.origin.type === 'external' ? 'index refresh' : 'backup';
            const health = destinationHealth (plan, this.state, now, hours);
            watch (subject, 'failed', health.failed && { level: 'error', title: name + ': ' + what + ' failed', recovery: name + ': ' + what + ' succeeded again',
                detail: health.failed.message, jobId: health.failed.id });
            watch (subject, 'warning', health.warning && { level: 'warning', title: name + ': ' + what + ' finished with warnings',
                recovery: name + ': ' + what + ' finished without warnings again', detail: 'See the log for the warnings', jobId: health.warning.id });
            watch (subject, 'missed', health.missed && { level: 'warning', title: name + ': a scheduled run did not take place', recovery: name + ': runs again',
                detail: health.missed.message, jobId: health.missed.id });
            // Disabled destinations, and external ones without an index, are not expected to run.
            if (scheduled (plan)) {
                watch (subject, 'stale', health.stale ? { level: 'warning', title: name + ': no successful ' + what + ' for ' + String (hours) + ' hours',
                    recovery: name + ': successful again', detail: health.success?.finishedAt ? 'Last success ' + health.success.finishedAt : 'No successful run since it was added' } : undefined);
            }
        }
        for (const repository of document.repositories) {
            const name = 'Repository ' + repository.name;
            const subject = { type: 'repository' as const, id: repository.id, name };
            const health = this.maintenance.health (repository, now);
            const { status, space } = health;
            const incomplete = status.lastCheckResult === 'incomplete';
            watch (subject, 'check-failed', health.checkFailed ? { level: 'error', title: name + (incomplete ? ': check did not complete' : ': check failed'),
                recovery: name + ': check passed again', detail: (incomplete ? 'Timed out or interrupted ' : 'Checked ') + String (status.lastCheckAt) + '; see the log',
                ...status.lastCheckJob ? { jobId: status.lastCheckJob } : {} } : undefined);
            if (repository.maintenance.checkEveryDays > 0) {
                watch (subject, 'check-overdue', health.checkOverdue ? { level: 'warning', title: name + ': check overdue', recovery: name + ': check no longer overdue',
                    detail: 'Checked every ' + String (repository.maintenance.checkEveryDays) + ' days; ' + (status.lastCheckAt ? 'last check ' + status.lastCheckAt : 'never checked') } : undefined);
            }
            watch (subject, 'low-disk', health.lowDisk && space ? { level: 'warning', title: name + ': low disk space', recovery: name + ': enough disk space again',
                detail: formatBytes (space.freeBytes) + ' of ' + formatBytes (space.totalBytes) + ' free' } : undefined);
            const compaction = lastFailure (this.state, repository.id, ['compact']);
            watch (subject, 'failed', compaction && { level: 'error', title: name + ': compaction failed', recovery: name + ': compaction succeeded again',
                detail: compaction.message, jobId: compaction.id });
        }
        for (const source of document.sources) {
            if (source.restore.keepDays === 0) continue;
            const name = 'Source ' + source.name;
            const failure = lastFailure (this.state, source.id, ['cleanup']);
            watch ({ type: 'source', id: source.id, name }, 'failed', failure && { level: 'error', title: name + ': cleanup of restore folders failed',
                recovery: name + ': cleanup of restore folders succeeded again', detail: failure.message, jobId: failure.id });
        }
        return { active, watched };
    }

    /** Compares the conditions with what is saved, then sends what is due. */
    evaluate (now = this.now ()): void {
        const { active, watched } = this.conditions (now);
        const saved = new Map (this.state.notificationStates ().map (row => [row.key, row]));
        const current = new Map (active.map (condition => [condition.key, condition]));
        this.state.transaction (() => {
            for (const [key, row] of saved) {
                // Its subject was removed, or is no longer watched (a disabled destination is not stale).
                if (!watched.has (key)) { this.state.deleteNotificationState (key); continue; }
                if (row.active && !current.has (key)) this.state.putNotificationState ({ ...row, active: false, since: now.toISOString () });
            }
            for (const { key, ...data } of current.values ()) {
                const row = saved.get (key);
                if (row?.active && JSON.stringify (row.data) === JSON.stringify (data)) continue;
                this.state.putNotificationState ({ key, active: true, since: row?.active ? row.since : now.toISOString (), notified: row?.notified ?? false,
                    ...row?.notifiedAt ? { notifiedAt: row.notifiedAt } : {}, reported: row?.reported ?? false, data });
            }
        });
        this.flush (now);
    }
    /** A message for this condition was sent (or tried) less than an hour ago. */
    private quiet (row: NotificationState, now: Date): boolean {
        return row.notifiedAt !== undefined && now.getTime () - Date.parse (row.notifiedAt) < (this.options.rateLimitMs ?? HOUR_MS);
    }
    /** Whether a message about `row` goes anywhere: an end always (if its begin was reported), a begin to the channels it is for. */
    private wanted (row: NotificationState): boolean {
        const settings = this.store.snapshot ().settings.notifications;
        return !row.active || ((settings.email.length > 0 || settings.webhook !== null) && (row.data.kind !== 'warning' || settings.warnings));
    }
    /**
     * Queues the begin or end of each condition whose state differs from what was reported, at most once an
     * hour per condition. A begin that reaches no channel (none configured, or warnings turned off) is
     * recorded as reported without a message, and so is its end. What was reported is only saved after a
     * delivery, so a stop or a crash before it leads to the message being sent after the restart.
     */
    private flush (now: Date): void {
        for (const row of this.state.notificationStates ()) {
            if (row.active === row.notified) {
                if (!row.active && !this.quiet (row, now)) this.state.deleteNotificationState (row.key);
                continue;
            }
            // The end of a begin that was never delivered needs no message, and does not wait.
            if (!row.active && !row.reported) { this.state.putNotificationState ({ ...row, notified: false }); continue; }
            if (this.quiet (row, now) || this.inFlight.has (row.key)) continue;
            if (!this.wanted (row)) { this.state.putNotificationState ({ ...row, notified: true, reported: false, notifiedAt: now.toISOString () }); continue; }
            this.inFlight.add (row.key);
            this.send (row.key);
        }
    }
    private row (key: string): NotificationState | undefined { return this.state.notificationStates ().find (item => item.key === key); }
    private message (row: NotificationState, now: Date): Message {
        const { data } = row;
        const message: Message = { event: row.active ? 'problem' : 'recovery', kind: data.kind, level: row.active ? data.level : 'ok',
            title: row.active ? data.title : data.recovery, detail: row.active ? data.detail : 'Was: ' + data.title, at: now.toISOString (), server: os.hostname (), subject: data.subject };
        if (row.active) message.since = row.since;
        if (data.jobId !== undefined) message.jobId = data.jobId;
        return message;
    }
    /**
     * Delivers in the background, one message after another; failures are logged and audited, never thrown.
     * At dispatch the condition must still be due and outside its hourly limit, so a backlog cannot send a
     * problem that ended meanwhile, or a problem and its end back to back. A message that reached no channel
     * is tried again after the hourly limit.
     */
    private send (key: string): void {
        this.delivering = this.delivering.then (async () => {
            try {
                const now = this.now ();
                const row = this.row (key);
                if (!row || row.active === row.notified || this.quiet (row, now) || (!row.active && !row.reported)) return;
                const message = this.message (row, now);
                const results = this.wanted (row) ? await this.deliver (message) : [];
                for (const result of results) {
                    if (result.ok) continue;
                    console.error ('Notification by ' + result.channel + ' failed: ' + String (result.error));
                    this.state.audit ('system', 'notification.failed', result.channel, { title: message.title, error: result.error });
                }
                // The condition may have changed during the delivery: what was sent is recorded on its current state.
                const current = this.row (key);
                if (!current) return;
                const reached = results.some (result => result.ok);
                if (reached || results.length === 0) this.state.putNotificationState ({ ...current, notified: row.active, reported: row.active && reached, notifiedAt: now.toISOString () });
                else this.state.putNotificationState ({ ...current, notifiedAt: now.toISOString () });
            } finally { this.inFlight.delete (key); }
        }).catch ((error: unknown) => { console.error ('Notification failed', error); });
    }
    /** Sends a message to every configured channel. */
    async deliver (message: Message): Promise<DeliveryResult[]> {
        const document = this.store.snapshot ();
        const { email, webhook } = document.settings.notifications;
        const results: DeliveryResult[] = [];
        if (email.length) {
            const { subject, body } = mailText (message);
            try { await sendMail (this.options.config ().sendmail_path, email, subject, body); results.push ({ channel: 'email', ok: true }); }
            catch (error) { results.push ({ channel: 'email', ok: false, error: reason (error) }); }
        }
        if (webhook !== null) {
            try { await postWebhook (webhook, this.store.secret ('webhook-token'), message); results.push ({ channel: 'webhook', ok: true }); }
            catch (error) { results.push ({ channel: 'webhook', ok: false, error: reason (error) }); }
        }
        return results;
    }
    /** A test message through every configured channel; `409` without one. */
    async test (user: string): Promise<DeliveryResult[]> {
        const { email, webhook } = this.store.snapshot ().settings.notifications;
        if (!email.length && webhook === null) throw Object.assign (Error ('No email recipient or webhook is configured'), { status: 409 });
        return this.deliver ({ event: 'test', kind: 'test', level: 'ok', title: 'Test notification', detail: 'Sent by ' + user + ' to check the notification settings.',
            at: this.now ().toISOString (), server: os.hostname () });
    }
    /** Evaluates again shortly, e.g. after a job finished; changes in quick succession are evaluated once. */
    private evaluateSoon (): void {
        this.soon ??= setTimeout (() => {
            this.soon = undefined;
            try { this.evaluate (); } catch (error) { console.error ('Notifications', error); }
        }, 1000);
        this.soon.unref ();
    }
    start (): void {
        if (this.timer) return;
        this.unsubscribe.push (this.state.onJob (job => { if (job.finishedAt !== undefined) this.evaluateSoon (); }), this.store.onChange (() => { this.evaluateSoon (); }));
        const tick = () => {
            try { this.evaluate (); } catch (error) { console.error ('Notifications', error); }
        };
        this.timer = setInterval (tick, this.options.intervalMs ?? 60000); this.timer.unref ();
    }
    /** Resolves when every message sent so far was delivered (or failed). */
    async idle (): Promise<void> { await this.delivering; }
    async stop (): Promise<void> {
        if (this.timer) clearInterval (this.timer);
        clearTimeout (this.soon);
        for (const unsubscribe of this.unsubscribe.splice (0)) unsubscribe ();
        this.timer = undefined;
        await this.idle ();
    }
}

/** `POST /notifications/test` (administrators): sends a test message and reports each channel's result. */
export function notificationRoutes ({ access, notifier, state }: { access: AccessControl; notifier: Notifier; state: StateStore }): express.Router {
    const router = express.Router ();
    router.post ('/notifications/test', async (req, res) => {
        const user = access.requireAdmin (req);
        z.strictObject ({}).parse (req.body);
        const results = await notifier.test (user.id);
        state.audit (user.id, 'notification.test', 'settings', { results });
        res.json ({ results });
    });
    return router;
}
