import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';

// Only inspect the recent tail of the documented Cortico run logs. Never use log text as a receipt.
async function tail(path: string, limit: number): Promise<Record<string, unknown>[]> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - limit);
    const result = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(result, 0, result.length, start);
    const lines = result.subarray(0, bytesRead).toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.flatMap(line => {
      try {
        const row: unknown = JSON.parse(line);
        return row && typeof row === 'object' ? [row as Record<string, unknown>] : [];
      } catch { return []; }
    });
  } finally { await file.close(); }
}

export async function isScreenshotReceipt(dataDir: string, handle: string, ctx: ToolCallContext, since: number): Promise<boolean> {
  if (!handle.startsWith('log:') || !Number.isSafeInteger(ctx.round) || since <= 0) return false;
  try {
    const runs = join(dataDir, 'runs');
    const entries = await tail(join(runs, 'index.jsonl'), 64 * 1024);
    const run = entries.reverse().find(row => row.pid === process.pid && typeof row.startedAt === 'string')?.run;
    if (typeof run !== 'string' || !/^r-\d{8}-\d{6}-[a-f0-9]{4}$/.test(run)) return false;
    const path = join(runs, run);
    const [calls, transcript] = await Promise.all([
      tail(join(path, 'toolcalls.jsonl'), 256 * 1024), tail(join(path, 'transcript.jsonl'), 768 * 1024),
    ]);
    const eligible = new Set(calls.filter(row => row.run === run && row.role === ctx.role && row.mod === 'desktop-pet'
      && row.tool === 'pet_cua_screenshot' && row.failed !== true && row.blobs === 1 && typeof row.call === 'string'
      && typeof row.durMs === 'number' && typeof row.ts === 'string' && Date.parse(row.ts) - row.durMs >= since
      && typeof row.round === 'number' && row.round < ctx.round!).map(row => row.call));
    return transcript.some(row => {
      if (row.kind !== 'item' || row.run !== run) return false;
      const item = row.item as { type?: string; call_id?: string; status?: string } | undefined;
      const context = row.context as { blobs?: Array<{ handle?: string; mime?: string }> } | undefined;
      return item?.type === 'function_call_output' && item.status === 'completed' && eligible.has(item.call_id)
        && context?.blobs?.some(blob => blob.handle === handle && blob.mime === 'image/jpeg') === true;
    });
  } catch { return false; }
}
