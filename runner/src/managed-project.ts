/** A project is managed when its key is not the board's own, ignoring case. */
export function isManagedProject(projectKey: string, boardProjectKey: string): boolean {
  return projectKey.toLowerCase() !== boardProjectKey.toLowerCase()
}
