"""Original 3D mannequin demonstrations for movements that had flat schematics.

blender -b --factory-startup -P renderMannequinExercises.py -- OUT_DIR [--keys N] [name ...]
Writes PNG frames to OUT_DIR/<slug>/. --keys renders N evenly spaced frames for review.
All geometry is authored here; nothing is traced from third-party artwork.
The person faces +x, +y is their left, +z is up. Each exercise is a function of
phase u in [0, 1) that loops.
"""
import json
import math
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector as V

FPS = 20
TAU = 2 * math.pi


def v(x, y, z):
    return V((x, y, z))


# ---------------------------------------------------------------- pose helpers
def pose(P=(0, 0, .955), up=(0, 0, 1), fwd=(1, 0, 0), **kw):
    p = dict(P=V(P), up=V(up).normalized(), fwd=V(fwd).normalized())
    for s, n in ((1, 'L'), (-1, 'R')):
        p['F' + n] = v(0, s * .13, .09)
        p['T' + n] = v(1, s * .2, 0)
        p['K' + n] = v(1, s * .1, 0)
        p['H' + n] = v(.03, s * .27, .85)
        p['E' + n] = v(-1, s * .4, 0)
    p['head'] = None
    for k, val in kw.items():
        p[k] = V(val)
    return p


def both(**kw):
    """Mirror left-side values: both(F=(x,y,z)) gives FL and FR."""
    out = {}
    for k, (x, y, z) in kw.items():
        out[k + 'L'], out[k + 'R'] = (x, y, z), (x, -y, z)
    return out


def mix(a, b, t):
    out = {}
    for k in a:
        x, y = a[k], b[k]
        if x is None and y is None:
            out[k] = None
        else:
            x = x if x is not None else a['up']
            y = y if y is not None else b['up']
            out[k] = x.lerp(y, t)
    out['up'].normalize()
    out['fwd'].normalize()
    return out


def smooth(x):
    x = min(max(x, 0), 1)
    return x * x * x * (x * (6 * x - 15) + 10)


def rep(u):
    """0 -> 1 -> 0 with a short rest at each end."""
    e = (1 - math.cos(TAU * u)) / 2
    return min(max((e - .04) / .92, 0), 1)


def cycle(u, poses, hold=.2):
    """Ease through a loop of key poses."""
    n = len(poses)
    i = int(u * n) % n
    t = u * n - int(u * n)
    return mix(poses[i], poses[(i + 1) % n], smooth((t - hold / 2) / (1 - hold)))


# ---------------------------------------------------------------- scene
def material(name, rgb, rough=.55, metal=0.0):
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*rgb, 1)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metal
    return m


# Muscle load: red = works hardest, yellow = helps, green = works least.
LEVELS = {0: 'muscle', 1: 'least', 2: 'medium', 3: 'most'}
COLOURS = dict(body=(.27, .30, .34), muscle=(.34, .38, .42), most=(.72, .015, .01),
               medium=(1.0, .55, .0), least=(.05, .50, .03), stem=(.46, .62, .24),
               floret=(.010, .095, .012), tip=(.045, .22, .025), white=(.85, .87, .85), work=(.72, .015, .01),
               shorts=(.03, .09, .07),
               shoe=(.02, .02, .025), steel=(.45, .47, .50), dark=(.03, .03, .035),
               prop=(.10, .22, .19), wall=(.55, .60, .58), water=(.12, .35, .50),
               floor=(.86, .88, .86))


def mat(name):
    return material(name, COLOURS[name], .3 if name == 'steel' else .6,
                    .9 if name == 'steel' else 0)


def finish(o, m, soft=True):
    o.data.materials.append(mat(m))
    for p in o.data.polygons:
        p.use_smooth = soft and len(p.vertices) <= 4
    return o


def sphere(m, r, scale=(1, 1, 1)):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=14, radius=r)
    o = bpy.context.object
    o.data.transform(Matrix.Diagonal((*scale, 1)))
    o['semi'] = [r * k for k in scale]
    return finish(o, m)


def cone(m, r1, r2, caps=False):
    bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=r1, radius2=r2, depth=1,
                                    end_fill_type='NGON' if caps else 'NOTHING')
    o = bpy.context.object
    o['cone'] = [r1, r2]
    return finish(o, m)


def cube(m):
    bpy.ops.mesh.primitive_cube_add(size=1)
    o = finish(bpy.context.object, m, False)
    bev = o.modifiers.new('b', 'BEVEL')
    bev.width, bev.segments = .02, 2
    return o


def place(o, a, b):
    d = b - a
    o.location = (a + b) / 2
    o.scale = (1, 1, max(d.length, 1e-4))
    o.rotation_mode = 'QUATERNION'
    o.rotation_quaternion = d.to_track_quat('Z', 'Y')


def orient(o, p, fwd, left, up):
    o.location = p
    o.rotation_mode = 'QUATERNION'
    o.rotation_quaternion = Matrix((fwd, left, up)).transposed().to_quaternion()


class Limb:
    def __init__(self, m, r1, mid, r2, at=.4):
        self.a, self.b, self.c = sphere(m, r1), sphere(m, r2), sphere(m, mid)
        self.t1, self.t2, self.at = cone(m, r1, mid, True), cone(m, mid, r2, True), at

    def pose(self, a, b):
        c = a.lerp(b, self.at)
        place(self.t1, a, c)
        place(self.t2, c, b)
        self.a.location, self.b.location, self.c.location = a, b, c


def two_bone(a, c, l1, l2, pole):
    d = c - a
    n = d.normalized() if d.length > 1e-5 else v(0, 0, -1)
    dist = min(max(d.length, abs(l1 - l2) + .01), l1 + l2 - 1e-4)
    x = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist)
    h = math.sqrt(max(l1 * l1 - x * x, 0))
    p = pole - n * pole.dot(n)
    if p.length < 1e-4:
        p = n.orthogonal()
    return a + n * x + p.normalized() * h, a + n * dist


def muscle(m, rx, ry, rz):
    return sphere(m, 1.0, (rx, ry, rz))


def aim(o, p, x, z):
    """Put o at p with its local Z along z and local X as close to x as possible."""
    z = z.normalized()
    x = x - z * x.dot(z)
    if x.length < 1e-4:
        x = z.orthogonal()
    x.normalize()
    orient(o, p, x, z.cross(x), z)


def crown():
    """Head taken from the website mascot: its own floret crown on a short flared stalk."""
    data = np.load(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'assets', 'broccoli-crown.npz'))
    mesh = bpy.data.meshes.new('florets')
    # bigger than the model's own proportion, and deeper so it still reads from the side
    verts = (data['verts'] + [0, 0, .035]) * [1.75, 1.38, 1.38] - [0, 0, .035]
    mesh.from_pydata(verts.tolist(), [], data['faces'].tolist())
    for i, colour in enumerate(data['colours']):
        # a shade deeper than the site so the buds still read under the studio lights
        mesh.materials.append(material(f'site{i}', tuple(float(c) * (.36, .50, .72, 1.0)[i] for c in colour), .65))
    mesh.polygons.foreach_set('material_index', data['shade'].astype(np.int32))
    mesh.polygons.foreach_set('use_smooth', np.ones(len(data['faces']), dtype=bool))
    top = bpy.data.objects.new('florets', mesh)
    bpy.context.scene.collection.objects.link(top)
    stalk = cone('stem', .047, .068, True)
    place(stalk, v(0, 0, -.135), v(0, 0, .050))
    bpy.ops.object.select_all(action='DESELECT')
    top.select_set(True)
    stalk.select_set(True)
    bpy.context.view_layer.objects.active = top
    bpy.ops.object.join()
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    return top


class Body:
    """Broccoli mascot: a dark under-body with separate muscles so each can be coloured."""

    def __init__(self, work):
        def m(group):
            return LEVELS[work.get(group, 0)]
        S = (1, -1)
        self.thigh = {s: Limb('body', .088, .086, .056) for s in S}
        self.shin = {s: Limb('body', .056, .058, .037, .3) for s in S}
        self.upper = {s: Limb('body', .054, .052, .039) for s in S}
        self.fore = {s: Limb('body', .040, .042, .028, .3) for s in S}
        self.hand = {s: sphere('stem', .042, (1, .9, 1.1)) for s in S}
        self.foot = {s: Limb('shoe', .062, .058, .045, .5) for s in S}
        # (rx = front/back depth, ry = width, rz = half length)
        each = lambda group, rx, ry, rz: {s: muscle(m(group), rx, ry, rz) for s in S}
        self.rectus_f = each('quads', .058, .052, .175)
        self.vastus_l = each('quads', .052, .056, .165)
        self.vastus_m = each('quads', .050, .050, .095)
        self.adductor = each('adductors', .052, .050, .145)
        self.ham_o = each('hams', .054, .052, .170)
        self.ham_i = each('hams', .054, .052, .170)
        self.glute = each('glutes', .088, .086, .100)
        self.calf_o = each('calves', .048, .042, .115)
        self.calf_i = each('calves', .048, .042, .115)
        self.tibialis = each('shins', .030, .028, .130)
        self.delt = each('delts', .074, .074, .092)
        self.bicep = each('biceps', .048, .048, .115)
        self.tricep = each('triceps', .047, .053, .130)
        self.forearm = each('forearms', .045, .047, .110)
        self.pec = each('chest', .048, .100, .074)
        self.lat = each('lats', .046, .078, .160)
        self.trap = each('traps', .048, .060, .125)
        self.oblique = each('obliques', .046, .040, .105)
        self.erector = each('lowback', .045, .040, .120)
        self.abs = [(muscle(m('abs'), .032, .036, .034), s, h) for s in S for h in (.085, .150, .215)]
        self.pelvis = sphere('shorts', .105, (.85, 1.25, .8))
        self.waist = Limb('body', .105, .096, .106, .5)
        self.chest = Limb('body', .105, .136, .090, .62)
        self.yoke = Limb('body', .070, .074, .070, .5)
        self.clav = {s: Limb('body', .070, .066, .055, .5) for s in S}
        self.neck = Limb('stem', .058, .056, .064, .5)
        self.crown = crown()
        parts = []
        limbs = [self.waist, self.chest, self.yoke]
        for group in (self.thigh, self.shin, self.upper, self.fore, self.clav):
            limbs += group.values()
        for limb in limbs:
            parts += [limb.a, limb.b, limb.c, limb.t1, limb.t2]
        for group in (self.rectus_f, self.vastus_l, self.vastus_m, self.adductor, self.ham_o, self.ham_i,
                      self.glute, self.calf_o, self.calf_i, self.tibialis, self.delt, self.bicep, self.tricep,
                      self.forearm, self.pec, self.lat, self.trap, self.oblique, self.erector):
            parts += group.values()
        parts += [o for o, _, _ in self.abs]
        self.skin = Skin(parts)

    def pose(self, p):
        up = p['up']
        fwd = (p['fwd'] - up * p['fwd'].dot(up)).normalized()
        left = up.cross(fwd).normalized()
        P = p['P']
        neck = P + up * .52
        points = [P, neck]

        def at(x, y, z):
            return P + fwd * x + left * y + up * z

        def torso(o, x, y, z, tilt=0.0):
            aim(o, at(x, y, z), fwd, up + left * tilt)

        def on_limb(o, a, b, ref, out, t, front, side):
            axis = (b - a).normalized()
            f = ref - axis * ref.dot(axis)
            if f.length < 1e-4:
                f = axis.orthogonal()
            f.normalize()
            sd = axis.cross(f)
            if sd.dot(out) < 0:
                sd = -sd
            aim(o, a.lerp(b, t) + f * front + sd * side, f, axis)

        for s, n in ((1, 'L'), (-1, 'R')):
            out = left * s
            hip = P + left * (s * .11)
            knee, ankle = two_bone(hip, p['F' + n], .44, .43, p['K' + n])
            sh = P + up * .46 + left * (s * .205)
            elbow, wrist = two_bone(sh, p['H' + n], .30, .28, p['E' + n])
            self.thigh[s].pose(hip, knee)
            front = p['K' + n]
            on_limb(self.rectus_f[s], hip, knee, front, out, .48, .045, .000)
            on_limb(self.vastus_l[s], hip, knee, front, out, .52, .012, .045)
            on_limb(self.vastus_m[s], hip, knee, front, out, .76, .028, -.032)
            on_limb(self.adductor[s], hip, knee, front, out, .28, -.004, -.045)
            on_limb(self.ham_o[s], hip, knee, front, out, .55, -.046, .026)
            on_limb(self.ham_i[s], hip, knee, front, out, .55, -.046, -.024)
            self.shin[s].pose(knee, ankle)
            on_limb(self.calf_o[s], knee, ankle, front, out, .30, -.033, .019)
            on_limb(self.calf_i[s], knee, ankle, front, out, .34, -.033, -.019)
            on_limb(self.tibialis[s], knee, ankle, front, out, .42, .025, .012)
            aim(self.glute[s], hip - fwd * .050 + out * .002 - up * .005, fwd, up)
            toe = p['T' + n].normalized()
            sole = v(0, 0, 1) - toe * toe.z
            if sole.length < .25:
                sole = -fwd - toe * (-fwd).dot(toe)
            sole.normalize()
            self.foot[s].pose(ankle - toe * .04 - sole * .025, ankle + toe * .15 - sole * .045)
            self.clav[s].pose(neck - up * .06, sh)
            self.upper[s].pose(sh, elbow)
            aim(self.delt[s], sh + (elbow - sh).normalized() * .025 + out * .008, fwd, elbow - sh)
            curl = -p['E' + n]
            on_limb(self.bicep[s], sh, elbow, curl, out, .56, .028, 0)
            on_limb(self.tricep[s], sh, elbow, curl, out, .52, -.028, 0)
            self.fore[s].pose(elbow, wrist)
            on_limb(self.forearm[s], elbow, wrist, curl, out, .30, .004, 0)
            orient(self.hand[s], wrist, fwd, left, up)
            torso(self.pec[s], .096, s * .083, .375)
            torso(self.lat[s], -.078, s * .088, .300, s * .30)
            torso(self.trap[s], -.082, s * .060, .450, -s * .75)
            torso(self.oblique[s], .045, s * .082, .160, s * .12)
            torso(self.erector[s], -.078, s * .040, .150)
            p['W' + n] = wrist
            p['A' + n] = ankle
            points += [knee, ankle, elbow, wrist]
        for o, s, h in self.abs:
            torso(o, .082 + (h - .085) * .16, s * .037, h)
        orient(self.pelvis, P + up * .01, fwd, left, up)
        self.waist.pose(P + up * .05, P + up * .26)
        self.chest.pose(P + up * .22, P + up * .50)
        self.yoke.pose(neck - up * .06 + left * .13, neck - up * .06 - left * .13)
        hd = (p['head'] if p['head'] is not None else up).normalized()
        head = neck + hd * .19 + fwd * .015
        self.neck.pose(neck - up * .03, head - hd * .05)
        face = fwd - hd * fwd.dot(hd)
        face = face.normalized() if face.length > 1e-4 else hd.orthogonal()
        side = hd.cross(face)
        aim(self.crown, head, face, hd)
        self.skin.update()
        points += [head + hd * .28, head + side * .22, head - side * .22, head - face * .22]
        p['left'], p['fwd_n'], p['neck'] = left, fwd, neck
        return points


class Skin:
    """Merges the separate body parts into one surface, keeping each part's colour."""

    def __init__(self, parts):
        bpy.context.view_layer.update()
        self.parts = parts
        self.names = []
        for o in parts:
            o.hide_render = o.hide_viewport = False
            name = o.data.materials[0].name
            if name not in self.names:
                self.names.append(name)
        self.geo = []
        for o in parts:
            co = np.empty(len(o.data.vertices) * 3)
            o.data.vertices.foreach_get('co', co)
            self.geo.append((co.reshape(-1, 3), [tuple(f.vertices) for f in o.data.polygons]))
            o.hide_render = True
        self.raw = bpy.data.objects.new('raw', bpy.data.meshes.new('raw'))
        self.out = bpy.data.objects.new('skin', bpy.data.meshes.new('skin'))
        for o in (self.raw, self.out):
            bpy.context.scene.collection.objects.link(o)
        self.raw.hide_render = True
        r = self.raw.modifiers.new('r', 'REMESH')
        r.mode, r.voxel_size = 'VOXEL', .005
        s = self.raw.modifiers.new('s', 'SMOOTH')
        s.factor, s.iterations = .5, 6

    def update(self):
        bpy.context.view_layer.update()
        verts, faces, mats = [], [], []
        for o, (co, polys) in zip(self.parts, self.geo):
            m = np.array(o.matrix_world)
            mats.append(m)
            base = len(verts)
            verts.extend((co @ m[:3, :3].T + m[:3, 3]).tolist())
            faces.extend([tuple(base + i for i in f) for f in polys])
        mesh = bpy.data.meshes.new('raw')
        mesh.from_pydata(verts, [], faces)
        old, self.raw.data = self.raw.data, mesh
        bpy.data.meshes.remove(old)
        merged = bpy.data.meshes.new_from_object(self.raw.evaluated_get(bpy.context.evaluated_depsgraph_get()))
        centres = np.empty(len(merged.polygons) * 3)
        merged.polygons.foreach_get('center', centres)
        centres = centres.reshape(-1, 3)
        best = np.full(len(centres), 1e9)
        choice = np.zeros(len(centres), dtype=np.int32)
        for o, m in zip(self.parts, mats):
            inv = np.linalg.inv(m)
            q = centres @ inv[:3, :3].T + inv[:3, 3]
            name = o.data.materials[0].name
            if 'semi' in o:
                semi = np.array(o['semi'])
                d = (np.linalg.norm(q / semi, axis=1) - 1) * semi.min()
            else:
                r1, r2 = o['cone']
                k = np.clip(q[:, 2] + .5, 0, 1)
                length = np.linalg.norm(m[:3, 2])
                d = np.maximum(np.hypot(q[:, 0], q[:, 1]) - (r1 + (r2 - r1) * k), (np.abs(q[:, 2]) - .5) * length)
            # muscles win over the under-body where they meet
            d = d - {'body': 0, 'muscle': .004}.get(name, .006)
            closer = d < best
            best[closer] = d[closer]
            choice[closer] = self.names.index(name)
        for name in self.names:
            merged.materials.append(bpy.data.materials[name])
        merged.polygons.foreach_set('material_index', choice)
        merged.polygons.foreach_set('use_smooth', np.ones(len(centres), dtype=bool))
        old, self.out.data = self.out.data, merged
        bpy.data.meshes.remove(old)


class Props:
    """Specs must be returned in the same order on every frame."""

    def __init__(self):
        self.made = []

    def show(self, specs):
        points = []
        for i, spec in enumerate(specs):
            kind = spec[0]
            if i >= len(self.made):
                self.made.append(self.create(spec))
            objs = self.made[i]
            if kind == 'rod':
                place(objs[0], V(spec[1]), V(spec[2]))
                points += [V(spec[1]), V(spec[2])]
            elif kind == 'db':
                c, axis = V(spec[1]), V(spec[2]).normalized()
                place(objs[0], c - axis * .10, c + axis * .10)
                place(objs[1], c + axis * .07, c + axis * .12)
                place(objs[2], c - axis * .12, c - axis * .07)
                points.append(c)
            elif kind == 'kb':
                c, down = V(spec[1]), V(spec[2]).normalized()
                side = down.orthogonal().normalized()
                objs[0].location = c + down * .14
                place(objs[1], c + side * .06, c + down * .09 + side * .05)
                place(objs[2], c - side * .06, c + down * .09 - side * .05)
                place(objs[3], c + side * .07, c - side * .07)
                points.append(c + down * .22)
            elif kind == 'sphere':
                c = V(spec[1])
                objs[0].location = c
                r = spec[2]
                points += [c + v(r, r, r), c - v(r, r, r)]
            elif kind == 'box':
                c, size = V(spec[1]), V(spec[2])
                objs[0].location = c
                objs[0].scale = size
                pitch = spec[4] if len(spec) > 4 else 0
                objs[0].rotation_euler = (0, pitch, 0)
                if spec[3] not in ('wall', 'water'):
                    points += [c + size / 2, c - size / 2]
        return points

    def create(self, spec):
        kind = spec[0]
        if kind == 'rod':
            return [cone(spec[4] if len(spec) > 4 else 'steel', spec[3], spec[3], True)]
        if kind == 'db':
            return [cone('steel', .017, .017), cone('dark', .068, .068, True), cone('dark', .068, .068, True)]
        if kind == 'kb':
            return [sphere('dark', .10), cone('dark', .016, .016), cone('dark', .016, .016), cone('dark', .018, .018, True)]
        if kind == 'sphere':
            return [sphere(spec[3], spec[2])]
        o = cube(spec[3])
        if spec[3] == 'water':
            m = o.data.materials[0].node_tree.nodes['Principled BSDF']
            m.inputs['Alpha'].default_value = .45
        return [o]


# ---------------------------------------------------------------- exercises
EX = {}

# Effort per muscle: 3 = most (red), 2 = medium (yellow), 1 = least (green). Unlisted stay grey.
WORK = {
    'Running': 'quads3 glutes3 calves3 hams2 abs1 shins1 obliques1',
    'Jogging': 'calves3 quads3 glutes2 hams2 abs1 shins1',
    'Brisk Walking': 'glutes3 calves3 quads2 hams2 shins1 abs1',
    'Hiking': 'glutes3 quads3 calves2 hams2 lowback1 abs1 forearms1',
    'March in Place': 'quads3 abs2 calves1 glutes1',
    'High Knees': 'quads3 abs3 calves2 glutes1 obliques1',
    'Fast Feet': 'calves3 quads2 glutes1 shins1 abs1',
    'Standing Knee Drive': 'abs3 quads3 glutes2 obliques2 hams1 calves1',
    'Butt Kick': 'hams3 calves2 glutes1 quads1',
    'Reverse Lunge': 'quads3 glutes3 hams2 adductors2 calves1 abs1',
    'Step Jack': 'delts3 calves2 glutes2 adductors2 quads1 traps1',
    'Low-Impact Skater': 'glutes3 quads3 adductors2 calves2 hams1 abs1',
    'Aerobic Dance': 'quads3 calves3 glutes2 delts2 abs1 obliques1',
    'Step-up': 'quads3 glutes3 hams2 calves1 abs1',
    'Step Aerobics': 'quads3 calves3 glutes2 hams1 abs1',
    'Outdoor Cycling': 'quads3 glutes2 calves2 hams2 lowback1 abs1',
    'Swimming': 'lats3 delts3 triceps2 chest2 abs1 glutes1 hams1',
    'Shadow Boxing': 'delts3 triceps2 obliques2 abs2 chest1 calves1',
    'Bayesian Cable Curl': 'biceps3 forearms2 delts1',
    'Single-Arm Cable Shoulder Press': 'delts3 triceps2 traps2 abs1 obliques1',
    'Leaning Lateral Raise': 'delts3 traps2 forearms1 obliques1',
    'Wall Angel': 'traps3 delts2 lats1 lowback1',
    'Wall Slide': 'delts3 traps2 triceps1',
    'Prone T Raise': 'traps3 delts2 lowback1 glutes1',
    'Seated Knee Tuck': 'abs3 quads2 obliques2 triceps1',
    'Dumbbell Dead Bug': 'abs3 obliques2 quads1 delts1',
    'Dumbbell Thruster': 'quads3 delts3 glutes3 triceps2 abs1 hams1 traps1',
    'Dumbbell Devil Press': 'glutes3 delts3 chest2 hams2 triceps2 quads2 abs1 lowback1',
    'Suitcase Carry': 'obliques3 forearms3 traps2 abs2 glutes1',
    'Kettlebell Halo with Overhead Extension': 'delts3 triceps3 traps2 abs1 forearms1',
    'Standing Hamstring Stretch': 'hams3 calves2 lowback1',
    'Tibialis Raise': 'shins3 quads1',
    'Ankle Mobility Rock': 'calves3 shins2 quads1',
    'Thoracic Rotation': 'obliques3 lats2 traps2 lowback1',
    'Wrist Flexor Stretch': 'forearms3',
    'Figure Four Stretch': 'glutes3 adductors1 lowback1',
    'Hollow Hold': 'abs3 obliques2 quads2 delts1',
    'Deep Squat Hold': 'glutes3 adductors3 quads2 calves1 lowback1',
    'Stability Ball Rollout': 'abs3 lats2 obliques2 delts1 triceps1 lowback1',
    'Medicine Ball Russian Twist': 'obliques3 abs3 delts1 quads1',
    'Dumbbell Squeeze Press': 'chest3 triceps2 delts1',
    'Machine Low Row': 'lats3 traps2 biceps2 delts1 forearms1',
    'Machine Hip Thrust': 'glutes3 hams2 quads1 abs1',
    'Yoga Flow': 'delts2 abs2 hams2 lowback1 chest1 calves1 triceps1',
}


def exercise(name, seconds=3.2, az=-58, el=8):
    def wrap(fn):
        work = {w[:-1]: int(w[-1]) for w in WORK[name].split()}
        EX[name] = dict(fn=fn, work=work, seconds=seconds, az=az, el=el)
        return fn
    return wrap


def gait(u, stride, lift, bounce, lean, swing, base=.93, hand_z=.33, bent=False):
    p = pose(P=(0, 0, base + bounce * abs(math.sin(TAU * u))), up=(lean, 0, 1))
    for s, n, off in ((1, 'L', 0), (-1, 'R', .5)):
        f = (u + off) % 1
        x = stride * math.cos(TAU * f)
        z = .09
        if f > .5:
            z += lift * math.sin(math.pi * (f - .5) * 2)
        p['F' + n] = v(x, s * .11, z)
        c = -math.cos(TAU * f)
        sh_z = p['P'].z + .46
        if bent:
            p['H' + n] = v(.12 + swing * c, s * .22, sh_z - hand_z + .12 * c)
            p['E' + n] = v(-1, s * .35, -.2)
        else:
            p['H' + n] = v(.02 + swing * c, s * .28, sh_z - .555 + abs(c) * swing * .25)
    return p, []


@exercise('Running', 1.0, -75)
def running(u):
    return gait(u, .36, .42, .07, .18, .24, .88, .28, True)


@exercise('Jogging', 1.3, -75)
def jogging(u):
    return gait(u, .25, .26, .05, .10, .17, .91, .30, True)


@exercise('Brisk Walking', 1.4, -75)
def walking(u):
    return gait(u, .30, .10, .02, .06, .20, .90, .32, True)


@exercise('Hiking', 1.8, -72)
def hiking(u):
    p, _ = gait(u, .27, .18, .025, .20, .18, .90, .34, True)
    specs = [('box', (-.12, -.0, .98 + p['P'].z - .90 + .25), (.18, .30, .40), 'prop', .2)]
    for n, s in (('L', 1), ('R', -1)):
        h = p['H' + n]
        specs.append(('rod', tuple(h), (h.x + .06, s * .34, .02), .012))
    return p, specs


def march(u, height, lean=0.0, arm=.2, base=.955):
    p = pose(P=(0, 0, base), up=(lean, 0, 1))
    for s, n, off in ((1, 'L', 0), (-1, 'R', .5)):
        k = max(math.sin(TAU * (u + off)), 0)
        p['F' + n] = v(.05 * k, s * .12, .09 + height * k)
        c = math.sin(TAU * (u + off + .5))
        p['H' + n] = v(.10 + arm * c, s * .23, 1.02 + .14 * c)
        p['E' + n] = v(-1, s * .35, -.2)
    return p


@exercise('March in Place', 2.0, -55)
def march_in_place(u):
    return march(u, .30), []


@exercise('High Knees', 1.0, -65)
def high_knees(u):
    p = march(u, .55, -.03, .24, .94)
    p['P'].z += .04 * abs(math.sin(TAU * u * 1))
    return p, []


@exercise('Fast Feet', .6, -45)
def fast_feet(u):
    p = march(u, .08, .30, .08, .86)
    for s, n in ((1, 'L'), (-1, 'R')):
        p['F' + n].y = s * .23
        p['K' + n] = v(1, s * .25, 0)
    return p, []


@exercise('Standing Knee Drive', 2.2, -70)
def knee_drive(u):
    a = pose(P=(0, 0, .91), up=(.22, 0, 1), FL=(.02, .12, .09), FR=(-.42, -.12, .11),
             HL=(.55, .12, 1.62), HR=(.55, -.12, 1.62), EL=(0, 1, -1), ER=(0, -1, -1))
    b = pose(P=(0, 0, .955), up=(.04, 0, 1), FL=(.02, .12, .09), FR=(.33, -.11, .62),
             HL=(.25, .12, 1.00), HR=(.25, -.12, 1.00), EL=(-.3, 1, 0), ER=(-.3, -1, 0))
    return mix(a, b, rep(u)), []


@exercise('Butt Kick', 1.1, -80)
def butt_kick(u):
    p = pose(P=(0, 0, .945 + .03 * abs(math.sin(TAU * u))), up=(.08, 0, 1))
    for s, n, off in ((1, 'L', 0), (-1, 'R', .5)):
        k = max(math.sin(TAU * (u + off)), 0)
        p['F' + n] = v(-.36 * k, s * .12, .09 + .60 * k)
        p['T' + n] = v(1 - k, s * .1, -k)
        c = math.sin(TAU * (u + off + .5))
        p['H' + n] = v(.10 + .2 * c, s * .23, 1.0 + .12 * c)
    return p, []


def lunge(u):
    a = pose()
    b = pose(P=(-.34, 0, .56), up=(.14, 0, 1), FL=(0, .13, .09), FR=(-.80, -.13, .17),
             TR=(.45, -.05, -.89), KR=(1, 0, -.8),
             HL=(-.24, .22, .72), HR=(-.24, -.22, .72), EL=(-1, 1, 0), ER=(-1, -1, 0))
    a['HL'], a['HR'] = v(.04, .24, .93), v(.04, -.24, .93)
    t = rep(u)
    p = mix(a, b, t)
    p['FR'].z += .12 * math.sin(math.pi * t)
    return p


@exercise('Reverse Lunge', 3.2, -72)
def reverse_lunge(u):
    return lunge(u), []


@exercise('Step Jack', 2.4, -12)
def step_jack(u):
    a = pose(**both(F=(0, .11, .09), H=(.02, .27, .85), E=(-.3, 1, 0)))

    def side(n, s):
        p = pose(P=(0, s * .14, .93), **both(H=(0, .42, 1.88), E=(0, 1, 0)))
        p['FL' if n == 'L' else 'FR'] = v(0, s * .52, .09)
        return p
    return cycle(u, [a, side('L', 1), a, side('R', -1)], .15), []


@exercise('Low-Impact Skater', 2.4, -15)
def skater(u):
    def side(s):
        p = pose(P=(-.04, s * .26, .80), up=(.34, -s * .05, 1))
        near, far = ('L', 'R') if s > 0 else ('R', 'L')
        p['F' + near] = v(.02, s * .33, .09)
        p['F' + far] = v(-.34, s * -.05, .11)
        p['K' + near] = v(1, s * .15, 0)
        p['H' + far] = v(.34, s * .22, 1.02)
        p['H' + near] = v(-.25, s * .52, 1.00)
        return p
    return cycle(u, [side(1), side(-1)], .1), []


@exercise('Aerobic Dance', 4.0, -20)
def aerobic(u):
    base = pose(**both(H=(.22, .25, 1.15), E=(-.4, 1, -.4), F=(0, .14, .09)))
    out = pose(P=(0, .16, .91), **both(H=(.05, .72, 1.40), E=(-.3, 0, -1)))
    out['FL'] = v(0, .46, .09)
    top = pose(**both(H=(.10, .28, 1.92), E=(0, 1, 0)))
    top['FR'] = v(.32, -.14, .42)
    other = pose(P=(0, -.16, .91), **both(H=(.55, .18, 1.38), E=(0, 1, -1)))
    other['FR'] = v(0, -.46, .09)
    return cycle(u, [base, out, base, top, base, other], .1), []


@exercise('Step-up', 3.6, -70)
def step_up(u):
    h = .34
    a = pose(P=(-.20, 0, .955), **both(F=(-.20, .12, .09), H=(-.18, .27, .86)))
    b = pose(P=(.03, 0, .97), up=(.26, 0, 1), **both(H=(.10, .28, .90)))
    b['FL'], b['FR'] = v(.24, .12, .09 + h), v(-.20, -.12, .11)
    c = pose(P=(.24, 0, .955 + h), **both(F=(.24, .12, .09 + h), H=(.26, .27, .86 + h)))
    d = dict(b)
    p = cycle(u, [a, b, c, d], .12)
    return p, [('box', (.33, 0, h / 2), (.42, .56, h), 'prop')]


@exercise('Step Aerobics', 3.0, -62)
def step_aerobics(u):
    h = .18
    down = pose(P=(-.18, 0, .955), **both(F=(-.20, .12, .09), H=(-.02, .26, 1.00), E=(-1, .5, 0)))
    one = pose(P=(-.02, 0, .95), up=(.12, 0, 1), **both(H=(.20, .25, 1.15), E=(-1, .5, 0)))
    one['FL'], one['FR'] = v(.20, .12, .09 + h), v(-.20, -.12, .10)
    top = pose(P=(.20, 0, .955 + h), **both(F=(.20, .12, .09 + h), H=(.35, .20, 1.45), E=(-.4, 1, -.6)))
    back = dict(one)
    return cycle(u, [down, one, top, back], .1), [('box', (.28, 0, h / 2), (.40, .80, h), 'prop')]


@exercise('Outdoor Cycling', 1.6, -80)
def cycling(u):
    crank = v(0, 0, .34)
    seat = v(-.22, 0, .86)
    p = pose(P=(-.20, 0, .98), up=(.62, 0, .78), fwd=(.78, 0, -.62), head=(.3, 0, 1),
             **both(H=(.42, .23, 1.02), E=(-.3, .6, -1), K=(1, .05, .3), T=(1, 0, -.1)))
    specs = []
    for s, n, off in ((1, 'L', 0), (-1, 'R', .5)):
        a = -TAU * (u + off)
        pedal = crank + v(.17 * math.cos(a), s * .12, .17 * math.sin(a))
        p['F' + n] = pedal + v(-.07, 0, .08)
        specs += [('rod', (crank.x, s * .09, crank.z), (pedal.x, s * .09, pedal.z), .016, 'dark'),
                  ('box', tuple(pedal), (.10, .08, .025), 'dark')]
    rear, front = v(-.55, 0, .34), v(.66, 0, .34)
    head = v(.47, 0, .82)
    for c in (rear, front):
        for i in range(24):
            a, b = TAU * i / 24, TAU * (i + 1) / 24
            specs.append(('rod', tuple(c + v(math.cos(a), 0, math.sin(a)) * .33),
                          tuple(c + v(math.cos(b), 0, math.sin(b)) * .33), .022, 'dark'))
        for i in range(4):
            a = -TAU * u / 2 + math.pi * i / 4
            d = v(math.cos(a), 0, math.sin(a)) * .32
            specs.append(('rod', tuple(c - d), tuple(c + d), .004))
    for a, b in ((rear, crank), (rear, seat), (crank, seat), (crank, head), (seat, head), (head, front),
                 (head, v(.45, 0, 1.02))):
        specs.append(('rod', tuple(a), tuple(b), .018, 'prop'))
    specs += [('rod', (.45, .26, 1.02), (.45, -.26, 1.02), .016, 'dark'),
              ('box', tuple(seat + v(0, 0, .02)), (.22, .11, .04), 'dark')]
    return p, specs


@exercise('Swimming', 2.4, -68, 18)
def swimming(u):
    z = .80
    p = pose(P=(-.10, 0, z), up=(1, 0, .06), fwd=(0, 0, -1), head=(1, 0, .12))
    for s, n, off in ((1, 'L', 0), (-1, 'R', .5)):
        a = TAU * (u + off)
        sh = v(.36, s * .205, z)
        # front crawl: pull below the body, recover above it
        p['H' + n] = sh + v(.55 * math.cos(a), s * .06, -.42 * math.sin(a))
        p['E' + n] = v(-.2, s, .6 if math.sin(a) < 0 else -.1)
        k = math.sin(TAU * 3 * (u + off / 3))
        p['F' + n] = v(-.94, s * .12, z - .02 + .15 * k)
        p['K' + n] = v(0, 0, -1)
        p['T' + n] = v(-1, 0, 0)
    return p, [('box', (0, 0, z - .35), (3.2, 1.3, .55), 'water')]


@exercise('Shadow Boxing', 2.4, -48)
def boxing(u):
    guard = pose(P=(0, 0, .90), up=(.10, 0, 1), FL=(.25, .17, .09), FR=(-.22, -.19, .11),
                 HL=(.24, .10, 1.45), HR=(.18, -.10, 1.45), EL=(0, .5, -1), ER=(0, -.5, -1))
    jab = dict(guard)
    jab.update(P=v(.07, 0, .89), up=v(.18, 0, 1).normalized(), HL=v(.82, .05, 1.42))
    cross = dict(guard)
    cross.update(P=v(.08, .02, .89), up=v(.20, .03, 1).normalized(), HR=v(.80, .02, 1.42),
                 fwd=v(1, .45, 0).normalized())
    return cycle(u, [guard, jab, guard, cross], .1), []


def cable_tower(anchor):
    x, y = anchor[0], anchor[1]
    return [('rod', (x - .08, y, 0), (x - .08, y, 2.05), .03, 'prop'),
            ('rod', (x - .08, y, anchor[2]), anchor, .025, 'dark'),
            ('box', (x - .08, y, .03), (.45, .45, .06), 'prop')]


@exercise('Bayesian Cable Curl', 3.0, -75)
def bayesian(u):
    t = rep(u)
    p = pose(P=(.02, 0, .94), up=(.08, 0, 1), FL=(.22, .13, .09), FR=(-.22, -.13, .09),
             HL=(.12, .25, .93), HR=(-.27, -.27, .91), ER=(-1, -.1, 0))
    a = p['HR']
    elbow = v(-.11, -.245, 1.14)
    b = v(.05, -.25, 1.30)
    ang = smooth(t)
    d = (a - elbow).normalized().slerp((b - elbow).normalized(), ang)
    p['HR'] = elbow + d * .28
    anchor = (-.95, -.30, .12)
    return p, cable_tower(anchor) + [('rod', anchor, tuple(p['HR']), .006, 'dark'),
                                     ('rod', tuple(p['HR'] + v(0, .05, 0)), tuple(p['HR'] - v(0, .05, 0)), .018, 'dark')]


@exercise('Single-Arm Cable Shoulder Press', 3.0, -40)
def cable_press(u):
    a = pose(FL=(.16, .14, .09), FR=(-.16, -.14, .09), HL=(.06, .27, .86),
             HR=(.08, -.36, 1.42), ER=(0, -.5, -1))
    b = dict(a)
    b['HR'] = v(.06, -.24, 1.98)
    p = mix(a, b, rep(u))
    anchor = (-.65, -.45, .20)
    return p, cable_tower(anchor) + [('rod', anchor, tuple(p['HR']), .006, 'dark'),
                                     ('rod', tuple(p['HR'] + v(0, .06, 0)), tuple(p['HR'] - v(0, .06, 0)), .018, 'dark')]


@exercise('Leaning Lateral Raise', 3.2, -5)
def leaning_raise(u):
    lean = .24
    base = pose(P=(0, .13, .93), up=(0, lean, 1), FL=(0, .02, .09), FR=(0, -.10, .09))
    base['HL'] = v(0, .62, 1.30)
    sh = base['P'] + base['up'] * .46 + v(0, -.205, 0)
    low, high = v(0, -.04, -1).normalized(), v(.06, -1, .06).normalized()
    d = low.slerp(high, rep(u))
    base['HR'] = sh + d * .56
    base['ER'] = v(-1, 0, .3)
    return base, [('rod', (0, .66, 0), (0, .66, 2.0), .03, 'prop'),
                  ('db', tuple(base['HR']), (1, 0, 0))]


def wall(x):
    return ('box', (x, 0, 1.15), (.06, 1.9, 2.3), 'wall')


def wall_arms(u, low, high, work_back=False):
    p = pose(P=(0, 0, .95), **both(F=(.12, .14, .09), E=(0, 1, -.3)))
    t = rep(u)
    for s, n in ((1, 'L'), (-1, 'R')):
        p['H' + n] = v(-.10, s * low[0], low[1]).lerp(v(-.10, s * high[0], high[1]), t)
        p['E' + n] = v(0, s, -.5)
    return p


@exercise('Wall Angel', 3.6, -28)
def wall_angel(u):
    return wall_arms(u, (.50, 1.36), (.20, 1.96)), [wall(-.20)]


@exercise('Wall Slide', 3.6, -118)
def wall_slide(u):
    p = pose(P=(0, 0, .95), FL=(.06, .14, .09), FR=(-.14, -.14, .09))
    t = rep(u)
    for s, n in ((1, 'L'), (-1, 'R')):
        p['H' + n] = v(.33, s * .17, 1.45).lerp(v(.36, s * .24, 1.94), t)
        p['E' + n] = v(.1, s * .2, -1)
    return p, [wall(.41)]


@exercise('Prone T Raise', 3.0, -40, 30)
def prone_t(u):
    t = rep(u)
    p = pose(P=(0, 0, .13), up=(1, 0, .06 + .12 * t), fwd=(0, 0, -1), head=(1, 0, .2 + .15 * t),
             **both(F=(-.86, .13, .08), K=(0, 0, -1), T=(-1, 0, -.2)))
    sh = p['P'] + p['up'] * .46
    for s, n in ((1, 'L'), (-1, 'R')):
        p['H' + n] = v(sh.x, s * .77, .05 + .34 * t)
        p['E' + n] = v(-1, 0, 0)
    return p, []


@exercise('Seated Knee Tuck', 2.8, -78)
def knee_tuck(u):
    a = pose(P=(0, 0, .16), up=(-.72, 0, .70), fwd=(.70, 0, .72), head=(-.3, 0, 1),
             **both(F=(.80, .09, .30), K=(0, 0, 1), H=(-.42, .28, .04), E=(-1, .3, .3), T=(.8, 0, .3)))
    b = dict(a)
    b.update(up=v(-.42, 0, .91).normalized(), fwd=v(.91, 0, .42).normalized(),
             FL=v(.30, .09, .28), FR=v(.30, -.09, .28))
    return mix(a, b, rep(u)), []


@exercise('Dumbbell Dead Bug', 4.0, -52, 22)
def dead_bug(u):
    p = pose(P=(0, 0, .13), up=(-1, 0, 0), fwd=(0, 0, 1),
             **both(H=(-.46, .13, .70), E=(0, 1, 0), K=(0, 0, 1), T=(.3, 0, 1)))
    p['head'] = v(-1, 0, .05)
    for s, n, fs, fn, off in ((1, 'L', -1, 'R', 0), (-1, 'R', 1, 'L', .5)):
        t = rep((u - off) * 2) if off <= u < off + .5 else 0
        p['H' + n] = v(-.46, s * .15, .70).lerp(v(-1.01, s * .18, .18), t)
        p['F' + fn] = v(.43, fs * .12, .57).lerp(v(.84, fs * .12, .17), t)
    return p, [('db', tuple(p['HL']), (0, 1, 0)), ('db', tuple(p['HR']), (0, 1, 0))]


def dbs(p, axis=(1, 0, 0)):
    return [('db', tuple(p['HL']), axis), ('db', tuple(p['HR']), axis)]


@exercise('Dumbbell Thruster', 3.4, -55)
def thruster(u):
    feet = dict(F=(0, .19, .09), T=(1, .3, 0), K=(1, .25, 0))
    squat = pose(P=(-.24, 0, .55), up=(.36, 0, 1), **both(H=(.12, .25, 1.02), E=(.4, .3, -1), **feet))
    stand = pose(**both(H=(.12, .25, 1.40), E=(.4, .3, -1), **feet))
    top = pose(**both(H=(.02, .22, 1.98), E=(.2, 1, 0), **feet))
    p = cycle(u, [stand, squat, stand, top], .08)
    return p, dbs(p)


@exercise('Dumbbell Devil Press', 6.0, -62, 14)
def devil_press(u):
    hands = .33
    stand = pose(**both(F=(0, .18, .09), H=(.06, .27, .86)))
    hinge = pose(P=(-.22, 0, .62), up=(.80, 0, .60), fwd=(.60, 0, -.80),
                 **both(F=(0, .19, .09), H=(.36, .27, .08), E=(-1, .5, 0)))
    plank = pose(P=(-.16, 0, .36), up=(.93, 0, .36), fwd=(.36, 0, -.93),
                 **both(F=(-.99, .16, .12), H=(.29, .27, .08), E=(-.5, 1, .3), K=(0, 0, -1),
                        T=(.3, 0, -1)))
    chest = dict(plank)
    chest.update(P=v(-.16, 0, .19), up=v(1, 0, .05).normalized(), fwd=v(.05, 0, -1).normalized(),
                 FL=v(-1.02, .16, .12), FR=v(-1.02, -.16, .12))
    swing = pose(**both(F=(0, .18, .09), H=(.55, .20, 1.45), E=(0, 1, -.5)))
    top = pose(**both(F=(0, .18, .09), H=(.02, .21, 1.99), E=(.1, 1, 0)))
    p = cycle(u, [stand, hinge, plank, chest, plank, hinge, swing, top, swing], .08)
    return p, [('db', (p['HL'].x, hands if p['HL'].z < .2 else p['HL'].y, p['HL'].z), (1, 0, 0)),
               ('db', (p['HR'].x, -hands if p['HR'].z < .2 else p['HR'].y, p['HR'].z), (1, 0, 0))]


@exercise('Suitcase Carry', 1.8, -35)
def suitcase(u):
    p, _ = gait(u, .22, .09, .015, .02, .14, .93)
    p['HR'] = v(.02, -.30, p['P'].z - .10)
    return p, [('db', tuple(p['HR']), (1, 0, 0))]


@exercise('Kettlebell Halo with Overhead Extension', 5.0, -35)
def kb_halo(u):
    p = pose(**both(F=(0, .17, .09)))
    if u < .6:
        a = TAU * u / .6
        r = v(.02 + .26 * math.cos(a), .25 * math.sin(a), 1.66 - .10 * math.cos(a))
        c = r
    else:
        t = (u - .6) / .4
        front = v(.28, 0, 1.56)
        behind = v(-.20, 0, 1.50)
        over = v(0, 0, 2.02)
        keys = [front, over, behind, over, front]
        i = min(int(t * 4), 3)
        c = keys[i].lerp(keys[i + 1], smooth(t * 4 - i))
    for s, n in ((1, 'L'), (-1, 'R')):
        p['H' + n] = c + v(0, s * .055, 0)
        p['E' + n] = v(.5, s, -.3)
    down = (c - v(0, 0, 1.68)).normalized() if c.z > 1.9 else v(0, 0, -1)
    if c.z > 1.9:
        down = v(0, 0, 1)
    return p, [('kb', tuple(c + v(0, 0, .02)), tuple(down))]


@exercise('Standing Hamstring Stretch', 4.0, -80)
def ham_stretch(u):
    a = pose(P=(-.06, 0, .92), up=(.20, 0, 1), FL=(.34, .11, .10), TL=(.6, 0, .8), FR=(-.12, -.11, .09),
             HL=(.14, .14, .80), HR=(.14, -.14, .80), EL=(-1, 1, 0), ER=(-1, -1, 0))
    b = dict(a)
    b.update(P=v(-.20, 0, .80), up=v(.74, 0, .67).normalized(), fwd=v(.67, 0, -.74).normalized(),
             HL=v(.20, .13, .58), HR=v(.20, -.13, .58))
    return mix(a, b, rep(u)), []


@exercise('Tibialis Raise', 2.4, -80)
def tib_raise(u):
    t = rep(u)
    p = pose(P=(-.20, 0, .91), up=(-.08, 0, 1), **both(H=(-.30, .27, .80), F=(.04, .12, .09), K=(1, 0, 0)))
    p['TL'] = p['TR'] = v(1, 0, .85 * t).normalized()
    return p, [wall(-.40)]


@exercise('Ankle Mobility Rock', 2.8, -80)
def ankle_rock(u):
    a = pose(P=(-.20, 0, .52), up=(.03, 0, 1), FL=(.20, .14, .09), KL=(1, 0, .2),
             FR=(-.60, -.13, .11), KR=(.2, 0, -1), TR=(.3, 0, -.95),
             HL=(.24, .15, .60), HR=(.18, .02, .62), EL=(-1, 1, 0), ER=(-1, -1, 0))
    b = dict(a)
    b.update(P=v(-.04, 0, .47), up=v(.14, 0, 1).normalized(), HL=v(.40, .15, .53), HR=v(.34, .02, .55))
    return mix(a, b, rep(u)), []


@exercise('Thoracic Rotation', 4.0, -68, 16)
def thoracic(u):
    t = rep(u)
    p = pose(P=(-.20, 0, .52), up=(.97, 0, .12), fwd=(.12, 0, -.97), head=(1, 0, .1),
             **both(F=(-.62, .14, .08), K=(.6, 0, -1), T=(-1, 0, -.1), H=(.30, .22, .05), E=(-1, .5, 0)))
    ang = math.radians(75) * t
    f = v(.12, 0, -.97).normalized()
    p['fwd'] = (Matrix.Rotation(ang, 3, p['up']) @ f).normalized()
    left = p['up'].cross(p['fwd']).normalized()
    sh = p['P'] + p['up'] * .46
    # right hand behind the head; its elbow opens toward the ceiling
    head_back = sh + p['up'] * .24 - p['fwd'] * .10 - left * .08
    p['HR'] = head_back
    low = v(-.2, -.3, -1).normalized()
    high = v(-.1, -.35, 1).normalized()
    p['ER'] = low.slerp(high, t)
    p['HL'] = v(p['P'].x + .48, .19, .05)
    return p, []


@exercise('Wrist Flexor Stretch', 4.0, -68)
def wrist_stretch(u):
    a = pose(HL=(.54, .10, 1.38), EL=(0, .3, -1), HR=(.30, -.06, 1.20), ER=(-.3, -1, -.5))
    b = dict(a)
    b.update(HR=v(.52, .02, 1.33))
    p = mix(a, b, rep(u))
    h = p['HL']
    t = rep(u)
    tip = h + v(.09 * (1 - t) + .01, 0, -.02 - .09 * t)
    return p, [('rod', tuple(h), tuple(tip), .030, 'stem')]


@exercise('Figure Four Stretch', 4.0, -65, 24)
def figure_four(u):
    a = pose(P=(0, 0, .13), up=(-1, 0, 0), fwd=(0, 0, 1),
             FL=(.45, .12, .10), KL=(0, 0, 1), TL=(1, 0, 0),
             FR=(.38, .12, .50), KR=(0, -1, .4), TR=(0, 1, .2),
             HL=(.10, .34, .08), HR=(.10, -.34, .08), EL=(0, 1, 0), ER=(0, -1, 0))
    b = dict(a)
    b.update(FL=v(.22, .12, .46), KL=v(-.6, 0, 1), FR=v(.12, .10, .72), KR=v(-.3, -1, .3),
             HL=v(.05, .14, .52), HR=v(.05, -.02, .50))
    return mix(a, b, rep(u)), []


@exercise('Hollow Hold', 3.6, -82, 14)
def hollow(u):
    t = smooth(rep(u) * 1.8)
    a = pose(P=(0, 0, .13), up=(-1, 0, 0), fwd=(0, 0, 1),
             **both(F=(.85, .09, .10), K=(0, 0, 1), T=(1, 0, .4), H=(-1.03, .2, .10), E=(0, 1, 0)))
    b = dict(a)
    b.update(up=v(-.92, 0, .40).normalized(), fwd=v(.40, 0, .92).normalized(),
             FL=v(.82, .09, .40), FR=v(.82, -.09, .40), HL=v(-.95, .2, .60), HR=v(-.95, -.2, .60))
    return mix(a, b, t), []


@exercise('Deep Squat Hold', 4.0, -45)
def deep_squat(u):
    p = pose(P=(-.20, .025 * math.sin(TAU * u), .36), up=(.28, 0, 1),
             **both(F=(0, .23, .09), T=(1, .45, 0), K=(1, .7, 0), H=(.26, .03, .72), E=(0, 1, -.5)))
    return p, []


@exercise('Stability Ball Rollout', 3.6, -80)
def rollout(u):
    t = rep(u)
    ball = v(.36, 0, .28).lerp(v(.66, 0, .28), t)
    P = v(-.20, 0, .49).lerp(v(.00, 0, .36), t)
    up = v(.55, 0, .84).lerp(v(.93, 0, .36), t).normalized()
    hand = ball + v(-.04, 0, .30)
    p = pose(P=P, up=up, fwd=(up.z, 0, -up.x), head=(1, 0, .25),
             **both(F=(-.66, .13, .09), K=(.4, 0, -1), T=(-.6, 0, -.8)))
    p['HL'], p['HR'] = hand + v(0, .08, 0), hand - v(0, .08, 0)
    p['EL'], p['ER'] = v(0, .3, -1), v(0, -.3, -1)
    return p, [('sphere', tuple(ball), .28, 'prop')]


@exercise('Medicine Ball Russian Twist', 2.4, -22, 20)
def russian_twist(u):
    a = math.sin(TAU * u)
    p = pose(P=(0, 0, .16), up=(-.55, 0, .84), fwd=(.84, 0, .55),
             **both(F=(.62, .11, .18), K=(0, 0, 1), T=(1, 0, .4)))
    turn = Matrix.Rotation(math.radians(48) * a, 3, p['up'])
    p['fwd'] = turn @ p['fwd']
    c = v(.20, .42 * a, .40 - .12 * abs(a))
    left = p['up'].cross(p['fwd']).normalized()
    p['HL'], p['HR'] = c + left * .14, c - left * .14
    p['EL'], p['ER'] = v(0, 1, -.6), v(0, -1, -.6)
    return p, [('sphere', tuple(c), .13, 'prop')]


@exercise('Dumbbell Squeeze Press', 3.0, -58, 22)
def squeeze_press(u):
    a = pose(P=(0, 0, .58), up=(-1, 0, 0), fwd=(0, 0, 1),
             **both(F=(.50, .24, .09), K=(.3, .1, 1), H=(-.42, .075, .80), E=(.3, 1, -.6)))
    a['head'] = v(-1, 0, 0)
    b = dict(a)
    b.update(HL=v(-.45, .075, 1.20), HR=v(-.45, -.075, 1.20))
    p = mix(b, a, rep(u))
    bench = [('box', (-.35, 0, .40), (1.15, .30, .09), 'prop'),
             ('rod', (-.80, 0, 0), (-.80, 0, .38), .03), ('rod', (.10, 0, 0), (.10, 0, .38), .03)]
    return p, bench + dbs(p)


@exercise('Machine Low Row', 3.0, -72)
def low_row(u):
    a = pose(P=(-.20, 0, .56), up=(.16, 0, 1), head=(0, 0, 1),
             **both(F=(.34, .17, .09), K=(1, .15, .5), H=(.46, .20, .88), E=(-.4, .4, -1)))
    b = dict(a)
    b.update(up=v(-.04, 0, 1).normalized(), HL=v(-.10, .23, .78), HR=v(-.10, -.23, .78))
    p = mix(a, b, rep(u))
    pivot = (.60, 0, 1.30)
    specs = [('box', (-.22, 0, .42), (.36, .34, .08), 'prop'), ('rod', (-.22, 0, 0), (-.22, 0, .40), .035, 'prop'),
             ('box', (.05, 0, .92), (.09, .26, .30), 'dark'), ('rod', (.05, 0, .92), (.62, 0, .80), .025, 'prop'),
             ('rod', (.62, 0, 0), pivot, .04, 'prop'), ('rod', (.62, 0, .03), (-.3, 0, .03), .03, 'prop')]
    for n, s in (('L', 1), ('R', -1)):
        h = p['H' + n]
        specs += [('rod', (pivot[0], s * .24, pivot[2]), (h.x, s * .24, h.z), .018),
                  ('rod', (h.x, s * .28, h.z), (h.x, s * .16, h.z), .02, 'dark')]
    return p, specs


@exercise('Machine Hip Thrust', 3.0, -75)
def hip_thrust(u):
    t = rep(u)
    shoulder = v(-.42, 0, .50)
    up_low, up_high = v(-.55, 0, .83).normalized(), v(-1, 0, .02).normalized()
    up = up_low.slerp(up_high, t)
    P = shoulder - up * .46
    fwd = v(up.z, 0, -up.x)
    p = pose(P=P, up=up, fwd=fwd, head=up.slerp(v(-.2, 0, 1).normalized(), .6),
             **both(F=(.42, .17, .09), K=(.4, .1, 1)))
    bar = P + fwd * .16
    p['HL'], p['HR'] = bar + v(0, .28, 0), bar - v(0, .28, 0)
    p['EL'], p['ER'] = v(-.3, 1, 0), v(-.3, -1, 0)
    specs = [('box', (-.55, 0, .36), (.24, .80, .12), 'prop'),
             ('rod', (-.57, .30, 0), (-.57, .30, .32), .03, 'prop'),
             ('rod', (-.57, -.30, 0), (-.57, -.30, .32), .03, 'prop'),
             ('rod', (bar.x, .36, bar.z), (bar.x, -.36, bar.z), .055, 'dark')]
    for s in (1, -1):
        specs += [('rod', (.72, s * .40, .10), (bar.x, s * .40, bar.z), .022),
                  ('rod', (.72, s * .40, 0), (.72, s * .40, .14), .035, 'prop')]
    return p, specs


@exercise('Yoga Flow', 8.0, -80)
def yoga(u):
    mountain = pose(**both(H=(0, .22, 1.99), E=(0, 1, 0), F=(0, .11, .09)))
    fold = pose(P=(-.12, 0, .90), up=(.45, 0, -.89), fwd=(-.89, 0, -.45),
                **both(F=(0, .11, .09), H=(.24, .22, .10), E=(-1, .5, 0)))
    plank = pose(P=(-.20, 0, .46), up=(.90, 0, .35), fwd=(.35, 0, -.94),
                 **both(F=(-1.02, .11, .12), H=(.28, .22, .05), E=(-1, .5, 0), K=(0, 0, -1), T=(.3, 0, -1)))
    cobra = dict(plank)
    cobra.update(P=v(-.20, 0, .16), up=v(.55, 0, .84).normalized(), fwd=v(.84, 0, -.55).normalized(),
                 FL=v(-1.05, .11, .08), FR=v(-1.05, -.11, .08), TL=v(-1, 0, -.1), TR=v(-1, 0, -.1),
                 HL=v(.14, .24, .05), HR=v(.14, -.24, .05))
    dog = pose(P=(-.45, 0, .84), up=(.72, 0, -.70), fwd=(-.70, 0, -.72),
               **both(F=(-.80, .12, .11), K=(1, 0, 0), H=(.28, .22, .05), E=(0, 1, .5), T=(1, 0, -.2)))
    return cycle(u, [mountain, fold, plank, cobra, dog, fold], .25), []


# ---------------------------------------------------------------- render
def slug(name):
    return re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')


def setup(work):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    bpy.ops.mesh.primitive_plane_add(size=40)
    finish(bpy.context.object, 'floor', False)
    world = bpy.data.worlds.new('w')
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes['Background']
    bg.inputs['Color'].default_value = (.93, .95, .93, 1)
    bg.inputs['Strength'].default_value = .62
    for name, loc, energy, size in (('key', (2.5, -2.0, 3.4), 90, 2.0), ('fill', (1.5, 2.5, 1.8), 25, 2.5),
                                    ('rim', (-2.5, -1.0, 2.6), 90, 1.0)):
        light = bpy.data.lights.new(name, 'AREA')
        light.energy, light.size = energy, size
        o = bpy.data.objects.new(name, light)
        scene.collection.objects.link(o)
        o.location = loc
        o.rotation_euler = (V((0, 0, .8)) - V(loc)).to_track_quat('-Z', 'Y').to_euler()
    r = scene.render
    r.resolution_x, r.resolution_y = 720, 800
    r.image_settings.file_format = 'PNG'
    scene.view_settings.view_transform = 'Standard'
    scene.eevee.taa_render_samples = 24
    return scene, Body(work)


def render(name, out, keys):
    spec = EX[name]
    scene, body = setup(spec['work'])
    props = Props()
    frames = keys or round(spec['seconds'] * FPS)

    def apply(u):
        p, things = spec['fn'](u)
        return body.pose(p) + props.show(things)

    az, el = math.radians(spec['az']), math.radians(spec['el'])
    back = v(math.cos(az) * math.cos(el), math.sin(az) * math.cos(el), math.sin(el))
    right = v(0, 0, 1).cross(back).normalized()
    top = back.cross(right)
    pts = []
    for i in range(48):
        pts += apply(i / 48)
    xs, ys = [q.dot(right) for q in pts], [q.dot(top) for q in pts]
    zs = [q.dot(back) for q in pts]
    centre = right * ((min(xs) + max(xs)) / 2) + top * ((min(ys) + max(ys)) / 2) + back * ((min(zs) + max(zs)) / 2)
    cam = bpy.data.cameras.new('cam')
    cam.type = 'ORTHO'
    cam.ortho_scale = max(max(ys) - min(ys) + .30, (max(xs) - min(xs) + .30) * 400 / 360)
    co = bpy.data.objects.new('cam', cam)
    scene.collection.objects.link(co)
    co.location = centre + back * 8
    co.rotation_euler = back.to_track_quat('Z', 'Y').to_euler()
    scene.camera = co
    folder = os.path.join(out, slug(name))
    os.makedirs(folder, exist_ok=True)
    for i in range(frames):
        apply(i / frames)
        scene.render.filepath = os.path.join(folder, f'{i:04d}.png')
        bpy.ops.render.render(write_still=True)
    print('DONE', name, frames, flush=True)


def main():
    args = sys.argv[sys.argv.index('--') + 1:]
    out, args = args[0], args[1:]
    keys = 0
    if args[:1] == ['--keys']:
        keys, args = int(args[1]), args[2:]
    names = args or list(EX)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, 'exercises.json'), 'w', encoding='utf-8') as f:
        json.dump({n: slug(n) for n in EX}, f, indent=1)
    for name in names:
        try:
            render(name, out, keys)
        except Exception as error:  # report every broken movement in one run
            print('FAILED', name, repr(error), flush=True)


main()
