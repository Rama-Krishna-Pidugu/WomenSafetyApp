/**
 * Minimal OSM `opening_hours` evaluator. Supports "24/7" and the common
 * "Mo-Fr 09:00-17:00; Sa 09:00-13:00; Su off" shape (day ranges/lists, time
 * ranges incl. past midnight, "off"/"closed"). Anything it cannot read
 * returns undefined, so the UI never claims open or closed without evidence.
 */

const DAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function expandDays(spec: string): number[] | null {
  const days = new Set<number>();
  for (const part of spec.split(",")) {
    const range = part.trim().match(/^([A-Z][a-z])(?:-([A-Z][a-z]))?$/);
    if (!range) return null;
    const from = DAYS.indexOf(range[1]);
    const to = range[2] ? DAYS.indexOf(range[2]) : from;
    if (from < 0 || to < 0) return null;
    // Week starts on Monday in OSM; walk forward from `from` until `to`.
    let d = from;
    for (let i = 0; i < 7; i += 1) {
      days.add(d);
      if (d === to) break;
      d = (d + 1) % 7;
    }
  }
  return [...days];
}

function toMinutes(hhmm: string): number | null {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59) return null;
  return h * 60 + min;
}

export function isOpenNow(openingHours: string | undefined, now: Date = new Date()): boolean | undefined {
  if (!openingHours) return undefined;
  const text = openingHours.trim();
  if (text === "24/7") return true;

  const today = now.getDay();
  const yesterday = (today + 6) % 7;
  const minutes = now.getHours() * 60 + now.getMinutes();
  let todayOpen: boolean | undefined;
  let spillOver = false;

  for (const rule of text.split(";")) {
    const trimmed = rule.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([A-Za-z,\- ]+?)?\s*((?:\d{1,2}:\d{2}-\d{1,2}:\d{2}(?:\s*,\s*)?)+|off|closed)$/);
    if (!m) return undefined;
    const days = m[1] ? expandDays(m[1].replace(/\s+/g, "")) : [0, 1, 2, 3, 4, 5, 6];
    if (!days) return undefined;
    const body = m[2];

    if (body === "off" || body === "closed") {
      if (days.includes(today)) todayOpen = false;
      continue;
    }
    for (const span of body.split(",")) {
      const [a, b] = span.trim().split("-");
      const start = toMinutes(a);
      const end = toMinutes(b);
      if (start === null || end === null) return undefined;
      if (days.includes(today)) {
        if (end > start ? minutes >= start && minutes < end : minutes >= start) {
          todayOpen = true;
        } else if (todayOpen === undefined) {
          todayOpen = false;
        }
      }
      if (end <= start && days.includes(yesterday) && minutes < end) {
        spillOver = true;
      }
    }
  }
  if (spillOver) return true;
  if (todayOpen === false) return false;
  return todayOpen;
}
