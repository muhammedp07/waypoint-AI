// Place-type quality and ranking for nearby results (pure). A search for coffee must not end at a
// fast-food counter or a gas station kiosk just because the provider tagged it 'cafe'.
import { detourM, haversineM, isPoint } from './geo.js';

// Provider types searched for each category (default: the category itself).
export const CATEGORY_TYPES = {
  cafe: ['coffee_shop', 'cafe'],
};

// Primary types that are a different kind of business for the category.
export const EXCLUDED_PRIMARY_TYPES = {
  cafe: ['fast_food_restaurant', 'gas_station', 'convenience_store'],
};

export const FAST_FOOD_WARNING = 'closest matches are fast-food places';

const PRIMARY_TYPE_RE = /^[a-z_]{1,40}$/;

// Provider enum strings only; anything else is dropped rather than shown to the model.
export function safePrimaryType(value) {
  return typeof value === 'string' && PRIMARY_TYPE_RE.test(value) ? value : null;
}

export function includedTypesFor(category) {
  return CATEGORY_TYPES[category] ?? [category];
}

/**
 * 0 = primary type is one of the types searched for the category,
 * 1 = fits (another or unknown primary type),
 * 2 = a different kind of business (excluded for the category).
 */
export function categoryFit(place, category) {
  const primary = safePrimaryType(place?.primaryType);
  if (!category || !primary) return 1;
  if (includedTypesFor(category).includes(primary)) return 0;
  if ((EXCLUDED_PRIMARY_TYPES[category] ?? []).includes(primary)) return 2;
  return 1;
}

export function fitsCategory(place, category) {
  return categoryFit(place, category) < 2;
}

// Drop places of a different kind; if nothing else was found, keep them and say so.
export function filterByCategory(places, category) {
  const list = places ?? [];
  const fitting = list.filter((p) => fitsCategory(p, category));
  if (fitting.length > 0 || list.length === 0) return { places: fitting, warning: null };
  return { places: list, warning: FAST_FOOD_WARNING };
}

const ratingOf = (p) => (Number.isFinite(p?.rating) ? p.rating : -Infinity);

/**
 * Rank places. With origin + destination: category fit, then detour (ascending), then rating.
 * Otherwise: category fit, then rating, then distance from `center`.
 * Returns copies; `detourM` is added when it could be computed. Stable for ties.
 */
export function rankPlaces(places, category, { origin, destination, center } = {}) {
  const alongRoute = isPoint(origin) && isPoint(destination);
  return (places ?? [])
    .map((place, index) => ({
      place: alongRoute && isPoint(place) ? { ...place, detourM: detourM(origin, place, destination) } : { ...place },
      fit: categoryFit(place, category),
      distM: isPoint(center) && isPoint(place) ? haversineM(center, place) : Infinity,
      index,
    }))
    .sort((a, b) => {
      if (a.fit !== b.fit) return a.fit - b.fit;
      if (alongRoute) {
        const da = a.place.detourM ?? Infinity;
        const db = b.place.detourM ?? Infinity;
        if (da !== db) return da - db;
        if (ratingOf(a.place) !== ratingOf(b.place)) return ratingOf(b.place) - ratingOf(a.place);
      } else {
        if (ratingOf(a.place) !== ratingOf(b.place)) return ratingOf(b.place) - ratingOf(a.place);
        if (a.distM !== b.distM) return a.distM - b.distM;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.place);
}
