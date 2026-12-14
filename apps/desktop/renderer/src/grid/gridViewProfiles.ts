import { gridViewStorageKey, restoreGridView, serializeGridView, type GridViewState } from '@dbstudio/core-grid-view';

export interface GridViewProfile {
  name: string;
  view: GridViewState;
}

export function loadGridViewProfiles(memoryKey?: string): GridViewProfile[] {
  if (!memoryKey) return [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(profileKey(memoryKey)) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry) => {
      if (typeof entry?.name !== 'string' || !entry.name.trim() || typeof entry.view !== 'string') return [];
      const view = restoreGridView(entry.view);
      return view ? [{ name: entry.name, view }] : [];
    });
  } catch {
    return [];
  }
}

export function saveGridViewProfiles(memoryKey: string, profiles: readonly GridViewProfile[]): boolean {
  try {
    localStorage.setItem(profileKey(memoryKey), JSON.stringify(profiles.map(({ name, view }) => ({
      name,
      view: serializeGridView(view),
    }))));
    return true;
  } catch {
    return false;
  }
}

function profileKey(memoryKey: string): string {
  return `${gridViewStorageKey(memoryKey)}:profiles`;
}
