export const formatDuration = (ms: number): string =>
  `${Math.floor(ms / 60_000)}м ${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}с`

// русская плюрализация: 1 пост / 2 поста / 12 постов
export const pluralize = (
  count: number,
  forms: [string, string, string],
): string => {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return forms[0]
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return forms[1]
  return forms[2]
}
