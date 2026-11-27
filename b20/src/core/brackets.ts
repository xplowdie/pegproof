import type { DecodedLog } from './types.js';

export interface AnnouncementRef {
  id: string;
  description: string;
  uri: string;
}

/**
 * The announcement whose bracket holds `update`: an Announcement(id) before it and an
 * EndAnnouncement(id) after it, in the same transaction and from the same token. `announce` runs its
 * inner calls between the two events, so a change outside any bracket was made directly. Pairing is
 * by id, never by adjacency.
 */
export function bracketOf(update: DecodedLog, txLogs: readonly DecodedLog[]): AnnouncementRef | null {
  const same = txLogs.filter((l) => l.txHash === update.txHash && l.address === update.address);
  for (const open of same) {
    if (open.event !== 'Announcement' || open.logIndex >= update.logIndex) continue;
    const id = String(open.args.id);
    const closes = same.some((l) => l.event === 'EndAnnouncement' && String(l.args.id) === id && l.logIndex > update.logIndex);
    if (closes) return { id, description: String(open.args.description ?? ''), uri: String(open.args.uri ?? '') };
  }
  return null;
}
