import { weekdays } from './schema.js';
import type { Schedule } from './schema.js';

/** Work backwards in local dates. A skipped weekday in a clock change can cost a second week. */
export function latestDue(
  schedule: Schedule,
  zone: string,
  installedAt: string,
  now: string,
): string | undefined {
  const end = Temporal.Instant.from(now);
  const start = Temporal.Instant.from(installedAt);
  let day = end.toZonedDateTimeISO(zone).toPlainDate();
  const times = 'at' in schedule ? schedule.at.toSorted().toReversed() : undefined;
  for (let offset = 0; offset <= 14; offset++, day = day.subtract({ days: 1 })) {
    if (
      'weekdays' in schedule &&
      schedule.weekdays &&
      !schedule.weekdays.includes(weekdays[day.dayOfWeek % 7]!)
    ) {
      continue;
    }
    const first = day.toZonedDateTime(zone);
    if (Temporal.Instant.compare(first.add({ days: 1 }).toInstant(), start) <= 0) {
      break;
    }
    const step = 'everyMinutes' in schedule ? schedule.everyMinutes : 1;
    const count = times?.length ?? 1440 / step;
    for (let i = 0; i < count; i++) {
      const minute = 1440 - (i + 1) * step;
      const wall = day.toPlainDateTime(
        times?.[i] ?? { hour: Math.floor(minute / 60), minute: minute % 60 },
      );
      const candidate = wall.toZonedDateTime(zone);
      if (!candidate.toPlainDateTime().equals(wall)) {
        continue;
      }
      if (candidate.epochMilliseconds <= start.epochMilliseconds) {
        break;
      }
      if (candidate.epochMilliseconds <= end.epochMilliseconds) {
        return new Date(candidate.epochMilliseconds).toISOString();
      }
    }
  }
  return undefined;
}
