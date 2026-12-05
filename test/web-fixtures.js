// Answers of the fake API shared by the jsdom tests of the web UI.

const admin = { id: 'admin', revision: 1, enabled: true, admin: true, access: {} };
const emptyStatus = { backups: {}, state: [], config: { max_restore_entries_trivial: 1000, max_restore_size_trivial: 1e8 }, admin: true, scheduled: [], backupRuns: [] };
const emptyOverview = { user: { id: 'admin', admin: true }, serverTimezone: 'UTC', sources: [], attention: [], restores: [], repositories: [] };
const days = (statuses = '') => Array.from ({ length: 30 }, (_, index) => ({ date: '2026-11-' + String (index + 1).padStart (2, '0'),
    status: { o: 'ok', w: 'warning', f: 'failed', m: 'missed', r: 'running' }[statuses[index - 30 + statuses.length]] ?? 'none' }));
const webDestination = (fields = {}) => ({ id: 'web-local', name: 'Local array', kind: 'backup', repository: { id: 'local', name: 'Local array', location: '/backup/web' },
    enabled: true, schedule: { frequency: 'daily', timezone: 'UTC', times: ['02:00'], weekdays: [1, 2, 3, 4, 5, 6, 7], monthdays: [1], catchUpHours: 0, summary: 'daily 02:00 (UTC)' },
    nextRun: '2026-12-05T02:00:00Z', lastJob: null, lastSuccessAt: null, days: days (), archives: 4, lastArchiveBytes: null, canRun: true, ...fields });
const webSource = (destinations = [webDestination ()]) => ({ id: 'web', name: 'Web', origin: { type: 'ssh-pull', host: 'web01' }, access: 'operate', destinations });

const running = { id: 'r-run', kind: 'backup', destinationId: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local array', origin: 'scheduled', state: 'running',
    queuedAt: '2026-12-04T02:00:00Z', startedAt: '2026-12-04T02:00:00Z', archive: 'web-local-2026-12-04-020000', message: 'Running', canOperate: true,
    stages: [{ name: 'create', startedAt: '2026-12-04T02:00:02Z' }],
    progress: { files: 1214331, originalBytes: 38400000000, compressedBytes: 21000000000, deduplicatedBytes: 2100000000, path: '/var/www/img.jpg', updatedAt: '2026-12-04T02:18:00Z', expectedFiles: 1680000, percent: 72 } };
const finished = (id, state, day, minutes, extra = {}) => ({ id, kind: 'backup', destinationId: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local array', origin: 'scheduled', state,
    queuedAt: day + 'T02:00:00Z', startedAt: day + 'T02:00:00Z', finishedAt: new Date (Date.parse (day + 'T02:00:00Z') + minutes * 60000).toISOString (), canOperate: true,
    archive: 'web-local-' + day, message: state === 'error' ? 'Backup operation failed; see log' : 'Backup operation finished', statistics: { deduplicatedBytes: 1800000000 }, ...extra });
const restoreJob = (fields = {}) => ({ id: 'x1', kind: 'restore', destinationId: 'web-local', sourceId: 'web', origin: 'manual', requestedBy: 'jmeyer', state: 'done',
    queuedAt: '2026-12-03T10:00:00Z', startedAt: '2026-12-03T10:00:01Z', finishedAt: '2026-12-03T10:00:04Z', message: 'finished restoring 1 entries', canOperate: true,
    restore: { handle: 'abcd1234', archive: '2026-11-25-030000', paths: 2, firstPath: 'thesis/chapter-3.tex', directory: '/srv/restore/web-local/2026-11-25-030000/jmeyer-abcd1234' }, ...fields });

module.exports = { admin, emptyStatus, emptyOverview, days, webDestination, webSource, running, finished, restoreJob };
