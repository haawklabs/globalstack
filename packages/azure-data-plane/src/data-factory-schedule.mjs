// Recurrence evaluation for Data Factory schedule triggers. Times are UTC.

const dayMs = 86400000;
const weekDayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const frequencies = new Set(['Minute', 'Hour', 'Day', 'Week', 'Month']);

const parse = value => {
  const date = new Date(String(value ?? '').replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(date.getTime()) ? null : date;
};
const floorDay = time => Math.floor(time / dayMs) * dayMs;

// Returns { gap, message } when the recurrence is invalid (gap false) or
// outside the supported local subset (gap true).
export function unsupportedRecurrence(recurrence) {
  const message = recurrenceProblem(recurrence);
  if (!message) return null;
  return { gap: /not supported/.test(message), message };
}

function recurrenceProblem(recurrence) {
  if (!recurrence || typeof recurrence !== 'object') return 'A schedule trigger needs a recurrence.';
  if (!frequencies.has(recurrence.frequency)) return `Recurrence frequency '${recurrence.frequency}' is not supported.`;
  if (!parse(recurrence.startTime)) return 'The recurrence startTime must be an ISO 8601 date and time.';
  if (recurrence.endTime && !parse(recurrence.endTime)) return 'The recurrence endTime must be an ISO 8601 date and time.';
  if (recurrence.timeZone && !['UTC', 'Coordinated Universal Time'].includes(recurrence.timeZone)) {
    return `Recurrence time zone '${recurrence.timeZone}' is not supported; the local schedule evaluates UTC only.`;
  }
  const interval = recurrence.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1) return 'The recurrence interval must be a positive integer.';
  const schedule = recurrence.schedule;
  if (schedule) {
    if (schedule.monthlyOccurrences) return 'Monthly occurrences are not supported by the local schedule evaluator.';
    if (recurrence.frequency === 'Minute') return 'A schedule is not supported with Minute frequency.';
    const list = (name, min, max) => schedule[name] === undefined
      || (Array.isArray(schedule[name]) && schedule[name].length > 0 && schedule[name].every(value => Number.isInteger(value) && value >= min && value <= max));
    if (!list('hours', 0, 23) || !list('minutes', 0, 59) || !(list('monthDays', -31, 31) && !(schedule.monthDays ?? []).includes(0))) {
      return 'The recurrence schedule hours, minutes or monthDays are not valid.';
    }
    if (schedule.weekDays !== undefined && !(Array.isArray(schedule.weekDays) && schedule.weekDays.every(day => weekDayNames.includes(day)))) {
      return 'The recurrence schedule weekDays are not valid.';
    }
  }
  return null;
}

function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}

// First occurrence strictly after `after`, or null.
export function nextScheduleOccurrence(recurrence, after) {
  if (unsupportedRecurrence(recurrence)) return null;
  const start = parse(recurrence.startTime);
  const end = recurrence.endTime ? parse(recurrence.endTime) : null;
  const interval = recurrence.interval ?? 1;
  const frequency = recurrence.frequency;
  // Every pair of hour and minute is tried, so a value that is repeated counts once.
  const schedule = recurrence.schedule && Object.keys(recurrence.schedule).length
    ? Object.fromEntries(Object.entries(recurrence.schedule).map(([name, list]) => [name, Array.isArray(list) ? [...new Set(list)] : list])) : null;
  const afterTime = after.getTime();
  let candidate = null;
  if (!schedule) {
    if (frequency === 'Month') {
      for (let index = 0; index < 12000; index += 1) {
        const occurrence = addMonths(start, index * interval);
        if (occurrence.getTime() > afterTime) { candidate = occurrence; break; }
      }
    } else {
      const step = interval * { Minute: 60000, Hour: 3600000, Day: dayMs, Week: 7 * dayMs }[frequency];
      const count = afterTime < start.getTime() ? 0 : Math.floor((afterTime - start.getTime()) / step) + 1;
      candidate = new Date(start.getTime() + count * step);
    }
  } else {
    const minutes = [...(schedule.minutes ?? [start.getUTCMinutes()])].sort((a, b) => a - b);
    const from = Math.max(afterTime, start.getTime() - 1);
    if (frequency === 'Hour') {
      const startHour = Math.floor(start.getTime() / 3600000);
      for (let hour = Math.floor(from / 3600000); hour < Math.floor(from / 3600000) + 24 * 400 && !candidate; hour += 1) {
        if ((hour - startHour) % interval !== 0) continue;
        for (const minute of minutes) {
          const time = hour * 3600000 + minute * 60000;
          if (time > afterTime && time >= start.getTime()) { candidate = new Date(time); break; }
        }
      }
    } else {
      const hours = [...(schedule.hours ?? [start.getUTCHours()])].sort((a, b) => a - b);
      const weekDays = schedule.weekDays ?? [weekDayNames[start.getUTCDay()]];
      const monthDays = schedule.monthDays ?? [start.getUTCDate()];
      const startDay = floorDay(start.getTime());
      for (let day = floorDay(from); day < floorDay(from) + 3700 * dayMs * (frequency === 'Month' ? Math.min(interval, 16) : 1) && !candidate; day += dayMs) {
        const date = new Date(day);
        const dayIndex = Math.round((day - startDay) / dayMs);
        if (frequency === 'Day' && dayIndex % interval !== 0) continue;
        if (frequency === 'Week' && (Math.floor(dayIndex / 7) % interval !== 0 || !weekDays.includes(weekDayNames[date.getUTCDay()]))) continue;
        if (frequency === 'Month') {
          const monthIndex = (date.getUTCFullYear() - start.getUTCFullYear()) * 12 + date.getUTCMonth() - start.getUTCMonth();
          const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
          const dayOfMonth = date.getUTCDate();
          if (monthIndex % interval !== 0 || !monthDays.some(value => value === dayOfMonth || (value < 0 && last + value + 1 === dayOfMonth))) continue;
        }
        for (const hour of hours) {
          for (const minute of minutes) {
            const time = day + hour * 3600000 + minute * 60000;
            if (time > afterTime && time >= start.getTime()) { candidate = new Date(time); break; }
          }
          if (candidate) break;
        }
      }
    }
  }
  if (!candidate || (end && candidate.getTime() > end.getTime())) return null;
  return candidate;
}
