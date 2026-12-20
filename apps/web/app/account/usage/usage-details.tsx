import type { UsageReport, UsageTotals } from "@repo/contracts/usage";
import account from "../account.module.css";
import { DailyChart } from "./daily-chart";
import styles from "./usage.module.css";

function number(value: number | null) {
  return value === null ? "—" : value.toLocaleString("en-US");
}

function usd(value: string) {
  const [whole, fraction] = value.split(".");
  return (
    "$" + whole + "." + (fraction?.replace(/0+$/, "") ?? "").padEnd(2, "0")
  );
}

function requests(count: number) {
  return number(count) + (count === 1 ? " request" : " requests");
}

function Overview({ totals }: { totals: UsageTotals }) {
  return (
    <section aria-label="Usage totals" className={styles.overview}>
      <dl className={styles.metrics}>
        <div>
          <dt>Requests</dt>
          <dd>{number(totals.calls)}</dd>
        </div>
        <div>
          <dt>Input tokens</dt>
          <dd>{number(totals.inputTokens)}</dd>
        </div>
        <div>
          <dt>Output tokens</dt>
          <dd>{number(totals.outputTokens)}</dd>
        </div>
        <div>
          <dt>Verified cost</dt>
          <dd title={totals.costUsd + " USD"}>{usd(totals.costUsd)}</dd>
        </div>
      </dl>
      <div className={styles.details}>
        <div>
          <strong>Settled</strong>
          <span>{requests(totals.settled)} · Verified in USD</span>
        </div>
        <div>
          <strong>Pending</strong>
          <span>
            {requests(totals.pending)} · {usd(totals.reservedUsd)} estimated
          </span>
        </div>
        <div>
          <strong>Reconciled</strong>
          <span>
            {number(totals.reconciled)}{" "}
            {totals.reconciled === 1 ? "late receipt" : "late receipts"} ·{" "}
            {usd(totals.adjustmentUsd)} included in verified cost
          </span>
        </div>
      </div>
    </section>
  );
}

type Row = UsageTotals & { name: string };

const columns = [
  { label: "Requests", value: (row: Row) => number(row.calls) },
  {
    label: "Pending",
    value: (row: Row) => number(row.pending),
    note: (row: Row) => row.pending > 0 && usd(row.reservedUsd) + " estimated",
  },
  { label: "Input tokens", value: (row: Row) => number(row.inputTokens) },
  { label: "Output tokens", value: (row: Row) => number(row.outputTokens) },
  {
    label: "Verified cost",
    value: (row: Row) => usd(row.costUsd),
    note: (row: Row) =>
      row.reconciled > 0 && usd(row.adjustmentUsd) + " reconciled",
  },
];

function Breakdown({ label, rows }: { label: string; rows: Row[] }) {
  return (
    <div className={styles.scroll}>
      <table aria-label={"Usage by " + label.toLowerCase()}>
        <thead>
          <tr>
            <th>{label}</th>
            {columns.map((column) => (
              <th scope="col" key={column.label}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">{row.name}</th>
              {columns.map((column) => {
                const note = column.note?.(row);
                return (
                  <td key={column.label}>
                    <span aria-hidden="true">{column.label}</span>
                    {column.value(row)}
                    {note && <small>{note}</small>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecentRequests({ requests }: { requests: UsageReport["recent"] }) {
  return (
    <section className={account.panel}>
      <div className={account.panelHead}>
        <h2>Recent requests</h2>
        <p>Latest {requests.length} · UTC</p>
      </div>
      <ul className={styles.requests}>
        {requests.map((request) => (
          <li key={request.callId}>
            <div>
              <strong>{request.modelId}</strong>
              <span>
                {request.purpose} · {request.status}
              </span>
              <div>
                Request ID <code>{request.callId}</code>
              </div>
            </div>
            <div>
              <time dateTime={request.createdAt}>
                {request.createdAt.slice(0, 19).replace("T", " ")}
              </time>
              <div>
                {number(request.inputTokens)} in ·{" "}
                {number(request.outputTokens)} out
              </div>
            </div>
            <div>
              {request.costUsd === null ? (
                <>
                  <strong>Pending</strong>
                  <div>
                    {request.reservedUsd === null
                      ? "Estimate unavailable"
                      : usd(request.reservedUsd) + " estimated"}
                  </div>
                </>
              ) : (
                <>
                  <strong>{usd(request.costUsd)}</strong>
                  <div>{request.reconciled ? "Reconciled" : "Verified"}</div>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function UsageDetails({ report }: { report: UsageReport }) {
  const { totals } = report;
  return (
    <>
      <Overview totals={totals} />
      {totals.calls === 0 ? (
        <section className={account.panel}>
          <h2>No managed requests</h2>
          <p>
            Try a different date range or reset your filters. New managed
            requests will appear here after you refresh.
          </p>
        </section>
      ) : (
        <>
          <section className={account.panel}>
            <DailyChart report={report} />
            <details className={styles.byDay}>
              <summary>Daily breakdown</summary>
              <Breakdown
                label="Date"
                rows={report.byDay.map((row) => ({ name: row.day, ...row }))}
              />
            </details>
          </section>
          <section className={account.panel}>
            <h2>Token details</h2>
            <p>
              Known totals from settled requests.
              {totals.unknownTokens > 0 &&
                " Missing token counts for " +
                  requests(totals.unknownTokens) +
                  "."}
            </p>
            <dl className={styles.tokens}>
              <div>
                <dt>Cache read</dt>
                <dd>{number(totals.cacheReadTokens)}</dd>
              </div>
              <div>
                <dt>Cache write</dt>
                <dd>{number(totals.cacheWriteTokens)}</dd>
              </div>
              <div>
                <dt>Reasoning</dt>
                <dd>{number(totals.reasoningTokens)}</dd>
              </div>
            </dl>
          </section>
          <section className={account.panel}>
            <h2>By model</h2>
            <Breakdown
              label="Model"
              rows={report.byModel.map((row) => ({
                name: row.modelId,
                ...row,
              }))}
            />
          </section>
          <section className={account.panel}>
            <h2>By purpose</h2>
            <Breakdown
              label="Purpose"
              rows={report.byPurpose.map((row) => ({
                name: row.purpose,
                ...row,
              }))}
            />
          </section>
          <RecentRequests requests={report.recent} />
        </>
      )}
    </>
  );
}
