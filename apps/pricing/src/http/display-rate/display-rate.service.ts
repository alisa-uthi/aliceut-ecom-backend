import { Injectable } from '@nestjs/common';

import type { DisplayRate, DisplayRateReader } from '@lib/contracts';

import { GetDisplayRateHandler, GetDisplayRateQuery } from './get-display-rate.handler';

/** Adapter that lets other domains reach the display-rate query through the `libs/contracts` port. */
@Injectable()
export class DisplayRateService implements DisplayRateReader {
  constructor(private readonly handler: GetDisplayRateHandler) {}

  getDisplayRate(nativeCurrency: string, displayCurrency: string): Promise<DisplayRate> {
    return this.handler.execute(new GetDisplayRateQuery(nativeCurrency, displayCurrency));
  }
}
