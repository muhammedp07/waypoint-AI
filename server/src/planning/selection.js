// Which nearby place a stop uses is decided in code, not by the model (pure).
// The model says what kind of stop and what the user asked of it; code ranks the candidates
// of that search: category fit -> must constraints met -> preferences met -> detour -> rating.
import { GENERIC_TERMS, tokens } from './ambiguity.js';
import { checkStop, failingMusts } from './constraints.js';
import { detourM, haversineM, isPoint } from './geo.js';
import { categoryFit } from './placeTypes.js';

// Words that name a kind of place, not a particular one ("Kenmount Gas" -> "kenmount").
const KIND_WORDS = new Set([
  ...GENERIC_TERMS.flatMap((t) => t.split(' ')),
  'station', 'shop', 'store', 'drug', 'charging', 'electric', 'vehicle', 'ev', 'lot',
]);

// "Elizabeth Ave Pharmacy, 50 Elizabeth Ave" -> "Elizabeth Ave Pharmacy".
export function placeName(label) {
  return String(label ?? '').split(',')[0].trim() || 'place';
}

/**
 * Did the user name this particular place in their own words? True when every distinctive word of
 * its name (kind words like "gas" or "pharmacy" left out) appears in the user's text.
 */
export function userNamedPlace(place, userText) {
  const distinctive = tokens(placeName(place?.label)).filter((t) => !KIND_WORDS.has(t));
  if (distinctive.length === 0) return false;
  const said = new Set(tokens(userText ?? ''));
  return distinctive.every((t) => said.has(t));
}

const ratingOf = (p) => (Number.isFinite(p?.rating) ? p.rating : -Infinity);

/**
 * Rank candidates for one stop. Returns [{ place, detourM, mustFails, preferMisses }], best first.
 * detourM: extra straight-line distance of prev -> place -> destination over prev -> destination
 * (prev = the stop before, or the origin); null for the destination itself.
 * Must checks use the same detour definition as the constraint checks (origin -> destination).
 */
export function rankStopCandidates(candidates, { category, constraints, arrivalAt, isDestination, origin, prev, destination }) {
  const along = !isDestination && isPoint(prev) && isPoint(destination);
  return (candidates ?? [])
    .map((place, index) => {
      const check = checkStop(place, constraints, arrivalAt ?? null, {
        isDestination,
        detourM: isDestination || !isPoint(origin) || !isPoint(destination) || !isPoint(place)
          ? null
          : detourM(origin, place, destination),
      });
      const preferMisses = [...check.violated, ...check.unknown].filter((e) => e.level === 'prefer').length;
      return {
        place,
        index,
        fit: categoryFit(place, category),
        mustFails: failingMusts(check).length,
        preferMisses,
        detourM: along && isPoint(place) ? detourM(prev, place, destination) : null,
        distM: isPoint(origin) && isPoint(place) ? haversineM(origin, place) : Infinity,
      };
    })
    .sort((a, b) => {
      if (a.fit !== b.fit) return a.fit - b.fit;
      if (a.mustFails !== b.mustFails) return a.mustFails - b.mustFails;
      if (a.preferMisses !== b.preferMisses) return a.preferMisses - b.preferMisses;
      if (along) {
        const da = a.detourM ?? Infinity;
        const db = b.detourM ?? Infinity;
        if (da !== db) return da - db;
      }
      if (ratingOf(a.place) !== ratingOf(b.place)) return ratingOf(b.place) - ratingOf(a.place);
      if (!along && a.distM !== b.distM) return a.distM - b.distM;
      return a.index - b.index;
    })
    .map(({ place, detourM: d, mustFails, preferMisses }) => ({ place, detourM: d, mustFails, preferMisses }));
}

// "+0.4 km" for a trace row; '' when unknown.
export function detourText(m) {
  return Number.isFinite(m) ? ` (+${(Math.max(0, m) / 1000).toFixed(1)} km)` : '';
}
