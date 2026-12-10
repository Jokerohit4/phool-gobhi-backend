"""Add INDB's free-sugar column to an existing indb.seed.json without
regenerating (or touching) anything else in it.

    python prisma/seed/indb/add_sugar.py <INDB.xlsx>

For a release already extracted before `sugarG` existed. The spreadsheet is
INDB.xlsx from https://github.com/lindsayjaacks/Indian-Nutrient-Databank-INDB-
(the same data as Anuvaad's download). Refuses to write if the spreadsheet is
not the release the JSON was built from: every food must exist in both, and
energy, carbohydrate, protein, fat and fibre must agree. Requires openpyxl.
"""
import json
import sys
from pathlib import Path

import openpyxl

PATH = Path(__file__).with_name('indb.seed.json')
CHECK = (('kcal', 'energy_kcal'), ('carbsG', 'carb_g'), ('proteinG', 'protein_g'),
         ('fatG', 'fat_g'), ('fibreG', 'fibre_g'))


def num(v):
    try:
        return round(float(v), 2)
    except (TypeError, ValueError):
        return None


def main(xlsx):
    ws = openpyxl.load_workbook(xlsx, read_only=True, data_only=True).worksheets[0]
    it = ws.iter_rows(values_only=True)
    header = next(it)
    sheet = {r[0]: dict(zip(header, r)) for r in it if r[0]}
    raw = PATH.read_text(encoding='utf-8')
    crlf = '\r\n' in raw
    data = json.loads(raw)
    codes = {f['code'] for f in data['foods']}
    if codes != set(sheet):
        sys.exit(f'Not the same release: {len(codes ^ set(sheet))} codes differ.')
    for f in data['foods']:
        row = sheet[f['code']]
        for ours, theirs in CHECK:
            a, b = f.get(ours), num(row[theirs])
            if (a or 0) and abs((a or 0) - (b or 0)) > 0.05:
                sys.exit(f"Not the same release: {f['code']} {ours} {a} != {b}")
    capped = []
    for f in data['foods']:
        value = num(sheet[f['code']]['freesugar_g'])
        # Free sugar is part of carbohydrate, so it cannot exceed it. INDB
        # publishes one row where rounding or a data slip does; cap it and say so.
        if value is not None and f.get('carbsG') is not None and value > f['carbsG']:
            capped.append(f"{f['code']} {f['name']}: {value} -> {f['carbsG']}")
            value = f['carbsG']
        f['sugarG'] = value
    text = json.dumps(data, ensure_ascii=False, indent=1) + '\n'
    PATH.write_bytes((text.replace('\n', '\r\n') if crlf else text).encode('utf-8'))
    known = sum(1 for f in data['foods'] if f['sugarG'] is not None)
    for line in capped:
        print('capped at carbohydrate:', line)
    print(f'sugarG added to {known} of {len(data["foods"])} foods')


if __name__ == '__main__':
    main(sys.argv[1])
