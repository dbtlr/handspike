import { z } from 'zod';

export const sudoPasswordSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.isWellFormed() && !/[\r\n\0]/u.test(value) && Buffer.byteLength(value) <= 255,
  );
