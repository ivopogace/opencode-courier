const NAME_MAX = 60

export function nameOfAsker(title: string | undefined, sessionID: string) {
  const name = (title ?? "").replace(/\s+/g, " ").trim()
  if (!name) return sessionID
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1).trimEnd()}…` : name
}
