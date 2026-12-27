export type Timing = {
  daily?: string | undefined;
  every?: string | undefined;
  timeZone: string;
};
const minutesPerDay = 24 * 60;

function clockTimes({ daily, every }: Timing) {
  if (daily) {
    return [daily];
  }
  const step = Number.parseInt(every!, 10) * (every!.endsWith('h') ? 60 : 1);
  return Array.from({ length: minutesPerDay / step }, (_, index) =>
    new Temporal.PlainTime().add({ minutes: index * step }).toString({ smallestUnit: 'minute' }),
  );
}

// A clock change can skip a local time or repeat it.
function instants(local: Temporal.PlainDateTime, timeZone: string, repeats: boolean) {
  const early = local.toZonedDateTime(timeZone, { disambiguation: 'earlier' });
  const late = local.toZonedDateTime(timeZone, { disambiguation: 'later' });
  if (early.equals(late)) {
    return [early];
  }
  if (early.toPlainDateTime().equals(local)) {
    return repeats ? [early, late] : [early];
  }
  return [early.getTimeZoneTransition('next')!];
}

/** Due times in milliseconds after `after`, up to and including `through`, in order. */
export function dueTimes(timing: Timing, after: number, through: number) {
  const { timeZone } = timing;
  const day = (ms: number) =>
    Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone).toPlainDate();
  const times = clockTimes(timing).map((time) => Temporal.PlainTime.from(time));
  const last = day(through);
  const due = new Set<number>();
  // A gap can move a slot of the previous local day past midnight.
  for (
    let date = day(after).subtract({ days: 1 });
    Temporal.PlainDate.compare(date, last) <= 0;
    date = date.add({ days: 1 })
  ) {
    for (const time of times) {
      for (const instant of instants(date.toPlainDateTime(time), timeZone, !timing.daily)) {
        const ms = instant.epochMilliseconds;
        if (ms > after && ms <= through) {
          due.add(ms);
        }
      }
    }
  }
  return [...due].toSorted((a, b) => a - b);
}
