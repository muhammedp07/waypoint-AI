// The destination the user named, from this session's verified geocode results (pure).
import { addsUngroundedName, isGenericQuery, tokens } from './ambiguity.js';

// "near the mall": a search area, not a destination.
const EXPLICIT_NEAR_RE = /\bnear\s+\S/i;

function placeKey(place) {
  return place?.providerPlaceId ?? `${place?.lat},${place?.lon}`;
}

/**
 * The latest geocode call that names the destination: one holding a place the user chose from a
 * clarification (only the chosen places count), or one whose query is the user's own words (not a
 * vague term like "mall", no added words). Returns { refs, name } or null.
 */
export function namedDestination(ctx, userText) {
  if (typeof userText !== 'string' || EXPLICIT_NEAR_RE.test(userText)) return null;
  const calls = (ctx.geocodeCalls ?? []).filter((c) => Array.isArray(c.refs) && c.refs.length > 0);
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    const chosen = call.refs.filter((ref) => ctx.userChosenRefs?.has?.(ref));
    if (chosen.length > 0) {
      return { refs: chosen, name: ctx.places.get(chosen.at(-1))?.label ?? call.query };
    }
    const named =
      tokens(call.query).length > 0 &&
      !isGenericQuery(call.query) &&
      !addsUngroundedName({ query: call.query, userText, originLabel: ctx.origin?.label });
    if (named) return { refs: call.refs.slice(), name: call.query };
  }
  return null;
}

// Is one of the destination's places among the proposed stops?
export function includesDestination(stopRefs, destination, places) {
  const wanted = new Set(destination.refs.map((ref) => placeKey(places.get(ref))));
  return stopRefs.some((ref) => wanted.has(placeKey(places.get(ref))));
}

// For the error sent back to the model: the user's words or a place label, short and quote-free.
export function destinationName(name) {
  return String(name ?? 'destination').replace(/["\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'destination';
}
