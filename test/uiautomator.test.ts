import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { find } from '../src/axe.ts';
import { centre, dumpXml, oriented, parseUiDump, visible } from '../src/android.ts';

// Shaped like `uiautomator dump` on a React Native screen: testID is the resource id, an accessibilityLabel the
// content description.
const OUT = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="dev.example.app" content-desc="" bounds="[0,0][1080,2400]"><node index="0" text="" resource-id="pack-card" class="android.view.ViewGroup" package="dev.example.app" content-desc="Open pack" clickable="true" bounds="[540,600][1040,800]"><node index="0" text="Open pack" resource-id="" class="android.widget.TextView" package="dev.example.app" content-desc="" bounds="[560,650][900,700]" /></node><node index="1" text="" resource-id="pack-card" class="android.view.ViewGroup" package="dev.example.app" content-desc="Open pack" clickable="true" bounds="[40,600][540,800]" /><node index="2" text="Fish &amp; &quot;chips&quot;" resource-id="" class="android.widget.TextView" package="dev.example.app" content-desc="" bounds="[40,1000][1040,1100]" /></node></hierarchy>`;

test('a dump: elements in pixels, labels from the description else the text, ids from resource ids', () => {
  const xml = dumpXml(OUT);
  if (!xml) throw new Error('no xml');
  const elements = parseUiDump(xml);
  expect(elements.map((e) => [e.label, e.id, e.parent])).toEqual([
    ['', '', undefined],
    ['Open pack', 'pack-card', 0],
    ['Open pack', '', 1],
    ['Open pack', 'pack-card', 0],
    ['Fish & "chips"', '', 0],
  ]);
  expect(elements[1]?.frame).toEqual({ x: 540, y: 600, w: 500, h: 200 });
});

test('matches count left to right on a row, and a card and its own text are one match', () => {
  const elements = parseUiDump(dumpXml(OUT) ?? '');
  expect(find(elements, { label: 'Open pack' }).map((e) => e.frame.x)).toEqual([40, 540]);
  expect(find(elements, { id: 'pack-card' }).map((e) => e.frame.x)).toEqual([40, 540]);
  expect(find(elements, { label: 'Fish & "chips"' })).toHaveLength(1);
});

test('a dump cut off or never written has no tree', () => {
  expect(dumpXml('')).toBeUndefined();
  expect(dumpXml(OUT.slice(0, 200))).toBeUndefined();
});

test('a real dump (Android 16 Settings, an API 36 emulator): one match, the title', () => {
  const xml = dumpXml(readFileSync(new URL('fixtures/android-settings-ui.xml', import.meta.url), 'utf8'));
  const found = find(parseUiDump(xml ?? ''), { label: 'Network & internet' });
  expect(found).toHaveLength(1);
  expect(found[0]?.frame).toEqual({ x: 210, y: 684, w: 436, h: 71 });
});

test('a node scrolled under the screen edge (inverted bounds) is not on screen; a tap stays inside the screen', () => {
  const screen = { w: 1080, h: 2424 };
  const elements = parseUiDump(
    dumpXml(readFileSync(new URL('fixtures/android-settings-ui.xml', import.meta.url), 'utf8')) ?? '',
  );
  const storage = find(elements, { label: 'Storage' });
  expect(storage.map((e) => e.frame.h)).toEqual([-55]);
  expect(storage.filter((e) => visible(e, screen))).toEqual([]);
  const half = { type: '', label: '', id: '', prompt: false, frame: { x: 900, y: 2300, w: 400, h: 400 } };
  expect(centre(half, screen)).toEqual([990, 2362]);
  // Rounding never lands on the pixel past the edge.
  const edge = { ...half, frame: { x: 1078, y: 0, w: 3, h: 2 } };
  expect(centre(edge, screen)).toEqual([1079, 1]);
  // A one-pixel-wide node: rounding stays on the node, not the pixel after it.
  expect(centre({ ...half, frame: { x: 100, y: 100, w: 1, h: 10 } }, screen)).toEqual([100, 105]);
});

test('an Android resource id matches by its name alone, as Maestro does', () => {
  const e = { type: '', label: '', id: 'android:id/title', prompt: false, frame: { x: 0, y: 0, w: 1, h: 1 } };
  expect(find([e], { id: 'title' })).toHaveLength(1);
  expect(find([e], { id: 'android:id/title' })).toHaveLength(1);
  expect(find([e], { id: 'itle' })).toHaveLength(0);
});

test('a dump in landscape swaps the natural display size', () => {
  expect(oriented('<hierarchy rotation="1">', { w: 1080, h: 2424 })).toEqual({ w: 2424, h: 1080 });
  expect(oriented('<hierarchy rotation="0">', { w: 1080, h: 2424 })).toEqual({ w: 1080, h: 2424 });
});
