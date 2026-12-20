import type { UsageReport } from "@repo/contracts/usage";
import account from "../account.module.css";
import styles from "./usage.module.css";

function days({ from, to, byDay }: UsageReport) {
  const rows = new Map(byDay.map((row) => [row.day, row]));
  const result = [];
  for (
    let time = Date.parse(from);
    time <= Date.parse(to);
    time += 86_400_000
  ) {
    const day = new Date(time).toISOString().slice(0, 10);
    const row = rows.get(day);
    result.push({
      day,
      settled: row?.settled ?? 0,
      pending: row?.pending ?? 0,
    });
  }
  return result;
}

export function DailyChart({ report }: { report: UsageReport }) {
  const series = days(report);
  const peak = Math.max(1, ...series.map((row) => row.settled + row.pending));
  const gap = series.length <= 45 ? 4 : series.length <= 120 ? 1 : 0;
  return (
    <>
      <div className={account.panelHead}>
        <h2>Daily requests</h2>
        <div className={styles.legend}>
          <span>Settled</span>
          <span>Pending</span>
        </div>
      </div>
      <div className={styles.chart} aria-hidden="true">
        <div className={styles.axis}>
          <span>{peak.toLocaleString("en-US")}</span>
          <span>0</span>
        </div>
        <div className={styles.plot} style={{ gap }}>
          {series.map(({ day, pending, settled }) => (
            <div
              className={styles.bar}
              key={day}
              title={
                day + " · " + settled + " settled · " + pending + " pending"
              }
            >
              <span style={{ height: (pending / peak) * 100 + "%" }} />
              <span style={{ height: (settled / peak) * 100 + "%" }} />
            </div>
          ))}
        </div>
        <div className={styles.dates}>
          <span>{report.from}</span>
          {report.to !== report.from && <span>{report.to}</span>}
        </div>
      </div>
    </>
  );
}
