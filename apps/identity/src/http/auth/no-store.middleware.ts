import type { NextFunction, Request, Response } from 'express';

/** Session responses carry tokens and Set-Cookie: no cache, shared or private, success or error alike. */
export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  next();
}
