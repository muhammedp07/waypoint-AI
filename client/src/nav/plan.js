export function planToWaypoints(plan, origin) {
  const stops = Array.isArray(plan?.stops) ? plan.stops : [];
  return [
    origin,
    ...stops.map((s) => ({
      lat: s.lat,
      lon: s.lon,
      label: s.label,
    })),
  ];
}
