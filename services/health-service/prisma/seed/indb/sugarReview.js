// Reads a nutritionist's filled-in sugar-review.csv and decides which rows may
// be written. Pure: no database, so the rules are testable on their own.
//
// A row is accepted only when it names a food, carries a number between 0 and
// 100 for free sugar per 100 g AND a source, and the number does not exceed the
// food's carbohydrate (free sugar is a part of carbohydrate). Anything else is
// reported, never guessed at.

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export function reviewDecisions(csvText, carbsByName = new Map()) {
  const [header, ...body] = parseCsv(csvText);
  if (!header) return { accepted: [], rejected: [] };
  const col = (name) => header.indexOf(name);
  const iName = col('starter_food');
  const iValue = col('free_sugar_g_per_100g');
  const iSource = col('source');
  if ([iName, iValue, iSource].includes(-1)) throw new Error('Not a sugar-review sheet: missing columns.');
  const accepted = [];
  const rejected = [];
  for (const r of body) {
    const name = (r[iName] || '').trim();
    const raw = (r[iValue] || '').trim();
    if (!raw) continue; // not decided yet
    const value = Number(raw);
    const source = (r[iSource] || '').trim();
    const carbs = carbsByName.get(name.toLowerCase());
    let why = null;
    if (!Number.isFinite(value) || value < 0 || value > 100) why = 'value must be 0 to 100';
    else if (!source) why = 'a source is required';
    else if (carbs != null && value > carbs + 0.05) why = `free sugar ${value} exceeds carbohydrate ${carbs}`;
    if (why) rejected.push({ name, why }); else accepted.push({ name, value, source });
  }
  return { accepted, rejected };
}
