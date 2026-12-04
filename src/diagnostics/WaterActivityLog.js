import { appendFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { projectRoot } from '../config.js';

/** Bounded, asynchronous JSONL storage, independent of bot lifecycle. */
export class WaterActivityLog {
    constructor({ directory = path.join(projectRoot(), 'data/water-activity'),
        maxBytes = 8 * 1024 * 1024, fileCount = 4,
        mode = process.env.WATER_ACTIVITY_TRACE === '0' ? 'off' : process.env.WATER_ACTIVITY_TRACE === '1' ? 'on' : 'auto' } = {}) {
        this.directory = directory;
        this.maxBytes = maxBytes;
        this.fileCount = fileCount;
        this.mode = mode;
        this.pending = [];
        this.chain = Promise.resolve();
        this.bytes = null;
        this.records = 0;
        this.queued = 0;
        this.dropped = 0;
        this.error = null;
        this.listeners = new Set();
    }
    status() {
        return { mode: this.mode, records: this.records, dropped: this.dropped, error: this.error,
            maxBytes: this.maxBytes * this.fileCount, format: 'jsonl',
            activeSessions: [...this.listeners].map(recorder => recorder.status()) };
    }
    setMode(mode) {
        if (!['auto', 'on', 'off'].includes(mode)) throw new Error('mode must be auto, on, or off');
        this.mode = mode;
        for (const recorder of this.listeners) recorder.modeChanged();
        return this.status();
    }
    record(record) {
        // Serialize now: Mineflayer and the FSM reuse mutable objects.
        let line;
        try { line = JSON.stringify(record) + '\n'; } catch { this.dropped++; return; }
        if (Buffer.byteLength(line) > 64 * 1024 || this.queued >= 512) { this.dropped++; return; }
        this.pending.push(line);
        this.queued++;
        this.records++;
        if (!this.timer) {
            this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 1000);
            this.timer.unref?.();
        }
    }
    file(index) { return path.join(this.directory, `activity.${index}.jsonl`); }
    async flush() {
        clearTimeout(this.timer); this.timer = null;
        const batch = this.pending.splice(0);
        if (!batch.length) return this.chain;
        this.chain = this.chain.then(async () => {
            try {
                await mkdir(this.directory, { recursive: true });
                if (this.bytes == null) this.bytes = await stat(this.file(0)).then(s => s.size, () => 0);
                for (const line of batch) {
                    const length = Buffer.byteLength(line);
                    if (length > this.maxBytes) { this.dropped++; continue; }
                    if (this.bytes + length > this.maxBytes) {
                        await unlink(this.file(this.fileCount - 1)).catch(error => { if (error.code !== 'ENOENT') throw error; });
                        for (let index = this.fileCount - 2; index >= 0; index--) {
                            await rename(this.file(index), this.file(index + 1)).catch(error => { if (error.code !== 'ENOENT') throw error; });
                        }
                        this.bytes = 0;
                    }
                    await appendFile(this.file(0), line, { mode: 0o600 });
                    this.bytes += length;
                }
                this.error = null;
            } catch (error) {
                this.error = `ログ保存に失敗しました (${error.code || 'write_error'})`;
                this.bytes = null;
                this.dropped += batch.length;
            } finally {
                this.queued -= batch.length;
            }
        });
        return this.chain;
    }
    async exportText() {
        await this.flush();
        // Serialize export with rotation, so concurrent samples cannot move files
        // halfway through an export. Download size is bounded by the rotation cap.
        let result;
        this.chain = this.chain.then(async () => {
            const chunks = [JSON.stringify({ schema: 1, event: 'export', at: Date.now(), status: this.status() }) + '\n'];
            for (let index = this.fileCount - 1; index >= 0; index--) {
                try { chunks.push(await readFile(this.file(index), 'utf8')); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            result = chunks.join('');
        });
        const job = this.chain;
        this.chain = job.catch(() => {});
        await job;
        return result;
    }
}

export const waterActivityLog = new WaterActivityLog();
