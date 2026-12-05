import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from './util.ts';

// Rows an agent can filter and read without parsing reports: one per run, with what it measured and refused.

export type Row = {
  case: string;
  block: string;
  role: string;
  run: number;
  warmup: boolean;
  values: Record<string, number>;
  refused: Record<string, string>;
};

const isNumber = (v: unknown): v is number => typeof v === 'number';
const isString = (v: unknown): v is string => typeof v === 'string';

/** Each run of runs.ndjson, keeping only `metric` (its value or refusal) when one is asked for. */
export function queryRuns(source: string, filter: { cases?: readonly string[]; metric?: string }): Row[] {
  const keep = <T>(o: unknown, is: (v: unknown) => v is T): Record<string, T> =>
    Object.fromEntries(
      Object.entries(isRecord(o) ? o : {}).flatMap(([k, v]) =>
        (filter.metric === undefined || k === filter.metric) && is(v) ? [[k, v]] : [],
      ),
    );
  return source
    .split('\n')
    .filter((l) => l.trim())
    .map((l): unknown => JSON.parse(l))
    .filter(isRecord)
    .filter((r) => !filter.cases?.length || filter.cases.includes(String(r.case)))
    .map((r) => ({
      case: String(r.case),
      block: String(r.block),
      role: String(r.role),
      run: typeof r.run === 'number' ? r.run : 0,
      warmup: r.warmup === true,
      values: keep(r.values, isNumber),
      refused: keep(r.refused, isString),
    }));
}

export async function query(dir: string, filter: { cases?: readonly string[]; metric?: string }): Promise<Row[]> {
  return queryRuns(await readFile(join(dir, 'runs.ndjson'), 'utf8').catch(() => ''), filter);
}
