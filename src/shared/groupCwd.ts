/**
 * Directory a terminal opened on a manual group starts in: the group's working directory when set and present on disk,
 * else the group folder when set and present, else null (the group has no directory of its own).
 * `exists` is injected so the rule is testable without touching the disk.
 */
export function resolveGroupCwd(
  g: { workingDir?: string | null; folder?: string | null },
  exists: (path: string) => boolean
): string | null {
  if (g.workingDir && exists(g.workingDir)) return g.workingDir
  if (g.folder && exists(g.folder)) return g.folder
  return null
}
