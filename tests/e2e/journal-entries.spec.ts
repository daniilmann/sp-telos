import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Task } from '@super-productivity/plugin-api';
import { EDIT_INTERVAL_MS } from '../../src/app/commands';
import { formatSaveTime } from '../../src/app/save-status';
import { canonicalJson, WIPE_KEY } from '../../src/core/records';
import * as native from './initiative-task.fixtures';
import * as host from './save-confirmation.fixtures';
import * as bench from './stand';
import type { Stand, StandProfile } from './stand';

const { expect, test } = bench;
const { form, load, pressEnter, draft, confirm, saved } = host;
const prefix = 'journal-entry:';
const button = (p: StandProfile, name: string) => host.button(p.frame, name);
const input = (p: StandProfile) => p.frame.getByRole('textbox', { name: /текст/i });
const picker = (p: StandProfile) => native.field(p.frame, 'Задача');
const row = (p: StandProfile, text: string) =>
  p.frame.getByRole('button').filter({ hasText: text.trim().replace(/\s+/g, ' ') });
const press = (p: StandProfile, name: string) => pressEnter(button(p, name));
type Write = { key: string; value: string; base: string };
type Version = { at: number; ver: string; createdAt?: number };
type Attempt = NonNullable<Parameters<Stand['newProfile']>[0]>;

async function open(p: StandProfile) {
  const name = { name: 'Дневник', exact: true };
  const section = p.frame
    .getByRole('button', name)
    .or(p.frame.getByRole('tab', name))
    .or(p.frame.getByRole('link', name));
  await expect(section, 'The installed Telos exposes the Дневник section').toBeVisible();
  await pressEnter(section);
  await expect(button(p, 'Новая запись')).toBeVisible();
}

async function clients(stand: Stand, attempt?: Attempt) {
  test.setTimeout(300_000);
  const author = await stand.newProfile(attempt);
  const reader = await stand.newProfile(attempt);
  await test.step('Prove the installed Telos and real SuperSync before looking for the journal', async () => {
    for (const p of [author, reader]) {
      await stand.connectSync(p);
      await native.ready(p);
    }
    const write = await host.create(author, 'Sync control ' + randomUUID());
    await confirm(author, write);
    await expect.poll(() => load(form(reader), write.key), { timeout: 30_000 }).toBe(write.value);
    await press(author, 'К списку');
  });
  await open(author);
  await open(reader);
  return { author, reader };
}

async function start(p: StandProfile) {
  await press(p, 'Новая запись');
  await expect(input(p)).toBeFocused();
}

async function onlyDraft(p: StandProfile) {
  const keys = await host.draftKeys(form(p));
  const journal = keys?.filter((key) => typeof key === 'string' && key.startsWith(prefix));
  expect(journal).toHaveLength(1);
  return journal![0] as string;
}

async function writeFrom(p: StandProfile, action: () => Promise<unknown>, base = 'absent') {
  const observed = await native.observePlans(p);
  await action();
  await expect.poll(observed.read).toHaveLength(1);
  const [plan] = (await observed.read()) as { writes: Write[] }[];
  expect(plan).toMatchObject({ origin: 'manual', v: 2, writes: [{ base }] });
  const write = plan!.writes[0]!;
  expect(write.key).toMatch(/^journal-entry:[\da-f-]{36}$/);
  await expect.poll(() => load(form(p), write.key)).toBe(write.value);
  await observed.dispose();
  return write;
}

function version(write: Write) {
  const { at, ver, createdAt } = JSON.parse(write.value) as Version;
  expect(ver).toMatch(/^[\da-f-]{36}$/);
  return { at, ver, createdAt };
}

function exactEntry(write: Write, text: string, link?: string, createdAt?: number) {
  const observed = version(write);
  expect(observed.createdAt).toEqual(createdAt ?? expect.any(Number));
  const expected = { v: 2, kind: 'journal-entry', ...observed, text, link };
  expect(write.value).toBe(canonicalJson(expected));
  return observed;
}

async function receive(p: StandProfile, write: Write, text?: string) {
  await expect.poll(() => load(form(p), write.key), { timeout: 60_000 }).toBe(write.value);
  expect((await host.status(form(p), [write.key])).keys[write.key]).toEqual({ state: 'unknown' });
  expect(await draft(form(p), write.key)).toBeUndefined();
  await expect(p.frame.getByText(saved)).toHaveCount(0);
  if (text) await expect(row(p, text).first()).toBeVisible();
}

async function add(p: StandProfile, text: string, label?: string) {
  await start(p);
  if (label) await native.choose(picker(p), label);
  const write = await writeFrom(p, () => input(p).fill(text));
  await confirm(p, write);
  await press(p, 'К списку');
  return write;
}

test('Create a journal entry and read it on a second client', async ({ stand }) => {
  const { author, reader } = await clients(stand);
  const text = '  Первая e\u0301\n\n <b data-journal-probe="literal">строка</b>  ';
  await author.page.clock.install();
  await start(author);
  const observed = await native.observePlans(author);
  await input(author).fill('  \n  ');
  await author.page.clock.runFor(EDIT_INTERVAL_MS * 2);
  await input(author).fill(text);
  await press(author, 'К списку');
  expect(await observed.read()).toEqual([]);
  await observed.dispose();
  expect(await draft(form(author), await onlyDraft(author))).toMatchObject({ fields: { text } });
  const first = await writeFrom(author, async () => {
    await press(author, 'Продолжить черновик');
    await expect(input(author)).toBeFocused();
    await expect(input(author)).toHaveValue(text);
  });
  await confirm(author, first);
  await press(author, 'К списку');
  const second = await add(author, text);
  const original = exactEntry(first, text);
  const newest = exactEntry(second, text);
  expect(first.key).not.toBe(second.key);
  for (const write of [first, second]) await receive(reader, write, text);
  await expect(row(reader, text)).toHaveCount(2);
  expect(await row(reader, text).allTextContents()).toEqual([text, text]);
  await expect(reader.frame.locator('[data-journal-probe="literal"]')).toHaveCount(0);
  const firstRow = Number(
    original.createdAt! < newest.createdAt! ||
      (first.key > second.key && original.createdAt === newest.createdAt),
  );
  const profiles = [author, reader];
  for (const p of profiles) await p.context.setOffline(true);
  const values: string[] = [];
  for (const [index, p] of profiles.entries()) {
    const edit = 'Concurrent text ' + String(index);
    await pressEnter(row(p, text).nth(firstRow));
    const write = await writeFrom(p, () => input(p).fill(edit), original.ver);
    expect(write.key).toBe(first.key);
    exactEntry(write, edit, undefined, original.createdAt);
    values.push(write.value);
  }
  for (const p of profiles) await p.context.setOffline(false);
  await expect(async () => {
    await host.sync(form(author));
    await host.sync(form(reader));
    const winner = await load(form(author), first.key);
    expect(values).toContain(winner);
    expect(await load(form(reader), first.key)).toBe(winner);
  }).toPass({ timeout: 30_000 });
  expect(await load(form(reader), second.key)).toBe(second.value);
});

type Entities<T> = { ids: string[]; entities: Record<string, T> };
type Backup = {
  data: {
    task: Entities<Task>;
    archiveYoung: { task: Entities<Task> };
    archiveOld: { task: Entities<Task> };
    project: Entities<{ taskIds: string[]; backlogTaskIds: string[] }>;
    pluginUserData: { id: string; data: string }[];
  };
};
const config = (p: StandProfile) => p.page.goto(new URL('/#/config', p.page.url()).href);
async function dump(p: StandProfile) {
  await config(p);
  return JSON.parse(await readFile(await bench.exportBackup(p.page), 'utf8')) as Backup;
}

async function restore(stand: Stand, p: StandProfile, data: Backup) {
  await config(p);
  const buffer = Buffer.from(JSON.stringify(data));
  await bench.importBackup(p.page, {
    name: 'synthetic.json',
    mimeType: 'application/json',
    buffer,
  });
  p.frame = await stand.openPlugin(p.page);
  await open(p);
}

function archive(backup: Backup, name: 'archiveYoung' | 'archiveOld', id: string) {
  const { task, project } = backup.data;
  const { [id]: original, ...remaining } = task.entities;
  const target = backup.data[name].task;
  const remove = (ids: string[]) => ids.filter((key) => key !== id);
  task.entities = remaining;
  task.ids = remove(task.ids);
  target.ids.push(id);
  target.entities[id] = { ...original!, isDone: true, doneOn: Date.now() };
  const parent = project.entities[original!.projectId!]!;
  parent.taskIds = remove(parent.taskIds);
  parent.backlogTaskIds = remove(parent.backlogTaskIds);
}

async function remove(p: StandProfile, write: Write, text: string) {
  await pressEnter(row(p, text));
  const deleteEntry = () => press(p, 'Удалить запись').then(() => press(p, 'Удалить'));
  const tombstone = await writeFrom(p, deleteEntry, version(write).ver);
  const { at, ver } = version(tombstone);
  expect(tombstone.key).toBe(write.key);
  expect(tombstone.value).toBe(canonicalJson({ v: 2, at, ver, deleted: true }));
  return tombstone;
}

test('Keep a journal reference through archive and backup import', async ({ stand }) => {
  const { author, reader } = await clients(stand);
  const id = await native.task(author, 'Synthetic task');
  const link = native.taskKey(id);
  const first = await add(author, 'Linked journal', 'Synthetic task');
  const kept = await add(author, 'Keep this reference', 'Synthetic task');
  exactEntry(first, 'Linked journal', link);
  const original = exactEntry(kept, 'Keep this reference', link);
  const renamed = 'Renamed synthetic task';
  await receive(reader, first, 'Linked journal');
  await native.updateTask(author, id, { title: renamed });
  await expect(reader.frame.getByText(renamed, { exact: true }).first()).toBeVisible();
  const contents = await dump(author);
  author.frame = await stand.openPlugin(author.page);
  await open(author);
  const imported = await stand.newProfile();
  for (const name of ['archiveYoung', 'archiveOld'] as const) {
    const archived = structuredClone(contents);
    archive(archived, name, id);
    await restore(stand, imported, archived);
    const tasks = await form(imported).evaluate(() => PluginAPI.getArchivedTasks());
    expect(tasks).toContainEqual(expect.objectContaining({ id, title: renamed }));
    await receive(imported, first, 'Linked journal');
    await expect(imported.frame.getByText(renamed).first()).toBeVisible();
  }
  await native.deleteTask(author, id);
  expect(await native.task(author, renamed)).not.toBe(id);
  await expect(reader.frame.getByText(/Недоступно/).first()).toBeVisible();
  await pressEnter(row(author, 'Keep this reference'));
  const changed = 'Keep the missing reference';
  const dangling = await writeFrom(author, () => input(author).fill(changed), original.ver);
  expect(dangling.key).toBe(kept.key);
  exactEntry(dangling, changed, link, original.createdAt);
  await confirm(author, dangling);
  await press(author, 'К списку');
  const tombstone = await remove(author, first, 'Linked journal');
  await receive(reader, dangling, changed);
  await receive(reader, tombstone);
  await expect(row(reader, 'Linked journal')).toHaveCount(0);
  await restore(stand, imported, await dump(author));
  await receive(imported, dangling, changed);
  await receive(imported, tombstone);
  await expect(row(imported, 'Linked journal')).toHaveCount(0);
  await expect(imported.frame.getByText(/Недоступно/).first()).toBeVisible();
  await pressEnter(row(imported, changed));
  const detach = () => picker(imported).selectOption('');
  const detached = await writeFrom(imported, detach, version(dangling).ver);
  expect(detached.key).toBe(dangling.key);
  exactEntry(detached, changed, undefined, original.createdAt);
  await native.restoreDeletedTask(stand, author, id, renamed);
  await open(author);
  await expect(author.frame.getByText(renamed).first()).toBeVisible();
  expect(await load(form(author), dangling.key)).toBe(dangling.value);
});

async function networkControl(p: StandProfile) {
  const blocked = await p.page.evaluate(async () => {
    const domain = 'journal-route-control.invalid';
    const socket = new globalThis.WebSocket('wss://' + domain);
    const close = new Promise<string>((resolve) => {
      socket.onopen = socket.onclose = ({ type }: Event) => {
        resolve(type);
      };
    });
    return Promise.all([globalThis.fetch('https://' + domain).catch(() => null), close]);
  });
  expect(blocked).toEqual([null, 'close']);
}

function bundle(zip: string) {
  const read = (name: string) =>
    execFileSync('/usr/bin/unzip', ['-p', zip, name], { encoding: 'utf8' });
  const fields = 'description iFrame id isSkipMenuEntry manifestVersion minSupVersion name version';
  const manifest = JSON.parse(read('manifest.json')) as object;
  expect(new Set(Object.keys(manifest))).toEqual(new Set(fields.split(' ')));
  const plugin = read('plugin.js');
  const iframe = read('index.html');
  const commands = /(?:\.cmd\s*(?:===|!==)|\bcmd\s*:)\s*"([^"]+)"/g;
  for (const code of [plugin, iframe]) {
    const seen = new Set(Array.from(code.matchAll(commands), (match) => match[1]));
    expect(seen).toEqual(new Set(['apply', 'compatibility', 'isApplying']));
    const withoutNamespaces = code.replace(/http:\/\/www\.w3\.org\/[^"' ]+/g, '');
    expect(withoutNamespaces).not.toMatch(/(?:src=|https?:|wss?:)\/\//);
  }
  const routes = plugin.match(/PluginAPI\.(?:register\w+|onMessage)(?=\()/g);
  expect(routes).toEqual(['PluginAPI.onMessage', 'PluginAPI.registerMenuEntry']);
  expect(iframe.match(/PluginAPI\.register\w+/g)).toEqual(['PluginAPI.registerHook']);
  expect(iframe).toMatch(/\.source\s*!==\s*window\.parent/);
}

async function corrupt(stand: Stand, attempt: Attempt, privateFields: string[]) {
  const p = await stand.newProfile(attempt);
  const contents = await dump(p);
  const key = prefix + randomUUID();
  const entityId = 'sp-telos:' + key;
  const raw = 'GZ1:!' + randomUUID();
  contents.data.pluginUserData.push({ id: entityId, data: raw });
  const diagnostics: string[] = [];
  p.page.on('console', (msg) => {
    if (msg.location().url === 'about:srcdoc') diagnostics.push(msg.text());
  });
  await restore(stand, p, contents);
  expect(await native.keys(p, key)).toContain(key);
  expect(await load(form(p), key)).toBeNull();
  await config(p);
  await p.page.getByRole('link', { name: 'Logs', exact: true }).click();
  const exported = await p.page.locator('dialog-logs textarea').inputValue();
  const logs = JSON.parse(exported) as { context: string; message: string; args: unknown[] }[];
  const failure = logs.filter(({ message }) => message.includes('failed to decode stored data'));
  expect(failure).toContainEqual(
    expect.objectContaining({
      context: 'plugin',
      args: [{ entityId, errName: 'InvalidCharacterError' }],
    }),
  );
  for (const field of [...privateFields, raw]) expect(exported).not.toContain(field);
  for (const field of [...privateFields, raw, key])
    expect(diagnostics.join('\n')).not.toContain(field);
}

async function rotate(p: StandProfile, { key, value }: Write) {
  const before = await host.deviceId(p.page);
  await bench.exportAndImport(p.page);
  await expect.poll(() => host.deviceId(p.page)).not.toBe(before);
  expect((await host.status(form(p), [key])).keys[key]).toEqual({ state: 'unknown' });
  await expect(p.frame.getByText(saved)).toHaveCount(0);
  expect(await load(form(p), key)).toBe(value);
}

async function wipe(author: StandProfile, reader: StandProfile) {
  await start(reader);
  await input(reader).fill('Pending synthetic wipe input');
  await press(reader, 'К списку');
  const key = await onlyDraft(reader);
  const ver = randomUUID();
  const marker = canonicalJson({ v: 2, ver, at: Date.now() });
  await form(author).evaluate(
    (_body, [key, raw]) => PluginAPI.persistDataSynced(raw!, key),
    [WIPE_KEY, marker],
  );
  await host.sync(form(author));
  await expect.poll(() => load(form(reader), WIPE_KEY), { timeout: 30_000 }).toBe(marker);
  const removeDrafts = button(reader, 'Удалить черновики');
  await expect(removeDrafts).toHaveCount(1);
  await press(reader, 'Обновить');
  await expect(removeDrafts).toHaveCount(1);
  await removeDrafts.click();
  await expect.poll(() => draft(form(reader), 'meta:last-handled-wipe')).toBe(ver);
  expect(await draft(form(reader), key)).toBeUndefined();
}

test('Recover journal input without assistant access', async ({ stand, pluginZip }) => {
  const attempts = { http: 0, websocket: 0 };
  const count: Attempt = (protocol, external) => {
    if (external) attempts[protocol]++;
  };
  const { author, reader } = await clients(stand, count);
  await networkControl(author);
  expect(attempts).toEqual({ http: 1, websocket: 1 });
  attempts.http = attempts.websocket = 0;
  bundle(pluginZip);
  const label = 'Private synthetic reference ' + randomUUID();
  const link = native.taskKey(await native.task(author, label));
  const text = 'Private synthetic draft ' + randomUUID();
  const p = await bench.openPluginPanel(author);
  await open(p);
  await p.context.setOffline(true);
  await start(p);
  await native.choose(picker(p), label);
  await input(p).fill(text);
  await press(p, 'К списку');
  const key = await onlyDraft(p);
  await expect(row(p, text)).toHaveCount(0);
  expect(await draft(form(p), key)).toMatchObject({ fields: { text, link } });
  await press(p, 'Продолжить черновик');
  await expect(input(p)).toHaveValue(text);
  await expect(p.frame.getByText(/на этом Mac/i)).toBeVisible();
  const hold = await host.pauseDraft(form(p), key, 'delete');
  try {
    const write = await writeFrom(p, async () => {
      await p.context.setOffline(false);
      await host.sync(form(p));
    });
    expect(write.key).toBe(key);
    exactEntry(write, text, link);
    await confirm(p, write);
    const receipt = (await host.status(form(p), [key])).keys[key];
    if (receipt?.state !== 'saved') throw new Error('Expected a host receipt');
    const zone = await p.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const time = formatSaveTime(receipt.savedAt, zone);
    await expect(p.frame.getByText('Сохранено в ' + time)).toBeVisible();
    await hold.entered();
    await receive(reader, write, text);
    await rotate(p, write);
    await hold.release();
    await expect.poll(hold.read).toMatchObject({ outcome: 'complete', deletes: 1 });
  } finally {
    await hold.release();
  }
  author.frame = await stand.openPlugin(author.page);
  await open(author);
  await wipe(author, reader);
  await corrupt(stand, count, [text, link, label, key]);
  expect(attempts).toEqual({ http: 0, websocket: 0 });
});
