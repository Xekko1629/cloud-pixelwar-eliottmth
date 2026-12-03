import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, run } from './cli';
import type { RunRecord } from './send';

const token = 'synthetic-session-token';
const env = { PIXELWAR_GATEWAY_URL: 'https://gateway.example.test', PIXELWAR_SESSION_TOKEN: token };
const record: RunRecord = {
  schema_version: 1, started_at: '2026-11-26T15:00:00.000Z', finished_at: '2026-11-26T15:00:01.000Z',
  strokes: 1, pixels_per_stroke: 1, origin: { x: 0, y: 0 },
  results: [{ index: 0, status: 202, sent_at: '2026-11-26T15:00:00.000Z', duration_ms: 10, event_ids: ['a'] }],
};
const sendArgs = (out: string) => ['send', '--strokes', '1', '--pixels', '1', '--x', '0', '--y', '0', '--out', out];
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'loadtest-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('loadtest cli', () => {
  it('saves the run and prints the logs command, without the token', async () => {
    const out = join(dir, 'run.json'); const lines: string[] = [];
    const send = vi.fn(async () => record);
    await run(sendArgs(out), env, (line) => lines.push(line), send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ token, strokes: 1, pixels: 1 }));
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(record);
    expect(lines[0]).toBe('1/1 strokes accepted, 1 pixels published.');
    expect(lines.join('\n')).toContain('timestamp>="2026-11-26T15:00:00.000Z"');
    expect(lines.join('\n')).not.toContain(token);
  });
  it('refuses to overwrite a previous run before sending anything', async () => {
    const out = join(dir, 'run.json'); await writeFile(out, 'previous');
    const send = vi.fn(async () => record);
    await expect(run(sendArgs(out), env, () => {}, send)).rejects.toThrow('--out must be a new file.');
    expect(send).not.toHaveBeenCalled();
    expect(await readFile(out, 'utf8')).toBe('previous');
  });
  it('validates the settings before creating the run file', async () => {
    const out = join(dir, 'run.json');
    await expect(run(sendArgs(out), { ...env, PIXELWAR_SESSION_TOKEN: '' }, () => {}, vi.fn())).rejects.toThrow('PIXELWAR_SESSION_TOKEN');
    await expect(readFile(out)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it.each([
    [{ schema_version: 2, results: [] }, '[]', 'Not a loadtest run file.'],
    [record, '{}', 'The logs file must be'],
  ])('refuses unexpected files', async (content, logsContent, message) => {
    const runFile = join(dir, 'run.json'); const logs = join(dir, 'logs.json');
    await writeFile(runFile, JSON.stringify(content)); await writeFile(logs, logsContent);
    await expect(run(['shard-report', '--run', runFile, '--logs', logs], {})).rejects.toThrow(message);
  });
  it.each([[[]], [['send', '--strokes']], [['shard-report', '--run', 'a', '--run', 'b']], [['shard-report', '--other', 'a']], [['report', '--run', 'a', '--logs', 'b']]])(
    'prints the usage for %j', async (args) => {
      const errors: string[] = [];
      expect(await main(args, env, () => {}, (line) => errors.push(line))).toBe(1);
      expect(errors[0]).toContain('Usage:');
    });
  it('replaces an unexpected error by a fixed text', async () => {
    const errors: string[] = [];
    expect(await main(['shard-report', '--run', join(dir, 'missing'), '--logs', 'x'], env, () => {}, (l) => errors.push(l))).toBe(1);
    expect(errors).toEqual(['Load test failed; no credentials were logged.']);
  });
  it('returns 0 on success', async () => {
    const runFile = join(dir, 'run.json'); const logs = join(dir, 'logs.json');
    await writeFile(runFile, JSON.stringify(record)); await writeFile(logs, '[]');
    expect(await main(['shard-report', '--run', runFile, '--logs', logs], env, () => {})).toBe(0);
  });

  const load = ['--project', 'cloud-pixelwar-dev', '--accounts', '2', '--pixels', '3', '--rate', '10', '--x', '0', '--y', '0', '--spread', '64', '--shards', '4'];
  it('plans a multi-account load without publishing', async () => {
    const lines: string[] = []; const publish = vi.fn();
    await run(['plan', ...load], {}, (line) => lines.push(line), undefined, publish);
    expect(publish).not.toHaveBeenCalled();
    expect(lines).toEqual(['2 accounts, 6 pixels, about 1 s at 10 px/s.', 'Area: x 0..66, y 0..0; topic pixel-draw-web of cloud-pixelwar-dev, 4 shards.']);
  });
  it('publishes a multi-account load into a new run file', async () => {
    const out = join(dir, 'load.json'); const lines: string[] = [];
    const publish = vi.fn(async () => record);
    await run(['publish', ...load, '--out', out], {}, (line) => lines.push(line), undefined, publish);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ accounts: 2, pixels: 3, rate: 10, spread: 64, shards: 4 }), expect.anything());
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(record);
    expect(lines[0]).toBe('1/1 accounts fully published, 1 pixels published.');
    expect(lines.join('\n')).toContain('--project=cloud-pixelwar-dev');
    expect(lines.join('\n')).toContain('service_name=~"^draw-shard-"');
    await expect(run(['publish', ...load, '--out', out], {}, () => {}, undefined, publish)).rejects.toThrow('--out must be a new file.');
  });
  it('needs the shard count, and accepts no topic: the shards are the only draw path (ADR-0018)', async () => {
    const errors: string[] = [];
    const noShards = load.slice(0, -2);
    expect(await main(['plan', ...noShards], {}, () => {}, (line) => errors.push(line))).toBe(1);
    expect(await main(['plan', ...load, '--topic', 'pixel-draw'], {}, () => {}, (line) => errors.push(line))).toBe(1);
    expect(errors.every((line) => line.startsWith('Usage:'))).toBe(true);
    errors.length = 0;
    expect(await main(['plan', ...noShards, '--shards', '65'], {}, () => {}, (line) => errors.push(line))).toBe(1);
    expect(errors).toEqual(['--shards must be between 1 and 64.']);
  });
  it('summarizes the draw-shard batches of a run', async () => {
    const runFile = join(dir, 'shard-run.json'); const logs = join(dir, 'shard-logs.json'); const lines: string[] = [];
    await writeFile(runFile, JSON.stringify(record)); await writeFile(logs, '[]');
    await run(['shard-report', '--run', runFile, '--logs', logs], {}, (line) => lines.push(line));
    expect(JSON.parse(lines[0])).toMatchObject({ batches: 0 });
    await writeFile(logs, '{}');
    await expect(run(['shard-report', '--run', runFile, '--logs', logs], {}, () => {})).rejects.toThrow('JSON array');
    await writeFile(runFile, '{}');
    await expect(run(['shard-report', '--run', runFile, '--logs', logs], {}, () => {})).rejects.toThrow('Not a loadtest run file.');
  });
  const burstArgs = ['--project', 'cloud-pixelwar-dev', '--shards', '8', '--pixels', '100', '--x', '0', '--y', '0'];
  it('plans a cold burst without publishing or reading the logs', async () => {
    const lines: string[] = []; const burst = vi.fn();
    await run(['coldburst', ...burstArgs], {}, (line) => lines.push(line), undefined, undefined, burst);
    expect(burst).not.toHaveBeenCalled();
    expect(lines[0]).toBe('8 shards, 100 pixels each (800 in all), published without pacing.');
    expect(lines[1]).toMatch(/^Regions \(top-left pixel, by shard\): 0:\d+,0 1:\d+,0 .* 7:\d+,0$/);
    expect(lines[2]).toContain('Plan only');
  });
  it('runs a cold burst into a new run file, and leaves no file when the shards are warm', async () => {
    const out = join(dir, 'burst.json'); const lines: string[] = [];
    const burst = vi.fn(async () => record);
    await run(['coldburst', ...burstArgs, '--out', out], {}, (line) => lines.push(line), undefined, undefined, burst);
    expect(burst).toHaveBeenCalledWith(expect.objectContaining({ shards: 8, pixels: 100 }), expect.anything());
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(record);
    expect(lines.join('\n')).toContain('(batch|failed)');
    const warm = join(dir, 'warm.json');
    const refused = vi.fn(async () => { throw new Error('--shards: not cold, draw-shard-1 wrote in the last 15 minutes; try again later.'); });
    await expect(run(['coldburst', ...burstArgs, '--out', warm], {}, () => {}, undefined, undefined, refused)).rejects.toThrow('not cold');
    await expect(readFile(warm, 'utf8')).rejects.toThrow();
  });
  it('never bursts another project', async () => {
    const errors: string[] = [];
    const args = ['coldburst', ...burstArgs.map((v) => (v === 'cloud-pixelwar-dev' ? 'cloud-pixelwar-prod' : v)), '--out', join(dir, 'y.json')];
    expect(await main(args, {}, () => {}, (line) => errors.push(line))).toBe(1);
    expect(errors).toEqual(['--project must be cloud-pixelwar-dev.']);
  });
  it('never publishes to another project', async () => {
    const publish = vi.fn(); const errors: string[] = [];
    const args = ['publish', ...load.map((v) => (v === 'cloud-pixelwar-dev' ? 'cloud-pixelwar-prd' : v)), '--out', join(dir, 'x.json')];
    expect(await main(args, {}, () => {}, (line) => errors.push(line))).toBe(1);
    expect(errors).toEqual(['--project must be cloud-pixelwar-dev.']);
    expect(publish).not.toHaveBeenCalled();
  });
});
