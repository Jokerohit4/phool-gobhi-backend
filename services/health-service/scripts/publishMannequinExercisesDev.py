"""Assemble rendered mannequin frames into GIF + JPG and publish them to the dev media bucket.

python publishMannequinExercisesDev.py FRAMES_DIR [--upload]
FRAMES_DIR is the output of renderMannequinExercises.py. Without --upload nothing is written to the repo or bucket.
"""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
BUCKET = 'phool-gobhi-exercise-media-dev'
BASE = f'https://storage.googleapis.com/{BUCKET}/mannequin/'
CLOUD = shutil.which('gcloud.cmd') or shutil.which('gcloud')


def keep(stage, path, suffix):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    path.replace(stage / (digest + suffix))
    return digest


def legend(image):
    draw = ImageDraw.Draw(image)
    x = 62
    for colour, label in (('#d11f1c', 'Most'), ('#f5a400', 'Medium'), ('#3a9b30', 'Least')):
        draw.ellipse((x, 382, x + 10, 392), fill=colour)
        draw.text((x + 15, 381), label, fill='#1c2326')
        x += 90


def main():
    frames_dir = Path(sys.argv[1])
    names = json.loads((frames_dir / 'exercises.json').read_text(encoding='utf-8'))
    poses = json.loads((ROOT / 'prisma/exercisePoseGifs.json').read_text(encoding='utf-8'))
    stage = Path(tempfile.mkdtemp(prefix='mannequin-')) / 'mannequin'
    stage.mkdir()
    rows = {}
    for name, slug in names.items():
        if poses.get(name, {}).get('kind') != 'schematic_pose_sequence':
            raise RuntimeError(name + ' is not a schematic exercise')
        files = sorted((frames_dir / slug).glob('*.png'))
        if len(files) < 12:
            raise RuntimeError(name + ' has too few frames')
        images = [Image.open(f).convert('RGB').resize((360, 400), Image.Resampling.LANCZOS) for f in files]
        for image in images:
            legend(image)
        # One palette for the whole loop, so colours do not flicker between frames.
        sample = Image.new('RGB', (360 * 4, 400))
        for i in range(4):
            sample.paste(images[i * len(images) // 4], (360 * i, 0))
        palette = sample.quantize(colors=256)
        indexed = [im.quantize(palette=palette, dither=Image.Dither.NONE) for im in images]
        gif, jpg = stage / 'tmp.gif', stage / 'tmp.jpg'
        indexed[0].save(gif, save_all=True, append_images=indexed[1:], duration=50, loop=0, optimize=True)
        images[len(images) // 2].save(jpg, quality=86)
        size = gif.stat().st_size
        gif_hash, jpg_hash = keep(stage, gif, '.gif'), keep(stage, jpg, '.jpg')
        rows[name] = {
            'equipment': poses[name]['equipment'],
            'gifUrl': BASE + gif_hash + '.gif',
            'imageUrl': BASE + jpg_hash + '.jpg',
            'bytes': size,
            'attribution': 'Phool Gobhi original 3D demonstration.',
            'rights': 'phool_gobhi_original',
        }
    print('built', len(rows), 'in', stage, 'total MB', round(sum(r['bytes'] for r in rows.values()) / 1e6, 1),
          'largest KB', max(r['bytes'] for r in rows.values()) // 1000)
    if '--upload' not in sys.argv:
        return
    result = subprocess.run([CLOUD, 'storage', 'cp', '--recursive', str(stage), f'gs://{BUCKET}/',
                             '--cache-control=public,max-age=31536000,immutable', '--project=phool-gobhi', '--quiet'],
                            capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError('Upload failed: ' + result.stderr[-300:])
    for row in rows.values():
        for url, kind in ((row['gifUrl'], 'image/gif'), (row['imageUrl'], 'image/jpeg')):
            with urllib.request.urlopen(urllib.request.Request(url, method='HEAD'), timeout=25) as response:
                if response.headers.get_content_type() != kind:
                    raise RuntimeError('Published file check failed: ' + url)
    (ROOT / 'prisma/mannequinExerciseMedia.json').write_text(json.dumps(rows, indent=2) + '\n', encoding='utf-8', newline='\n')
    print('uploaded and verified', len(rows))


if __name__ == '__main__':
    main()
