import { expect, test } from 'bun:test';
import { parseTaskStats, parseThreadList, threadCpu } from '../src/threads.ts';

// Lines as /proc/<pid>/task/*/stat prints them (fields after stime trimmed); 100 ticks a second.
const stat = (tid: number, name: string, utime: number, stime: number) =>
  `${tid} (${name}) S 100 100 0 0 -1 1077952832 9 0 0 0 ${utime} ${stime} 0 0 20 0 30 0 2400`;

test('task stats: ticks to ms, the main thread is the pid, names may hold spaces and parentheses', () => {
  const out = [
    stat(4242, 'dev.example.app', 150, 30),
    stat(4250, 'mqt_v_js', 400, 12),
    stat(4260, 'a (b) c', 1, 1),
  ].join('\n');
  expect(parseTaskStats(out, 4242, 100)).toEqual([
    { tid: 4242, name: 'dev.example.app', ms: 1800, main: true },
    { tid: 4250, name: 'mqt_v_js', ms: 4120, main: false },
    { tid: 4260, name: 'a (b) c', ms: 20, main: false },
  ]);
  expect(parseTaskStats('cat: /proc/1/task/9/stat: No such file\n', 1, 100)).toEqual([]);
});

test('thread list: the lowest id is the main thread, an unnamed one stays unnamed', () => {
  const out = '9100\t812.500\t\n9101\t20.000\tcom.apple.uikit.eventfetch-thread\n9200\t300.250\thades\n';
  expect(parseThreadList(out)).toEqual([
    { tid: 9100, ms: 812.5, name: '', main: true },
    { tid: 9101, ms: 20, name: 'com.apple.uikit.eventfetch-thread', main: false },
    { tid: 9200, ms: 300.25, name: 'hades', main: false },
  ]);
});

const t = (tid: number, name: string, ms: number, main = false) => ({ tid, name, ms, main });

test('per role: end minus start, a thread born in the window counts whole', () => {
  const before = [t(1, '', 100, true), t(2, 'mqt_v_js', 500), t(3, 'RenderThread', 50)];
  const after = [t(1, '', 160, true), t(2, 'mqt_v_js', 900), t(3, 'RenderThread', 80), t(4, 'hades', 25)];
  expect(threadCpu('android', ['cpu.ui', 'cpu.js', 'cpu.render', 'cpu.gc'], after, before)).toEqual({
    values: { 'cpu.ui': 60, 'cpu.js': 400, 'cpu.render': 30, 'cpu.gc': 25 },
    refused: {},
  });
});

test('without a start reading, from the process start; the bridge JS thread counts too', () => {
  expect(threadCpu('ios', ['cpu.js'], [t(1, '', 10, true), t(7, 'com.facebook.react.JavaScript', 42)]).values).toEqual({
    'cpu.js': 42,
  });
});

test('an unknown thread name is refused with what the app does run, never guessed', () => {
  const after = [t(1, '', 300, true), t(2, 'mqt_js_new', 900), t(3, 'pool-1', 5)];
  const { values, refused } = threadCpu('android', ['cpu.js', 'cpu.gc', 'cpu.ui'], after);
  expect(values).toEqual({ 'cpu.ui': 300 });
  expect(refused['cpu.js']).toBe(
    'NoThread: no thread named mqt_v_js or mqt_js (busiest: mqt_js_new 900 ms, pool-1 5 ms)',
  );
  expect(refused['cpu.gc']).toStartWith('NoThread: no thread named hades');
});

test('iOS has no render thread in the app', () => {
  expect(threadCpu('ios', ['cpu.render'], [t(1, '', 1, true)]).refused['cpu.render']).toStartWith('NotOnThisPlatform:');
});

test('a JS thread replaced in the window is refused, not read as the replacement alone', () => {
  const before = [t(1, '', 100, true), t(2, 'mqt_v_js', 500)];
  const after = [t(1, '', 160, true), t(9, 'mqt_v_js', 40)];
  expect(threadCpu('android', ['cpu.js'], after, before).refused['cpu.js']).toBe(
    'ThreadEnded: mqt_v_js (2) ended in the window, so its CPU is lost',
  );
});

test('an unreadable lowest id leaves no main thread; a main that changed between the edges is refused', () => {
  const threads = parseThreadList('9100\t\t\n9101\t20.000\tcom.apple.uikit.eventfetch-thread\n');
  expect(threads.map((x) => x.main)).toEqual([false]);
  expect(threadCpu('ios', ['cpu.ui'], threads).refused['cpu.ui']).toBe('NoThread: the main thread could not be read');
  expect(threadCpu('ios', ['cpu.ui'], [t(5, '', 50, true)], [t(4, '', 10, true)]).refused['cpu.ui']).toStartWith(
    'NoThread: the main thread could not be read at both edges',
  );
});

test('an opening read with no readings refuses the window, never counts from the process start', () => {
  const after = [t(1, '', 900, true), t(2, 'mqt_v_js', 400)];
  expect(threadCpu('android', ['cpu.ui', 'cpu.js'], after, [])).toEqual({
    values: {},
    refused: {
      'cpu.ui': 'NoThread: the thread read at the start of the window gave no readings',
      'cpu.js': 'NoThread: the thread read at the start of the window gave no readings',
    },
  });
});
