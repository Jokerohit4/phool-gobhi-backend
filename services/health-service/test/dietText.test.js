import test from 'node:test';
import assert from 'node:assert/strict';
import { OPTIONS, SLOTS } from '../services/diet/dietCatalogue.js';
import { DAYS, NOTE_TEXT, buildDietDay } from '../services/diet/dietRoutine.js';
import { LIFESTYLE_GUIDE } from '../services/diet/lifestyleGuide.js';
import { localiseGuide, normaliseLang } from '../services/diet/dietText.js';
import hi from '../services/diet/dietText.hi.js';
import hinglish from '../services/diet/dietText.hinglish.js';

const LANGS = { hi, hinglish };
const foods = [...new Set(OPTIONS.flatMap((o) => o.items.map((i) => i.food)))];
const devanagari = /[ऀ-ॿ]/;
const filled = (s) => typeof s === 'string' && s.trim().length > 0;

test('language tags are understood', () => {
  assert.equal(normaliseLang('hi'), 'hi');
  assert.equal(normaliseLang('hi-IN,en;q=0.8'), 'hi');
  assert.equal(normaliseLang('hinglish'), 'hinglish');
  assert.equal(normaliseLang('hi_Latn'), 'hinglish');
  assert.equal(normaliseLang('en-US'), 'en');
  assert.equal(normaliseLang(undefined), 'en');
});

for (const [name, t] of Object.entries(LANGS)) {
  test(`${name}: every slot, day, note, option, food and guide point is translated`, () => {
    for (const s of SLOTS) for (const k of ['title', 'time', 'goal']) assert.ok(filled(t.slots?.[s.key]?.[k]), `slot ${s.key}.${k}`);
    assert.equal(t.days?.length, DAYS.length);
    DAYS.forEach((_, i) => { for (const k of ['theme', 'focus', 'movement', 'habit']) assert.ok(filled(t.days[i][k]), `day ${i}.${k}`); });
    for (const k of Object.keys(NOTE_TEXT)) assert.ok(filled(t.notes?.[k]), `note ${k}`);
    for (const o of OPTIONS) assert.ok(filled(t.options?.[o.id]), `option ${o.id}`);
    for (const f of foods) assert.ok(filled(t.foods?.[f]), `food ${f}`);
    for (const g of LIFESTYLE_GUIDE) {
      assert.ok(filled(t.guide?.[g.id]?.title) && filled(t.guide[g.id].summary), `guide ${g.id}`);
      assert.equal(t.guide[g.id].points?.length, g.points.length, `guide ${g.id} points`);
      for (const p of t.guide[g.id].points) assert.ok(filled(p));
    }
    const extra = Object.keys(t.options).filter((id) => !OPTIONS.some((o) => o.id === id));
    assert.deepEqual(extra, [], 'no translations for options that do not exist');
  });

  test(`${name}: no medicine names and no em dashes`, () => {
    const text = JSON.stringify(t).toLowerCase();
    for (const w of ['metformin', 'insulin', 'glimepiride', 'sitagliptin']) assert.ok(!text.includes(w), w);
    assert.ok(!text.includes('—'));
  });
}

test('Hindi is in Devanagari and Hinglish is in Roman script', () => {
  assert.ok(devanagari.test(hi.options['bf-oats']));
  assert.ok(devanagari.test(hi.guide['movement'].title));
  assert.ok(!devanagari.test(JSON.stringify(hinglish)), 'Hinglish must not contain Devanagari');
});

test('a day is localised, with grams instead of English household measures', () => {
  const en = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian' });
  const h = buildDietDay({ day: '2026-12-07', dietType: 'vegetarian', lang: 'hi' });
  assert.notEqual(h.theme, en.theme);
  assert.equal(h.theme, hi.days[0].theme);
  assert.deepEqual(h.slots.map((s) => s.key), en.slots.map((s) => s.key));
  assert.deepEqual(h.slots.map((s) => s.options.map((o) => o.id)), en.slots.map((s) => s.options.map((o) => o.id)));
  for (const s of h.slots) for (const o of s.options) {
    assert.equal(o.name, hi.options[o.id]);
    for (const i of o.items) { assert.equal(i.label, null); assert.ok(Object.values(hi.foods).includes(i.food), i.food); }
  }
  assert.deepEqual(h.notes, h.noteKeys.map((k) => hi.notes[k]));
  assert.equal(en.slots[1].options[0].items[0].label !== null, true);
});

test('the lifestyle guide is localised and falls back to English', () => {
  const g = localiseGuide('hinglish');
  assert.equal(g.sections.length, LIFESTYLE_GUIDE.length);
  assert.equal(g.sections[0].title, hinglish.guide[LIFESTYLE_GUIDE[0].id].title);
  assert.deepEqual(localiseGuide('en').sections.map((s) => s.title), LIFESTYLE_GUIDE.map((s) => s.title));
});
