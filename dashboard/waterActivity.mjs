import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Keep the export as JSONL/attachment rather than wrapping it in dashboard JSON. */
export async function proxyWaterActivity(response, controlUrl, { mode, download = false } = {}) {
    const upstream = await fetch(`${controlUrl}/diagnostics/water${download ? '/export' : ''}`, {
        method: mode == null ? 'GET' : 'POST',
        headers: mode == null ? undefined : { 'content-type': 'application/json' },
        body: mode == null ? undefined : JSON.stringify({ mode }),
        signal: AbortSignal.timeout(download ? 30000 : 5000)
    });
    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json',
        'cache-control': 'no-store', ...(download && upstream.ok ? {
            'content-disposition': 'attachment; filename="water-activity.jsonl"'
        } : {}) });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
}
