import { z } from 'zod';

/**
 * The form of an ISO 8601 instant in UTC with milliseconds and a four-digit year, before the date
 * itself is checked: what `Date.prototype.toISOString` writes for years 0000 to 9999, and what
 * the Hub's and the Agent's time columns hold.
 */
export const instantForm = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/** An instant in `instantForm`, on a date that exists, as `Date.prototype.toISOString` writes it. */
export const instantSchema = z.string().refine((value) => {
  const time = Date.parse(value);
  return instantForm.test(value) && !Number.isNaN(time) && new Date(time).toISOString() === value;
}, 'Not an ISO 8601 instant in UTC with milliseconds.');
