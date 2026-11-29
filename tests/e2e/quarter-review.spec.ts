import { isPlan } from '../../src/core/plan';
import { decodeRecord, KR_VALUE_PREFIX } from '../../src/core/records';
import { expectBytes, field, keys, ready, version, type Write } from './initiative-task.fixtures';
import { readOnlyJourney, savedState } from './quarter-review.fixtures';
import * as host from './save-confirmation.fixtures';
import { expect, test, type StandProfile } from './stand';

const reviewTitle = 'Факты КР для закрытия квартала';
const quarter2025 = 'IV квартал 2025';
const quarter2026 = 'IV квартал 2026';
const choices = 'К выбору периода';
const cards = 'К списку';
const multiline = 'Reweighed the samples\n  Checked the calibration';
const lateAt = Date.UTC(2027, 1, 12, 15, 20);
const goals = ['Customer operations 2025', 'Customer operations 2026'] as const;

function chain(
  label: string,
  objective: string,
  kr: string,
  fact: string,
  goal: string = goals[1],
) {
  return { label, goal, objective, kr, fact };
}
const pilotAudits = chain('Q4', 'Pilot audits', 'Completed audits', '18 audits', goals[0]);
const pilotService = chain('Q4', 'Pilot service', 'Answered calls', '32 calls');
const samples = chain('2026-Q4', 'Sample checks', 'Verified samples', '0');
const visits = chain('2026 Q4', 'Customer visits', 'Return visits', '23 visits');
const deliveries = chain(' 2026  q4 ', 'Delivery checks', 'Checked deliveries', '41 deliveries');
const support = chain(' Осенний квартал ', 'Autumn support', 'Resolved issues', '13 issues');
const outreach = chain('Осенний квартал', 'Autumn outreach', 'New contacts', '16 contacts');
const chains = [pilotAudits, pilotService, samples, visits, deliveries, support, outreach];
type Chain = ReturnType<typeof chain>;
const canonical2026 = [samples, visits, deliveries];

const heading = ({ frame }: StandProfile, name: string) =>
  frame.getByRole('heading', { name, exact: true });
const review = ({ frame }: StandProfile) =>
  frame.getByRole('region', { name: reviewTitle, exact: true });
const objective = (profile: StandProfile, chain: Chain) =>
  review(profile).getByRole('region', { name: chain.objective, exact: true });
const reviewButton = (profile: StandProfile, name: string) =>
  review(profile).getByRole('button', { name, exact: true });

async function backToCards(profile: StandProfile) {
  await host.pressEnter(host.button(profile.frame, cards));
  await expect(heading(profile, host.annual)).toBeVisible();
}

async function openCreate(profile: StandProfile, title: string) {
  await profile.frame
    .locator('section')
    .filter({ has: heading(profile, title) })
    .getByRole('button', { name: 'Создать', exact: true })
    .click();
}

async function closeRecord(profile: StandProfile, title: string) {
  const { frame } = profile;
  await host.button(frame, 'Закрыть запись').click();
  await field(frame, 'Исход').selectOption({ label: 'Отменено' });
  await field(frame, 'Причина закрытия').fill('The pilot ended');
  const write = await host.submit(profile, title, 'Подтвердить закрытие');
  await expect(
    frame.getByText('Закрыто · Отменено. The pilot ended', { exact: true }),
  ).toBeVisible();
  return write;
}

function observeTraffic(profile: StandProfile, at?: number) {
  return host.form(profile).evaluateHandle((_body, fixedAt) => {
    const now = Date.now;
    const listener = new AbortController();
    const result = { plan: undefined as unknown, applies: 0, persisted: 0 };
    const parent = window.parent;
    type Payload = { type?: string; hook?: string; message?: { cmd?: string; plan?: unknown } };
    function onMessage({ origin, source, data }: MessageEvent<Payload | null>) {
      if (origin !== parent.location.origin) return;
      if (source === window && data?.type === 'PLUGIN_MESSAGE' && data.message?.cmd === 'apply') {
        result.applies++;
        result.plan = data.message.plan;
      }
      if (source !== parent || data?.type !== 'PLUGIN_HOOK_EVENT') return;
      if (data.hook === 'persistedDataChanged') result.persisted++;
    }
    window.addEventListener('message', onMessage, { signal: listener.signal });
    parent.addEventListener('message', onMessage, { signal: listener.signal });
    if (fixedAt !== undefined) Date.now = () => fixedAt;
    return {
      result,
      restore: () => {
        Date.now = now;
        listener.abort();
      },
    };
  }, at);
}

async function captureMeasurement(profile: StandProfile, at?: number) {
  const capture = await observeTraffic(profile, at);
  try {
    await host.pressEnter(host.button(profile.frame, 'Внести'));
    await expect.poll(() => capture.evaluate(({ result }) => result.plan)).toBeDefined();
    const plan = await capture.evaluate(({ result }) => result.plan);
    if (!isPlan(plan)) throw new Error('Expected a measurement plan from the card');
    return plan;
  } finally {
    await capture.evaluate((state) => {
      state.restore();
    });
    await capture.dispose();
  }
}

async function recordFact(profile: StandProfile, krKey: string, value: string, at?: number) {
  const input = field(profile.frame, 'Фактическое значение');
  await input.fill(value);
  await expect(input).toHaveValue(value);
  const plan = await captureMeasurement(profile, at);
  expect(plan.origin).toBe('manual');
  expect(plan.writes).toHaveLength(1);
  const write = plan.writes[0]!;
  expect(write.key.startsWith(KR_VALUE_PREFIX)).toBe(true);
  expect(write.base).toBe('absent');
  expect(version(write).record).toMatchObject({ kind: 'kr-value', krKey, value });
  await expect.poll(() => host.load(host.form(profile), write.key)).toBe(write.value);
  await host.committedWrite(profile, write);
  const body = host.form(profile);
  await expect(async () => {
    await host.sync(body);
    expect((await host.status(body, [write.key])).keys[write.key]).toEqual(
      host.receipt(write.value),
    );
  }).toPass({ timeout: 20_000 });
  await expect(input).toHaveValue('');
  return write;
}

async function createParents(profile: StandProfile, chain: Chain, goalKey: string) {
  const { frame } = profile;
  await openCreate(profile, 'Objectives');
  await field(frame, 'Квартал').fill(chain.label);
  await field(frame, 'Годовая цель').selectOption(goalKey);
  const parent = await host.submit(profile, chain.objective);
  expect(version(parent).record).toMatchObject({ annualGoalKey: goalKey, quarter: chain.label });
  await backToCards(profile);

  await openCreate(profile, 'Ключевые результаты');
  await field(frame, 'Objective').selectOption(parent.key);
  await field(frame, 'Исходное значение').fill('5');
  await field(frame, 'Целевое значение').fill('10');
  await field(frame, 'Источник данных').fill('Audit log');
  return { parent, kr: await host.submit(profile, chain.kr) };
}

async function createChain(profile: StandProfile, chain: Chain, goalKey: string) {
  let { parent, kr } = await createParents(profile, chain, goalKey);
  const facts = [await recordFact(profile, kr.key, chain.fact)];
  if (chain === samples) {
    facts.push(await recordFact(profile, kr.key, '12,5 кг'));
    facts.push(await recordFact(profile, kr.key, multiline, lateAt));
    facts.push(await recordFact(profile, kr.key, multiline, lateAt));
  }
  if (chain === deliveries) kr = await closeRecord(profile, chain.kr);
  await backToCards(profile);
  if (chain === deliveries) {
    await host.pressEnter(host.button(profile.frame, chain.objective));
    parent = await closeRecord(profile, chain.objective);
    await backToCards(profile);
  }
  return { parent, kr, facts };
}

async function checkLateFacts(profile: StandProfile, writes: readonly Write[]) {
  const duplicates = writes.filter((write) => version(write).at === lateAt);
  expect(duplicates).toHaveLength(2);
  expect(duplicates[0]!.key).not.toBe(duplicates[1]!.key);
  for (const { key } of duplicates) {
    const value = await host.load(host.form(profile), key);
    if (value === null) throw new Error('Missing measurement ' + key);
    const stored = version({ key, value });
    expect(stored.record).toMatchObject({ kind: 'kr-value', value: multiline });
    expect(stored.at).toBe(lateAt);
  }
}

async function expectParent(profile: StandProfile, chain: Chain) {
  const section = objective(profile, chain);
  await expect(section.getByRole('heading')).toHaveText([chain.objective, chain.kr]);
  await expect(section.getByText(chain.goal)).toBeVisible();
}

async function expectChains(profile: StandProfile, expected: readonly Chain[]) {
  const expectedTitles = new Set(expected.map(({ objective }) => objective));
  for (const chain of chains) {
    const section = objective(profile, chain);
    if (!expectedTitles.has(chain.objective)) {
      await expect(section).toHaveCount(0);
      await expect(review(profile).getByText(chain.fact, { exact: true })).toHaveCount(0);
      continue;
    }
    await expectParent(profile, chain);
    await expect(section.getByText(chain.fact, { exact: true })).toBeVisible();
  }
  await expect(review(profile).getByRole('region')).toHaveCount(expected.length);
}

async function expectSampleFacts(profile: StandProfile, writes: readonly Write[]) {
  const section = objective(profile, samples);
  const ordered = writes
    .map(({ key, value }) => {
      const parsed = decodeRecord(key, value);
      if (!parsed.ok || !('kind' in parsed.value) || parsed.value.kind !== 'kr-value') {
        throw new Error('Expected a KR fact');
      }
      return { key, ...parsed.value };
    })
    .sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  const lateTime = await host.form(profile).evaluate(
    (_body, at) =>
      new Intl.DateTimeFormat('ru-RU', {
        timeStyle: 'short',
        hourCycle: 'h23',
      }).format(at),
    lateAt,
  );
  const rows = section.getByRole('listitem');
  await expect(rows).toHaveCount(ordered.length);
  for (const [index, fact] of ordered.entries()) {
    const row = rows.nth(index);
    const value = row.getByText(fact.value, { exact: true });
    await expect(value).toBeVisible();
    expect(await value.textContent()).toBe(fact.value);
    const time = row.getByText(/^Внесено[\s:·]/u);
    await expect(time).toBeVisible();
    if (fact.at === lateAt) await expect(time).toContainText(lateTime);
  }
  await expect(section.getByText(multiline, { exact: true })).toHaveCount(2);
}

async function clarify(profile: StandProfile, chain: Chain, quarter: string, original: Write) {
  await host.pressEnter(
    objective(profile, chain).getByRole('button', { name: 'Уточнить период', exact: true }),
  );
  await expect(heading(profile, chain.objective)).toBeVisible();
  const label = field(profile.frame, 'Квартал');
  await expect(label).toHaveValue('Q4');
  await label.fill(quarter);
  const write = await host.submit(profile, chain.objective);
  expect(write.key).toBe(original.key);
  expect(version(write).record).toEqual({ ...version(original).record, quarter });
  await host.pressEnter(host.button(profile.frame, cards));
  await expect(review(profile)).toBeVisible();
  return write;
}

test('Show recorded facts at quarter close', async ({ stand }) => {
  test.setTimeout(240_000);
  const profile = await stand.newProfile();
  await stand.connectSync(profile);
  await ready(profile);
  const { frame } = profile;
  // Create both years and capture the exact source records before opening the review.
  const annualWrites = new Map<string, Write>();
  for (const title of goals) {
    annualWrites.set(title, await host.create(profile, title));
    await backToCards(profile);
  }
  const records = new Map<Chain, Awaited<ReturnType<typeof createChain>>>();
  for (const chain of chains) {
    records.set(chain, await createChain(profile, chain, annualWrites.get(chain.goal)!.key));
  }
  const primaryFacts = records.get(samples)!.facts;
  await checkLateFacts(profile, primaryFacts);
  const original = [...annualWrites.values()];
  for (const { parent, kr, facts } of records.values()) original.push(parent, kr, ...facts);
  const entries = Object.fromEntries(original.map(({ key, value }) => [key, value]));
  await expect.poll(() => savedState(profile)).toEqual({ entries, wipe: null });

  const entry = host.button(frame, reviewTitle);
  await expect(entry, 'Quarter closing entry on the goals screen').toBeVisible();

  // Choose among explicit periods and exact reference labels.
  await readOnlyJourney(profile, async (refresh) => {
    await host.pressEnter(entry);
    await expect(heading(profile, 'Метки без года')).toBeVisible();
    await expect(reviewButton(profile, quarter2026)).toHaveCount(1);
    await expect(reviewButton(profile, quarter2025)).toHaveCount(0);
    await expectChains(profile, []);

    const autumn = reviewButton(profile, outreach.label);
    await expect(autumn).toHaveCount(2);
    for (const chain of [support, outreach]) {
      const labels = await autumn.allTextContents();
      expect(labels).toEqual(expect.arrayContaining([support.label, outreach.label]));
      await host.pressEnter(autumn.nth(labels.indexOf(chain.label)));
      await expectChains(profile, [chain]);
      await host.pressEnter(reviewButton(profile, choices));
      await expect(autumn).toHaveCount(2);
      await expectChains(profile, []);
    }

    await host.pressEnter(reviewButton(profile, quarter2026));
    await expectChains(profile, canonical2026);
    await refresh();
    await expectChains(profile, canonical2026);
    await expectSampleFacts(profile, primaryFacts);
    await host.pressEnter(reviewButton(profile, choices));
    await host.pressEnter(reviewButton(profile, 'Q4'));
    await expectChains(profile, [pilotAudits, pilotService]);
    const notice = review(profile).getByText(/только справочно|справочн.*не .*закрыти/iu);
    await expect(notice).toBeVisible();
  });

  const updated = { ...entries };
  for (const [chain, quarter] of [
    [pilotAudits, '2025-Q4'],
    [pilotService, '2026-Q4'],
  ] as const) {
    const write = await clarify(profile, chain, quarter, records.get(chain)!.parent);
    updated[write.key] = write.value;
    if (chain === pilotAudits) await expectChains(profile, [pilotService]);
  }
  await expect.poll(() => savedState(profile)).toEqual({ entries: updated, wipe: null });

  // Read each year separately and return to the cards with the keyboard.
  await readOnlyJourney(profile, async (refresh) => {
    await refresh();
    await host.pressEnter(reviewButton(profile, choices));
    await expect(reviewButton(profile, 'Q4')).toHaveCount(0);
    await host.pressEnter(reviewButton(profile, quarter2025));
    await expectChains(profile, [pilotAudits]);
    await host.pressEnter(reviewButton(profile, choices));
    await host.pressEnter(reviewButton(profile, quarter2026));
    await expectChains(profile, [...canonical2026, pilotService]);
    await expectSampleFacts(profile, primaryFacts);
    await expect(review(profile).getByRole('progressbar')).toHaveCount(0);
    await expect(
      review(profile).getByText(
        /оценк|ранг|балл|прогресс|достигнуто|сохранено|сохранение не подтверждено/iu,
      ),
    ).toHaveCount(0);
    await backToCards(profile);
    await host.pressEnter(entry);
    await expectChains(profile, [...canonical2026, pilotService]);
    await backToCards(profile);
  });
  await host.pressEnter(host.button(frame, samples.kr));
  await expect(heading(profile, samples.kr)).toBeVisible();
  await expect(field(frame, 'Фактическое значение')).toBeEditable();
});

test('Refresh quarter facts on two devices', async ({ stand }) => {
  const { a, b } = await host.pair(stand);
  await Promise.all([ready(a), ready(b)]);
  const goal = await host.create(a, goals[1]);
  await backToCards(a);
  const delivered = chain('2026-Q2', 'Spring audits', 'Completed audits', '18 audits');
  const retained = chain('2026-Q2', 'Spring service', 'Answered calls', '32 calls');
  const first = await createParents(a, delivered, goal.key);
  await backToCards(a);
  const second = await createParents(a, retained, goal.key);
  const readable = await recordFact(a, second.kr.key, retained.fact);
  await backToCards(a);
  await host.pull(b, readable.key, readable.value);
  const parents = [goal, first.parent, first.kr, second.parent, second.kr];
  const expectParents = () => Promise.all([expectParent(b, delivered), expectParent(b, retained)]);
  const newFact = objective(b, delivered).getByText(delivered.fact, { exact: true });
  const oldFact = objective(b, retained).getByText(retained.fact, { exact: true });
  const traffic = await observeTraffic(b);
  await readOnlyJourney(b, async () => {
    await host.pressEnter(host.button(b.frame, reviewTitle));
    await expect(heading(b, 'II квартал 2026')).toBeVisible();
    await expectParents();
    await expect(oldFact).toBeVisible();
    await expect(newFact).toHaveCount(0);
    expect(await keys(b, KR_VALUE_PREFIX)).toEqual([readable.key]);
  });
  const beforeDelivery = await traffic.evaluate(({ result }) => result.persisted);
  await host.pressEnter(host.button(a.frame, delivered.kr));
  const received = await recordFact(a, first.kr.key, delivered.fact);
  await test.step('Show the delivered fact before the first manual refresh', async () => {
    await host.pull(b, received.key, received.value);
    await expect
      .poll(() => traffic.evaluate(({ result }) => result.persisted))
      .toBeGreaterThan(beforeDelivery);
    await expect(newFact).toBeVisible();
    await expect(review(b).getByRole('listitem')).toHaveCount(2);
  });
  expect(new Set(await keys(b, KR_VALUE_PREFIX))).toEqual(new Set([received.key, readable.key]));
  await expectBytes(b, [...parents, received, readable]);
  await readOnlyJourney(b, async (refresh) => {
    const refusal = await host.form(b).evaluateHandle((_body, key) => {
      const read = PluginAPI.loadSyncedData;
      PluginAPI.loadSyncedData = async (requested) => {
        if (requested !== key) return read.call(PluginAPI, requested);
        throw new Error('Test refusal for one listed fact');
      };
      return () => {
        PluginAPI.loadSyncedData = read;
      };
    }, received.key);
    const incomplete = review(b).getByText(/^Данные неполны\.?$/u);
    try {
      await refresh();
      await expect(newFact).toHaveCount(0);
      await expect(oldFact).toBeVisible();
      await expectParents();
      await expect(incomplete).toBeVisible();
      await expect(host.button(b.frame, 'Обновить')).toBeEnabled();
      await expect(review(b).getByText(/нет внесённых фактов/iu)).toHaveCount(0);
    } finally {
      await refusal.evaluate((restore) => {
        restore();
      });
      await refusal.dispose();
    }
    await refresh();
    await expect(newFact).toBeVisible();
    await expect(oldFact).toBeVisible();
    await expect(review(b).getByRole('listitem')).toHaveCount(2);
    await expect(incomplete).toHaveCount(0);
    await backToCards(b);
  }).finally(async () => {
    expect(await traffic.evaluate(({ result }) => result.applies)).toBe(0);
  });
});
