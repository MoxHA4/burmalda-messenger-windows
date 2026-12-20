export function memberCount(value: number): string {
  const count = Math.max(0, Math.trunc(value))
  const lastTwo = count % 100
  const last = count % 10
  const word = lastTwo >= 11 && lastTwo <= 14
    ? 'участников'
    : last === 1
      ? 'участник'
      : last >= 2 && last <= 4
        ? 'участника'
        : 'участников'
  return `${count} ${word}`
}
