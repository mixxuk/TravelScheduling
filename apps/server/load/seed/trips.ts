import { Temporal } from '@js-temporal/polyfill';
import { parseTripCreation, type TripCreation } from '@travel/core/contracts/trips/create';
import { FAKE_PLACES } from '../google/responses';

const AIRPORT = 'sample-haneda-airport', HOTEL = 'sample-ginza-hotel';
const SPOTS = FAKE_PLACES.map(place => place.id).filter(id => id !== AIRPORT && id !== HOTEL);
const FIRST_DAY = Temporal.PlainDate.from('2027-03-01');
const VISITS_PER_TRIP = 4;

/**
 * The `index`-th seeded trip: a three-day Tokyo trip over places the fake Google answers (load/google/responses.ts),
 * with the start date and the four visits rotating by index so trips differ. Checked by the same validator as
 * `POST /api/trips`, so a seeded trip is one a user could have created.
 */
export function seededTrip(index: number): TripCreation {
  const start = FIRST_DAY.add({ days: index % 28 }), end = start.add({ days: 2 });
  const visits = Array.from({ length: VISITS_PER_TRIP }, (_, slot) => ({
    googlePlaceId: SPOTS[(index + slot) % SPOTS.length], kind: 'ATTRACTION' as const,
    minutes: slot % 2 ? 90 : 60, priority: slot === VISITS_PER_TRIP - 1 ? 'WISH' as const : 'REQUIRED' as const,
  }));
  return parseTripCreation({
    cityCode: 'TOKYO', timeZone: 'Asia/Tokyo', startDate: start.toString(), endDate: end.toString(),
    taxiPolicy: 'WHEN_NEEDED', luggageOption: 'VIA_LODGING',
    flights: [
      { direction: 'ARRIVAL', googlePlaceId: AIRPORT, localDateTime: `${start}T10:00` },
      { direction: 'DEPARTURE', googlePlaceId: AIRPORT, localDateTime: `${end}T18:00` },
    ],
    lodgings: [{ googlePlaceId: HOTEL, checkIn: start.toString(), checkOut: end.toString() }],
    visits,
  });
}
