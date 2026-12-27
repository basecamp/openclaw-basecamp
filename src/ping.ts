/** A Ping id names a Circle. Posting a line requires its distinct Campfire id. */
export function pingTranscript(ping: {
  id: number;
  links?: { lines?: string };
  room_url?: string;
}): string | undefined {
  const path = ping.links?.lines ?? ping.room_url;
  if (!path) return undefined;
  const match = /\/buckets\/(\d+)\/chats\/(\d+)(?:\/lines)?(?:\.json)?$/.exec(path);
  return match?.[1] === String(ping.id) ? match[2] : undefined;
}
