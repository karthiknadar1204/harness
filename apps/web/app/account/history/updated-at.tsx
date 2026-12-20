const date = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function UpdatedAt({ value }: { value: string }) {
  return <time dateTime={value}>{date.format(new Date(value))} UTC</time>;
}
