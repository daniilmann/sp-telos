import { isPlan } from '../../src/core/plan';
import { decodeRecord, KR_VALUE_PREFIX } from '../../src/core/records';
import { field, ready, version, type Write } from './initiative-task.fixtures';
import { readOnlyJourney, savedState } from './quarter-review.fixtures';
import {
  annual,
  button,
  committedWrite,
  create,
  form,
  load,
  pressEnter,
  receipt,
  status,
  submit,
  sync,
} from './save-confirmation.fixtures';
import { expect, test, type StandProfile } from './stand';

const reviewTitle = 'Факты КР для закрытия квартала';
const quarter2025 = 'IV квартал 2025';
const quarter2026 = 'IV квартал 2026';
const choices = 'К выбору периода';
const cards = 'К списку';
const multiline = 'Reweighed the samples\n  Checked the calibration';
const lateAt = Date.UTC(2027, 1, 12, 15, 20);
const goals = ['Customer operations 2025', 'Customer operations 2026'] as const;

const chains = [
  {
    label: 'Q4',
    goal: goals[0],
    objective: 'Pilot audits',
    kr: 'Completed audits',
    fact: '18 audits',
  },
  {
    label: 'Q4',
    goal: goals[1],
    objective: 'Pilot service',
    kr: 'Answered calls',
    fact: '32 calls',
  },
  {
    label: '2026-Q4',
    goal: goals[1],
    objective: 'Sample checks',
    kr: 'Verified samples',
    fact: '0',
  },
  {
    label: '2026 Q4',
    goal: goals[1],
    objective: 'Customer visits',
    kr: 'Return visits',
    fact: '23 visits',
  },
  {
    label: ' 2026  q4 ',
    goal: goals[1],
    objective: 'Delivery checks',
    kr: 'Checked deliveries',
    fact: '41 deliveries',
  },
  {
    label: ' Осенний квартал ',
    goal: goals[1],
    objective: 'Autumn support',
    kr: 'Resolved issues',
    fact: '13 issues',
  },
  {
    label: 'Осенний квартал',
    goal: goals[1],
    objective: 'Autumn outreach',
    kr: 'New contacts',
    fact: '16 contacts',
  },
] as const;
type Chain = (typeof chains)[number];
const [pilotAudits, pilotService, samples, visits, deliveries, support, outreach] = chains;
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
  await pressEnter(button(profile.frame, cards));
  await expect(heading(profile, annual)).toBeVisible();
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
  await button(frame, 'Закрыть запись').click();
  await field(frame, 'Исход').selectOption({ label: 'Отменено' });
  await field(frame, 'Причина закрытия').fill('The pilot ended');
  const write = await submit(profile, title, 'Подтвердить закрытие');
  await expect(
    frame.getByText('Закрыто · Отменено. The pilot ended', { exact: true }),
  ).toBeVisible();
  return write;
}

async function captureMeasurement(profile: StandProfile, at?: number) {
  const capture = await profile.frame.owner().evaluateHandle((element, fixedAt) => {
    const iframe = element as HTMLIFrameElement;
    const source = iframe.contentWindow;
    const clock = (source as (Window & typeof globalThis) | null)?.Date;
    if (!source || !clock) throw new Error('Plugin iframe has no window');
    const now = clock.now;
    const listener = new AbortController();
    const result: { plan?: unknown } = {};
    window.addEventListener(
      'message',
      (
        event: MessageEvent<{
          type?: string;
          message?: { cmd?: string; plan?: unknown };
        } | null>,
      ) => {
        if (event.origin !== location.origin || event.source !== source) return;
        if (event.data?.type !== 'PLUGIN_MESSAGE' || event.data.message?.cmd !== 'apply') return;
        result.plan = event.data.message.plan;
        listener.abort();
      },
      { signal: listener.signal },
    );
    if (fixedAt !== undefined) clock.now = () => fixedAt;
    return {
      result,
      restore() {
        clock.now = now;
        listener.abort();
      },
    };
  }, at);
  try {
    await pressEnter(button(profile.frame, 'Внести'));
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
  await expect.poll(() => load(form(profile), write.key)).toBe(write.value);
  await committedWrite(profile, write);
  const body = form(profile);
  await expect(async () => {
    await sync(body);
    expect((await status(body, [write.key])).keys[write.key]).toEqual(receipt(write.value));
  }).toPass({ timeout: 20_000 });
  await expect(input).toHaveValue('');
  return write;
}

async function createChain(profile: StandProfile, chain: Chain, goalKey: string) {
  const { frame } = profile;
  await openCreate(profile, 'Objectives');
  await field(frame, 'Квартал').fill(chain.label);
  await field(frame, 'Годовая цель').selectOption(goalKey);
  let parent = await submit(profile, chain.objective);
  expect(version(parent).record).toMatchObject({ annualGoalKey: goalKey, quarter: chain.label });
  await backToCards(profile);

  await openCreate(profile, 'Ключевые результаты');
  await field(frame, 'Objective').selectOption(parent.key);
  await field(frame, 'Исходное значение').fill('5');
  await field(frame, 'Целевое значение').fill('10');
  await field(frame, 'Источник данных').fill('Audit log');
  let kr = await submit(profile, chain.kr);
  const facts = [await recordFact(profile, kr.key, chain.fact)];
  if (chain === samples) {
    facts.push(await recordFact(profile, kr.key, '12,5 кг'));
    facts.push(await recordFact(profile, kr.key, multiline, lateAt));
    facts.push(await recordFact(profile, kr.key, multiline, lateAt));
  }
  if (chain === deliveries) kr = await closeRecord(profile, chain.kr);
  await backToCards(profile);
  if (chain === deliveries) {
    await pressEnter(button(frame, chain.objective));
    parent = await closeRecord(profile, chain.objective);
    await backToCards(profile);
  }
  return { parent, kr, facts };
}

async function checkLateFacts(profile: StandProfile, writes: readonly Write[]) {
  const duplicates = writes.filter((write) => version(write).at === lateAt);
  expect(duplicates).toHaveLength(2);
  expect(duplicates[0]!.key).not.toBe(duplicates[1]!.key);
  const ats = await Promise.all(
    duplicates.map(async ({ key }) => {
      const value = await load(form(profile), key);
      if (value === null) throw new Error('Missing measurement ' + key);
      const stored = version({ key, value });
      expect(stored.record).toMatchObject({ kind: 'kr-value', value: multiline });
      return stored.at;
    }),
  );
  expect(ats).toEqual([lateAt, lateAt]);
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
    await expect(section).toBeVisible();
    await expect(section.getByRole('heading')).toHaveText([chain.objective, chain.kr]);
    await expect(section.getByText(chain.goal)).toBeVisible();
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
  const lateTime = await form(profile).evaluate(
    (_body, at) =>
      new Intl.DateTimeFormat('ru-RU', {
        hour: '2-digit',
        minute: '2-digit',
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
  await pressEnter(
    objective(profile, chain).getByRole('button', { name: 'Уточнить период', exact: true }),
  );
  await expect(heading(profile, chain.objective)).toBeVisible();
  const label = field(profile.frame, 'Квартал');
  await expect(label).toHaveValue('Q4');
  await label.fill(quarter);
  const write = await submit(profile, chain.objective);
  expect(write.key).toBe(original.key);
  expect(version(write).record).toEqual({ ...version(original).record, quarter });
  await pressEnter(button(profile.frame, cards));
  await expect(review(profile)).toBeVisible();
  return write;
}

test('Show recorded facts at quarter close', async ({ stand }) => {
  test.setTimeout(240_000);
  const profile = await stand.newProfile();
  await stand.connectSync(profile);
  await ready(profile);
  const { frame } = profile;
  const { annualWrites, records, primaryFacts } =
    await test.step('Create goals and record independent facts in their cards', async () => {
      const annualWrites = new Map<string, Write>();
      for (const title of goals) {
        annualWrites.set(title, await create(profile, title));
        await backToCards(profile);
      }
      const records = new Map<Chain, Awaited<ReturnType<typeof createChain>>>();
      for (const chain of chains) {
        records.set(chain, await createChain(profile, chain, annualWrites.get(chain.goal)!.key));
      }
      const primaryFacts = records.get(samples)!.facts;
      await checkLateFacts(profile, primaryFacts);
      return { annualWrites, records, primaryFacts };
    });
  const original = [
    ...annualWrites.values(),
    ...[...records.values()].flatMap(({ parent, kr, facts }) => [parent, kr, ...facts]),
  ];
  await expect
    .poll(() => savedState(profile))
    .toEqual({
      entries: Object.fromEntries(original.map(({ key, value }) => [key, value])),
      wipe: null,
    });

  const entry = button(frame, reviewTitle);
  await expect(entry, 'Quarter closing entry on the goals screen').toBeVisible();

  await test.step('Choose among explicit periods and exact reference labels', async () => {
    await readOnlyJourney(profile, async (refresh) => {
      await pressEnter(entry);
      await expect(
        review(profile).getByRole('heading', { name: 'Метки без года', exact: true }),
      ).toBeVisible();
      await expect(reviewButton(profile, quarter2026)).toHaveCount(1);
      await expect(reviewButton(profile, quarter2025)).toHaveCount(0);
      await expectChains(profile, []);

      const autumn = reviewButton(profile, outreach.label);
      await expect(autumn).toHaveCount(2);
      for (const chain of [support, outreach]) {
        const labels = await autumn.allTextContents();
        expect(labels).toEqual(expect.arrayContaining([support.label, outreach.label]));
        await pressEnter(autumn.nth(labels.indexOf(chain.label)));
        await expectChains(profile, [chain]);
        await pressEnter(reviewButton(profile, choices));
        await expect(autumn).toHaveCount(2);
        await expectChains(profile, []);
      }

      await pressEnter(reviewButton(profile, quarter2026));
      await expectChains(profile, canonical2026);
      await refresh();
      await expectChains(profile, canonical2026);
      await expectSampleFacts(profile, primaryFacts);
      await pressEnter(reviewButton(profile, choices));
      await pressEnter(reviewButton(profile, 'Q4'));
      await expectChains(profile, [pilotAudits, pilotService]);
      await expect(
        review(profile).getByText(/только справочно|справочн.*не .*закрыти/iu),
      ).toBeVisible();
    });
  });

  await test.step('Clarify both Q4 associations in the existing Objective editor', async () => {
    const older = await clarify(profile, pilotAudits, '2025-Q4', records.get(pilotAudits)!.parent);
    await expectChains(profile, [pilotService]);
    const newer = await clarify(
      profile,
      pilotService,
      '2026-Q4',
      records.get(pilotService)!.parent,
    );
    const refined = new Map(original.map(({ key, value }) => [key, value]));
    for (const { key, value } of [older, newer]) refined.set(key, value);
    await expect
      .poll(() => savedState(profile))
      .toEqual({ entries: Object.fromEntries(refined), wipe: null });
  });

  await test.step('Read each year separately and return to the cards with the keyboard', async () => {
    await readOnlyJourney(profile, async (refresh) => {
      await refresh();
      await pressEnter(reviewButton(profile, choices));
      await expect(reviewButton(profile, 'Q4')).toHaveCount(0);
      await pressEnter(reviewButton(profile, quarter2025));
      await expectChains(profile, [pilotAudits]);
      await pressEnter(reviewButton(profile, choices));
      await pressEnter(reviewButton(profile, quarter2026));
      await expectChains(profile, [...canonical2026, pilotService]);
      await expectSampleFacts(profile, primaryFacts);
      await expect(review(profile).getByRole('progressbar')).toHaveCount(0);
      await expect(
        review(profile).getByText(
          /оценк|ранг|балл|прогресс|достигнуто|сохранено|сохранение не подтверждено/iu,
        ),
      ).toHaveCount(0);
      await backToCards(profile);
      await pressEnter(entry);
      await expectChains(profile, [...canonical2026, pilotService]);
      await backToCards(profile);
    });
    await pressEnter(button(frame, samples.kr));
    await expect(heading(profile, samples.kr)).toBeVisible();
    await expect(field(frame, 'Фактическое значение')).toBeEditable();
  });
});
