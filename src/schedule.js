// When a scheduled_task is due. Its content can list hours (0-23), weekdays
// ("monday"...), monthDays (1-31) and months (1-12), all in local time. A task is
// due at a time that matches every list it has; a list left out matches anything.

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
// February counts 29, so a task on February 29 runs in leap years.
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const matches = (list, value) => !list || list.includes(value);

export function isDue({ hours, weekdays, monthDays, months }, time) {
  const date = new Date(time);
  return (
    matches(hours, date.getHours()) &&
    matches(weekdays, WEEKDAYS[date.getDay()]) &&
    matches(monthDays, date.getDate()) &&
    matches(months, date.getMonth() + 1)
  );
}

// False when no listed month has any listed day, such as February 30.
export function canEverRun({ monthDays, months }) {
  if (!monthDays) return true;
  const monthList = months ?? DAYS_IN_MONTH.map((_, i) => i + 1);
  return monthList.some((month) => monthDays.some((day) => day <= DAYS_IN_MONTH[month - 1]));
}
