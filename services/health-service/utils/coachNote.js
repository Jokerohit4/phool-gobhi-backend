// What the coach records about a member: check-ins (in the app or offline), a
// later diagnosis, and why someone stopped. These are the outcomes nothing else
// in the product captures. Staff-only.
export const COACH_NOTE_KINDS = ['checkin', 'diagnosis', 'stopped'];
export const COACH_NOTE_CHANNELS = ['in_app', 'offline'];
export const COACH_NOTE_REASONS = {
  diagnosis: ['diabetes', 'prediabetes', 'normal_range', 'other'],
  stopped: ['no_time', 'too_much_effort', 'no_benefit', 'cost', 'app_problem', 'health', 'no_reply', 'other'],
};
const MAX_NOTE = 2000;

const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }); };

export function parseCoachNote(body = {}, today = new Date()) {
  const { kind, channel, eventDate } = body;
  if (!COACH_NOTE_KINDS.includes(kind)) fail(`kind must be one of: ${COACH_NOTE_KINDS.join(', ')}`);
  if (!COACH_NOTE_CHANNELS.includes(channel)) fail(`channel must be one of: ${COACH_NOTE_CHANNELS.join(', ')}`);
  const parsed = typeof eventDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(eventDate)
    ? new Date(`${eventDate}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== eventDate) {
    fail('eventDate must be a date as YYYY-MM-DD');
  }
  // A day of slack: the coach's date in India can be ahead of UTC.
  if (parsed.getTime() > today.getTime() + 24 * 60 * 60 * 1000) fail('eventDate cannot be in the future');
  const reasons = COACH_NOTE_REASONS[kind];
  const reason = reasons ? body.reason : null;
  if (reasons && !reasons.includes(reason)) fail(`reason must be one of: ${reasons.join(', ')}`);
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_NOTE) : '';
  if (kind === 'checkin' && !note) fail('A check-in needs a note');
  return { kind, channel, eventDate, reason: reason ?? null, note: note || null };
}
