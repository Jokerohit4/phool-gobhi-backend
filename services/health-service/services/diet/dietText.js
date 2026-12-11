// Hindi and Hinglish text for the diet routine and lifestyle guide.
//
// English is the source and the fallback: any key a language file does not
// cover is shown in English rather than left blank. The Hindi and Hinglish
// here were drafted, not written by a native speaker, and need a native read
// before public release (same status as the routine catalogue's translations).

import { LIFESTYLE_GUIDE, LIFESTYLE_GUIDE_VERSION } from './lifestyleGuide.js';
import { GROUP_TITLES } from './shoppingList.js';
import hi from './dietText.hi.js';
import hinglish from './dietText.hinglish.js';

const TEXT = { hi, hinglish };

/** 'hi' | 'hinglish' | 'en' from a query value or Accept-Language style tag. */
export function normaliseLang(value) {
  const v = String(value ?? '').toLowerCase().replace(/_/g, '-').split(/[;,]/)[0].trim();
  if (v === 'hinglish' || v === 'hi-latn') return 'hinglish';
  if (v === 'hi' || v.startsWith('hi-')) return 'hi';
  return 'en';
}

const pick = (table, key, fallback) => (typeof table?.[key] === 'string' && table[key] ? table[key] : fallback);

/** Applies a language to a built day. English is returned untouched. */
export function localiseDay(day, lang) {
  const t = TEXT[normaliseLang(lang)];
  if (!t) return day;
  const d = t.days?.[day.dayIndex] ?? {};
  return {
    ...day,
    theme: pick(d, 'theme', day.theme),
    focus: pick(d, 'focus', day.focus),
    movement: pick(d, 'movement', day.movement),
    habit: pick(d, 'habit', day.habit),
    notes: day.noteKeys.map((k, i) => pick(t.notes, k, day.notes[i])),
    slots: day.slots.map((s) => ({
      ...s,
      title: pick(t.slots?.[s.key], 'title', s.title),
      time: pick(t.slots?.[s.key], 'time', s.time),
      goal: pick(t.slots?.[s.key], 'goal', s.goal),
      options: s.options.map((o) => ({
        ...o,
        name: pick(t.options, o.id, o.name),
        // A household measure ("2 idli") is only given in English; in other
        // languages the grams are shown instead.
        items: o.items.map((i) => ({ ...i, food: pick(t.foods, i.food, i.food), label: null })),
      })),
    })),
  };
}

/** A shopping-list group with its title and food names in `lang`. */
export function localiseGroup(group, lang) {
  const t = TEXT[normaliseLang(lang)];
  return {
    ...group,
    title: pick(t?.groups, group.key, GROUP_TITLES[group.key] ?? group.title),
    items: group.items.map((i) => ({ ...i, name: pick(t?.foods, i.food, i.food) })),
  };
}

export function localiseFood(food, lang) {
  return pick(TEXT[normaliseLang(lang)]?.foods, food, food);
}

export function localiseGuide(lang) {
  const t = TEXT[normaliseLang(lang)];
  return {
    version: LIFESTYLE_GUIDE_VERSION,
    sections: LIFESTYLE_GUIDE.map((s) => {
      const g = t?.guide?.[s.id];
      return {
        ...s,
        title: pick(g, 'title', s.title),
        summary: pick(g, 'summary', s.summary),
        points: s.points.map((p, i) => (typeof g?.points?.[i] === 'string' && g.points[i] ? g.points[i] : p)),
      };
    }),
  };
}
